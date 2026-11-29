// 07 Resilience (disruptive: restarts the business layer and Redis):
// a video whose ingestion is interrupted is handed out again and finishes
// without duplicate chunks; after a Redis restart the ingest queue, progress
// events and cross-service delete events still work. Run with --yes.
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { API, ROOT, getJson, newConv, recorder, send, upload, waitReady } from '../lib.mjs';

if (!process.argv.includes('--yes')) {
  console.log('07-resilience restarts the business-layer and redis containers. Run with --yes.');
  process.exit(0);
}
const compose = (args) => execSync(`docker compose -f "${join(ROOT, '..', 'docker-compose.yml')}" ${args}`, { stdio: 'ignore' });
const healthy = async () => {
  for (let i = 0; i < 60; i++) {
    if ((await getJson('/health').catch(() => null))?.ok) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
};
const { rec, save } = recorder('resilience');

// ---- Restart the business layer during a video ingest.
const up = await upload('uat-kestrel-tour.mp4', { mime: 'video/mp4' });
const id = up.body.id;
const t0 = Date.now();
const timeline = [];
let restarted = false;
while (Date.now() - t0 < 600000) {
  const d = await getJson(`/documents/${id}`).catch(() => ({ status: '(api down)' }));
  if (!timeline.at(-1)?.endsWith(d.status)) timeline.push(`${((Date.now() - t0) / 1000).toFixed(0)}s:${d.status}`);
  if (!restarted && ['transcribing', 'captioning', 'analyzing'].includes(d.status)) {
    restarted = true;
    timeline.push('RESTART');
    compose('restart business-layer');
  }
  if (restarted && ['ready', 'failed'].includes(d.status)) break;
  await new Promise((r) => setTimeout(r, 500));
}
const d = await getJson(`/documents/${id}`);
const idx = (await getJson(`/documents/${id}/chunks`)).map((c) => c.chunkIndex);
rec('RES-1', 'an interrupted ingest is handed out again and finishes, no duplicates', restarted && d.status === 'ready' && idx.length === new Set(idx).size, `${timeline.join(' > ')} | chunks=${idx.length}`);
rec('RES-2', 'health is ok afterwards', await healthy(), '');

// ---- Restart Redis: queue, progress events, delete events.
compose('restart redis');
await new Promise((r) => setTimeout(r, 8000));
const c = await newConv();
const att = (await upload('uat-quillon-secret.txt', { name: 'uat-redis-check.txt', mime: 'text/plain', conversationId: c.id })).body;
const events = [];
const ctl = new AbortController();
setTimeout(() => ctl.abort(), 30000);
try {
  const r = await fetch(`${API}/documents/${att.id}/events`, { signal: ctl.signal });
  const dec = new TextDecoder();
  let buf = '';
  for await (const part of r.body) {
    buf += dec.decode(part, { stream: true });
    for (const m of buf.matchAll(/data: (.*)/g)) {
      const e = JSON.parse(m[1]);
      if (events.at(-1) !== e.status) events.push(e.status);
      if (['ready', 'failed'].includes(e.status)) ctl.abort();
    }
    buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
  }
} catch {
  /* aborted */
}
rec('RED-1', 'after a Redis restart: queue and progress events work', (await waitReady(att.id)).doc?.status === 'ready' && events.includes('ready'), `events=${events.join('>')}`);
await send('DELETE', `/conversations/${c.id}`);
await new Promise((r) => setTimeout(r, 3000));
rec('RED-2', 'after a Redis restart: deleting a chat removes its attachment', (await fetch(`${API}/documents/${att.id}`)).status === 404 && (await fetch(`${API}/media/${att.id}`)).status === 404, '');
save();
