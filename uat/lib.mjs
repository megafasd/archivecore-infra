// Shared helpers for the UAT suites: API calls, answer streaming, result
// recording, and tracking of everything a suite creates (for cleanup.mjs).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const API = process.env.UAT_API ?? 'http://localhost:3000/rag/v1';
export const APP = process.env.UAT_APP ?? 'http://localhost:8080';
export const ROOT = import.meta.dirname;
export const FIX = join(ROOT, 'fixtures');
export const OUT = join(ROOT, 'out');
mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- tracking
const CREATED = join(OUT, 'created.json');
const readCreated = () =>
  existsSync(CREATED) ? JSON.parse(readFileSync(CREATED, 'utf8')) : { conversations: [], documents: [] };
function track(kind, id) {
  const c = readCreated();
  if (!c[kind].includes(id)) c[kind].push(id);
  writeFileSync(CREATED, JSON.stringify(c, null, 1));
}
export const created = readCreated;
/** For things made through the UI (the browser suite records what it creates). */
export const trackConversation = (id) => track('conversations', id);
export const trackDocument = (id) => track('documents', id);

// ---------------------------------------------------------------- results
/**
 * rec(id, name, pass, detail, { soft }) prints PASS/FAIL/NOTE. A soft check
 * depends on the model's wording or on a known limit: its failure is shown
 * (SOFT) but does not fail the suite.
 */
export function recorder(phase) {
  const results = [];
  const rec = (id, name, pass, detail, { soft = false } = {}) => {
    results.push({ id, name, pass, soft, detail });
    const tag = pass === null ? 'NOTE' : pass ? 'PASS' : soft ? 'SOFT' : 'FAIL';
    console.log(`${tag} ${id} ${name} :: ${detail}`);
  };
  const save = () => {
    writeFileSync(join(OUT, `results-${phase}.json`), JSON.stringify(results, null, 2));
    const count = (t) => results.filter(t).length;
    const failed = count((r) => r.pass === false && !r.soft);
    console.log(
      `\n== ${phase}: ${count((r) => r.pass === true)} pass, ${failed} fail, ` +
        `${count((r) => r.pass === false && r.soft)} soft, ${count((r) => r.pass === null)} note`,
    );
    if (failed) process.exitCode = 1;
  };
  return { rec, save, results };
}

// ---------------------------------------------------------------- API
export const getJson = async (path) => (await fetch(`${API}${path}`)).json();
export const send = (method, path, body) =>
  fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });

export async function newConv(title) {
  const r = await send('POST', '/conversations', title ? { title } : {});
  const c = await r.json();
  track('conversations', c.id);
  return c;
}

/** Uploads a fixture to the library, or to a conversation; tracked. */
export async function upload(file, { name = file, mime, conversationId } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([readFileSync(join(FIX, file))], { type: mime }), name);
  const r = await fetch(conversationId ? `${API}/conversations/${conversationId}/attachments` : `${API}/documents`, {
    method: 'POST',
    body: fd,
  });
  const body = await r.json().catch(() => null);
  if (body?.id) track('documents', body.id);
  return { status: r.status, body };
}

export async function waitReady(id, ms = 600000) {
  const t0 = Date.now();
  const stages = [];
  while (Date.now() - t0 < ms) {
    const d = await getJson(`/documents/${id}`).catch(() => ({ status: '(api down)' }));
    if (stages.at(-1) !== d.status) stages.push(d.status);
    if (['ready', 'failed'].includes(d.status)) return { doc: d, stages, ms: Date.now() - t0 };
    await new Promise((r) => setTimeout(r, 400));
  }
  return { doc: null, stages, ms };
}

/** Sends a message and reads the whole answer stream. */
export async function ask(convId, body, { abortAfterTokens } = {}) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const r = await fetch(`${API}/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: ctl.signal,
  });
  const out = { status: r.status, events: {}, tokens: '', firstTokenMs: null };
  if (!r.ok || !(r.headers.get('content-type') ?? '').includes('event-stream')) {
    out.body = await r.text();
    out.answer = '';
    out.hits = [];
    out.cited = [];
    out.citations = [];
    return out;
  }
  const dec = new TextDecoder();
  let buf = '';
  let ntok = 0;
  try {
    for await (const part of r.body) {
      buf += dec.decode(part, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = block.match(/^event: (.*)$/m)?.[1];
        const data = block.match(/^data: (.*)$/m)?.[1];
        if (!ev || !data) continue;
        const d = JSON.parse(data);
        if (ev === 'token') {
          if (out.firstTokenMs == null) out.firstTokenMs = Date.now() - t0;
          out.tokens += d.text;
          if (abortAfterTokens && ++ntok >= abortAfterTokens) ctl.abort();
        } else out.events[ev] = d;
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') throw e;
    out.aborted = true;
  }
  out.ms = Date.now() - t0;
  out.answer = out.events.done?.message?.content ?? out.tokens;
  out.citations = out.events.done?.message?.citations ?? [];
  out.cited = out.citations.filter((c) => c.cited);
  out.hits = out.events.retrieval?.hits ?? [];
  return out;
}

export const short = (s, n = 200) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const citedFiles = (o) => [...new Set(o.cited.map((c) => c.filename))];
export const usedFiles = (o) => o.hits.filter((h) => h.n != null).map((h) => h.filename);

/** Internal words that must not appear in answers. */
export const JARGON =
  /excerpt|passage|transcript|provided|chunk|\bsearch results?\b|\[image|image \d|picture attached|first image|second image|the material|\(\s*\)/i;
/** A plain "I don't know / couldn't find it". */
export const DECLINES =
  /(do(es)?n['’]?t|do(es)? not|none|no|cannot|can['’]?t|couldn['’]?t|could not|unable|nothing)\b[^.]*(cover|answer|mention|contain|include|specify|say|state|provide|information|details|find|know|identify)/i;

/** Ids written by 01-ingest (library fixtures every later suite relies on). */
export function ingested() {
  const f = join(OUT, 'docs.json');
  if (!existsSync(f)) throw new Error('Run suites/01-ingest.mjs first (out/docs.json is missing).');
  return JSON.parse(readFileSync(f, 'utf8'));
}

export function saveJson(name, value) {
  writeFileSync(join(OUT, name), JSON.stringify(value, null, 2));
}
export function readJson(name) {
  return JSON.parse(readFileSync(join(OUT, name), 'utf8'));
}
