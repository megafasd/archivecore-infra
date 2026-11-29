// 01 Ingestion: one file per modality to the library, progress events, chunk
// inspector data, and refused uploads. Writes out/docs.json for later suites.
import { API, getJson, recorder, saveJson, upload, waitReady } from '../lib.mjs';

const { rec, save } = recorder('ingest');

const files = [
  ['uat-glimmerfax-handbook.md', 'text/markdown', 'text'],
  ['uat-ferncastle-invoice.pdf', 'application/pdf', 'text'],
  ['uat-warehouse-sign.png', 'image/png', 'image'],
  ['uat-standup.wav', 'audio/wav', 'audio'],
  ['uat-orchid-review.mp4', 'video/mp4', 'video'],
];

/** Follows a document's progress stream, collecting the stages seen. */
async function stagesOf(id, timeoutMs = 600000) {
  const stages = [];
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${API}/documents/${id}/events`, { signal: ctl.signal });
    const dec = new TextDecoder();
    let buf = '';
    for await (const part of r.body) {
      buf += dec.decode(part, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, i).match(/^data: (.*)$/m)?.[1];
        buf = buf.slice(i + 2);
        if (!data) continue;
        const ev = JSON.parse(data);
        if (stages.at(-1) !== ev.status) stages.push(ev.status);
        if (ev.status === 'ready' || ev.status === 'failed') ctl.abort();
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timer);
  }
  return stages;
}

const docs = {};
for (const [f, mime, modality] of files) {
  const up = await upload(f, { mime });
  rec(`ING-${f}`, `upload ${f}`, up.status === 201 && up.body?.modality === modality, `HTTP ${up.status}, modality=${up.body?.modality}`);
  if (up.body?.id) docs[f] = up.body.id;
}
// One job at a time: follow them in order.
for (const [f] of files) {
  const id = docs[f];
  if (!id) continue;
  const t0 = Date.now();
  const stages = await stagesOf(id);
  const d = await getJson(`/documents/${id}`);
  rec(`ING-${f}-ready`, `${f} reaches ready`, d.status === 'ready' && d.chunkCount > 0, `stages=${stages.join('>')} chunks=${d.chunkCount} ${((Date.now() - t0) / 1000).toFixed(1)}s err=${d.error || '-'}`);
  const chunks = await getJson(`/documents/${id}/chunks`);
  saveJson(`chunks-${f}.json`, chunks);
  rec(`INS-${f}`, `chunk inspector data for ${f}`, chunks.length > 0 && typeof chunks[0].content === 'string' && chunks[0].embeddingDim > 0, `n=${chunks.length} dim=${chunks[0]?.embeddingDim}`);
}

// Extraction quality: the facts each fixture holds.
const chunksText = async (f) => (await getJson(`/documents/${docs[f]}/chunks`)).map((c) => c.content).join(' ');
for (const [f, facts] of [
  ['uat-ferncastle-invoice.pdf', ['INV-55120', '9,875.40']],
  ['uat-warehouse-sign.png', ['B-17', '425']],
  ['uat-standup.wav', ['Wilhelmina Thorne', 'Pelican']],
  ['uat-orchid-review.mp4', ['Captain Drizzle', '7.2 million']],
]) {
  if (!docs[f]) continue;
  const t = await chunksText(f);
  const found = facts.filter((x) => t.includes(x));
  rec(`EXT-${f}`, `${f}: facts extracted (speech, OCR, slides)`, found.length === facts.length, `${found.length}/${facts.length} [${found.join('; ')}]`);
}
const pdf = docs['uat-ferncastle-invoice.pdf'] ? await getJson(`/documents/${docs['uat-ferncastle-invoice.pdf']}/chunks`) : [];
rec('EXT-pdf-pages', 'PDF chunks keep their page', pdf.find((c) => c.content.includes('INV-55120'))?.page === 2, `pages=[${pdf.map((c) => c.page)}]`);

// Refused uploads.
const bad = await upload('uat-bad.exe', { mime: 'application/x-msdownload' });
rec('NEG-415', 'unsupported type refused with 415', bad.status === 415, `HTTP ${bad.status}`);
const empty = await upload('uat-empty.txt', { mime: 'text/plain' });
rec('NEG-EMPTY', 'empty file refused with 400 before anything is stored', empty.status === 400, `HTTP ${empty.status} ${JSON.stringify(empty.body?.message)}`);
const none = await fetch(`${API}/documents`, { method: 'POST', body: new FormData() });
rec('NEG-NOFILE', 'upload without a file refused with 400', none.status === 400, `HTTP ${none.status}`);

const missing = files.map(([f]) => f).filter((f) => !docs[f]);
if (missing.length) rec('ING-ALL', 'every fixture uploaded', false, `missing: ${missing.join(', ')}`);
await Promise.all(Object.values(docs).map((id) => waitReady(id)));
saveJson('docs.json', docs);
save();
