// 04 Media: scanned PDFs (OCR) with page numbers, camera photos (6000x4000
// yuvj422p JPEGs, which once failed to ingest), a large text file, and a
// corrupt photo whose failure is told, not passed over. Standalone.
import { ask, getJson, newConv, recorder, short, upload, waitReady } from '../lib.mjs';

const { rec, save } = recorder('media');
const ingest = async (file, mime, conversationId) => {
  const up = await upload(file, { mime, conversationId });
  return up.body?.id ? (await waitReady(up.body.id)).doc : { status: `HTTP ${up.status}` };
};
const chunksOf = (id) => getJson(`/documents/${id}/chunks`);

// ---- Scanned pages
for (const [file, page] of [['uat-scan-only.pdf', 1], ['uat-mixed-report.pdf', 2]]) {
  const d = await ingest(file, 'application/pdf');
  const ch = d.id ? await chunksOf(d.id) : [];
  const scan = ch.find((c) => /WO-?\s?83316/.test(c.content));
  const facts = ['WO-83316', 'Delphine Osei', '18,250', '9 February'].filter((f) => scan?.content.replace(/\s+/g, ' ').includes(f));
  rec(`OCR-${file}`, `${file}: scanned page read, with its page number`, d.status === 'ready' && scan?.page === page && facts.length >= 3, `status=${d.status} page=${scan?.page} facts ${facts.length}/4`);
  if (file === 'uat-mixed-report.pdf') rec('OCR-mixed-pages', 'text pages keep their own numbers beside the scan', ch.find((c) => c.content.includes('4402'))?.page === 3, `pages=[${ch.map((c) => c.page)}]`);
}
const c1 = await newConv();
const q1 = await ask(c1.id, { content: 'Who approved the repairs for work order WO-83316, and what is the estimated cost?' });
const scanCite = q1.citations.find((c) => /scan-only|mixed-report/.test(c.filename));
rec('OCR-ASK', 'answered from a scanned page, cited to it', /Delphine Osei/i.test(q1.answer) && /18,?250/.test(q1.answer) && !!scanCite, `page=${scanCite?.page} | A: ${short(q1.answer, 120)}`);

// ---- Camera photos
for (const [file, q, re] of [
  ['uat-camera-landscape.JPG', 'What does stall 27 at the harbour market sell?', /saffron/i],
  ['uat-camera-portrait.jpg', 'Which gate is shown on the portrait sign?', /\b9\b|nine/i],
]) {
  const d = await ingest(file, 'image/jpeg');
  rec(`IMG-${file}`, `${file} (camera JPEG) ingests`, d.status === 'ready', `status=${d.status} err=${d.error || '-'}`);
  const c = await newConv();
  const o = await ask(c.id, { content: q });
  rec(`IMG-ASK-${file}`, q, re.test(o.answer), `A: ${short(o.answer, 100)}`);
}

// ---- A file that cannot be processed: plain error, and the model is told.
const c2 = await newConv();
const bad = await ingest('uat-corrupt.jpg', 'image/jpeg', c2.id);
rec('BAD-1', 'a corrupt photo fails with a plain error', bad.status === 'failed' && /could not be read/i.test(bad.error ?? ''), `err="${bad.error}"`);
const o = await ask(c2.id, { content: 'Which of my songs would fit this picture?', attachmentIds: [bad.id] });
const told = /could ?n['’]?o?t (be )?(read|process|open|load)|unable to (read|open|process|view)|failed|again/i.test(o.answer);
const denies = /haven['’]?t (shared|sent|uploaded|attached)|if you (attach|upload|share)/i.test(o.answer);
rec('BAD-2', 'sent anyway, the model says the file could not be read', told && !denies, `A: ${short(o.answer, 160)}`, { soft: true });

// ---- A large file
const big = await ingest('uat-big-log.md', 'text/markdown');
const bch = big.id ? await chunksOf(big.id) : [];
rec('BIG-1', '150 KB text file ingests, chunks near 400 tokens', big.status === 'ready' && Math.max(...bch.map((c) => c.tokenCount)) <= 460, `chunks=${bch.length} max=${Math.max(...bch.map((c) => c.tokenCount))}`);
const c3 = await newConv();
const q3 = await ask(c3.id, { content: 'What is the service contract number for the Tullymore depot generator, and who renewed it?' });
rec('BIG-2', 'the fact buried in it is found', /GEN-50917/.test(q3.answer) && /Isolde Marchetti/i.test(q3.answer), `A: ${short(q3.answer, 100)}`);
const q4 = await ask(c3.id, { content: 'Summarize uat-big-log.md' });
rec('BIG-3', 'summarising a file larger than the context stays in budget', q4.status === 200 && q4.events.done?.usage?.promptTokens <= 8192 - 1024, `promptTokens=${q4.events.done?.usage?.promptTokens}`);

// ---- Exact codes with the reranker on (one sentence of a long chunk)
const c4 = await newConv();
const code = await ask(c4.id, { content: 'What is GEN-50917?' });
rec('CODE-1', 'a code buried in a long chunk is answered', /Tullymore|generator/i.test(code.answer), `keptBy=[${[...new Set(code.hits.filter((h) => h.n != null).map((h) => h.keptBy))]}] | A: ${short(code.answer, 100)}`);
save();
