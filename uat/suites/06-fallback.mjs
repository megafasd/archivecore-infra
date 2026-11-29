// 06 Fallback (disruptive: stops the reranker, starts it again): with
// RERANK_ENABLED=true and the reranker down, answers fall back to the
// similarity and keyword cutoffs, and health says so. Needs 04-media's
// uat-big-log.md and uat-mixed-report.pdf (run 04 first). Run with --yes.
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT, ask, getJson, newConv, recorder, short } from '../lib.mjs';

if (!process.argv.includes('--yes')) {
  console.log('06-fallback stops and restarts the reranker container. Run with --yes.');
  process.exit(0);
}
const compose = (args) => execSync(`docker compose -f "${join(ROOT, '..', 'docker-compose.yml')}" ${args}`, { stdio: 'ignore' });
const { rec, save } = recorder('fallback');

compose('stop reranker');
try {
  await new Promise((r) => setTimeout(r, 2000));
  const h = await getJson('/health');
  rec('FB-0', 'health reports the fallback, overall ok', h.ok && h.reranker?.ok === false && /cutoffs/.test(h.reranker?.detail ?? ''), JSON.stringify(h.reranker));
  for (const [id, q, re, wantExcerpts] of [
    ['FB-1', 'Who approved the repairs for work order WO-83316?', /Delphine Osei/i, true],
    ['FB-2', 'What is the generator service contract GEN-50917 for?', /Tullymore|generator/i, true],
    ['FB-3', 'What extension is the Harrowgate facilities desk on?', /4402/, true],
    ['FB-4', 'Write a haiku about autumn rain.', /./, false],
    ['FB-5', 'What is the boiling point of water at sea level?', /100/, false],
  ]) {
    const c = await newConv();
    const o = await ask(c.id, { content: q });
    const used = o.hits.filter((h) => h.n != null);
    rec(id, q, re.test(o.answer) && (wantExcerpts ? used.length > 0 : used.length === 0) && o.events.retrieval?.rerankThreshold == null, `used=${used.length} keptBy=[${[...new Set(used.map((h) => h.keptBy))]}] ${(o.ms / 1000).toFixed(1)}s | A: ${short(o.answer, 90)}`);
  }
} finally {
  compose('start reranker');
}
for (let i = 0; i < 30 && !(await getJson('/health')).reranker?.ok; i++) await new Promise((r) => setTimeout(r, 2000));
rec('FB-9', 'the reranker is back', (await getJson('/health')).reranker?.ok === true, '');
save();
