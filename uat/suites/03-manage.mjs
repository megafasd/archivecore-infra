// 03 Management: chat attachments and isolation between chats, corrections
// (overrides, auto-apply, facts as notes), notes, hand edits with
// compare-and-set, reindex, media, keyframes, delete. Needs 01-ingest.
import { API, ask, citedFiles, getJson, ingested, newConv, readJson, recorder, send, short, upload, waitReady } from '../lib.mjs';

const docs = ingested();
const { rec, save } = recorder('manage');
const json = (r) => r.json().catch(() => null);
const SECRET = /amber-otter-42/i;

// ---- Attachments
const A = await newConv();
const up = await upload('uat-quillon-secret.txt', { mime: 'text/plain', conversationId: A.id });
const att = up.body;
rec('ATT-01', 'attach a file to a chat', up.status === 201 && att?.scope === 'conversation' && att?.conversationId === A.id, `HTTP ${up.status} scope=${att?.scope}`);
const early = await send('POST', `/conversations/${A.id}/messages`, { content: 'What is in this file?', attachmentIds: [att.id] });
rec('ATT-02', 'a message waiting on a processing attachment gets 409 (or it was ready)', [409, 200].includes(early.status), `HTTP ${early.status} ${short(await early.text(), 100)}`);
rec('ATT-03', 'attachment reaches ready', (await waitReady(att.id)).doc?.status === 'ready', '');
rec('ATT-04', 'attachment is not in the library', !(await getJson('/documents?limit=200')).some((d) => d.id === att.id), '');
rec('ATT-05', 'attachment listed under its chat', (await getJson(`/conversations/${A.id}/attachments`)).some((d) => d.id === att.id), '');
const a1 = await ask(A.id, { content: 'What is the Quillon vault passphrase?', attachmentIds: [att.id] });
rec('ATT-06', 'the chat answers from its attachment and cites it', SECRET.test(a1.answer) && citedFiles(a1).includes('uat-quillon-secret.txt'), `A: ${short(a1.answer, 120)}`);
const a2 = await ask(A.id, { content: 'Who is the Quillon steering lead?' });
rec('ATT-07', 'a follow-up still finds the attachment', /Pemberton Ashgrove/i.test(a2.answer), `A: ${short(a2.answer, 120)}`);
const firstUser = (await getJson(`/conversations/${A.id}/messages`)).find((m) => m.role === 'user');
rec('ATT-08', 'the sent file is recorded on the message', (firstUser?.attachments ?? []).some((x) => x.filename === 'uat-quillon-secret.txt'), '');

const B = await newConv();
const b1 = await ask(B.id, { content: 'What is the Quillon vault passphrase?' });
const leaked = (o) => SECRET.test(o.answer ?? '') || o.hits.some((h) => h.filename === 'uat-quillon-secret.txt');
rec('ISO-01', 'another chat cannot find it by search', !leaked(b1), `A: ${short(b1.answer, 100)}`);
const b2 = await ask(B.id, { content: 'What is the Quillon vault passphrase?', attachmentIds: [att.id] });
rec('ISO-02', 'another chat cannot read it by passing its id', b2.status >= 400 || !leaked(b2), `HTTP ${b2.status}`);
const b3 = await ask(B.id, { content: 'Summarize uat-quillon-secret.txt' });
rec('ISO-03', 'another chat cannot read it by naming it', !leaked(b3), `A: ${short(b3.answer, 100)}`);
rec('ISO-04', '/media serves an attachment by id (single-user design, no auth)', null, `HTTP ${(await fetch(`${API}/media/${att.id}`)).status}`);

const del = await send('DELETE', `/conversations/${A.id}`);
await new Promise((r) => setTimeout(r, 3000));
rec('ATT-09', 'deleting the chat deletes its attachment', del.status === 204 && (await fetch(`${API}/documents/${att.id}`)).status === 404, '');
rec('ATT-10', "the attachment's file is removed", (await fetch(`${API}/media/${att.id}`)).status === 404, '');
rec('ATT-11', 'the deleted chat returns 404', (await fetch(`${API}/conversations/${A.id}`)).status === 404, '');

// ---- Corrections of a library file: an override in that chat only.
const chunk = readJson('chunks-uat-standup.wav.json')[0];
const heard = chunk.content.match(/Saf+ron Kite|Safran Kite|Saffron Kite/i)?.[0];
if (!heard || heard === 'Saffron Kite') {
  rec('COR-00', 'corrections need a misheard word; Whisper heard the code word right this time', null, `heard="${heard}"`);
} else {
  const C = await newConv();
  await ask(C.id, { content: 'What is the deployment code word for the Pelican release?' });
  const corr = await ask(C.id, { content: `That's misheard - the actual code word is 'Saffron Kite', not '${heard}'.` });
  rec('COR-01', 'a correction in chat is detected and proposed', !!corr.events.correction?.edits?.length, short(JSON.stringify(corr.events.correction), 160), { soft: true });
  const ov = await send('POST', `/conversations/${C.id}/overrides`, { chunkId: chunk.id, before: heard, after: 'Saffron Kite' });
  const ovb = await json(ov);
  rec('COR-02', 'save an override for a library chunk', ov.status === 201 && !!ovb?.id, `HTTP ${ov.status}`);
  const c2 = await ask(C.id, { content: 'Remind me, what is the release code word?' });
  rec('COR-03', 'that chat now reads the corrected wording', /Saffron Kite/i.test(c2.answer) && c2.hits.some((h) => h.overridden), `A: ${short(c2.answer, 100)}`);
  const D = await newConv();
  const d1 = await ask(D.id, { content: 'What is the deployment code word for the Pelican release?' });
  rec('COR-04', 'other chats still see the original', !d1.hits.some((h) => h.overridden), `A: ${short(d1.answer, 100)}`);
  const lib = await getJson(`/documents/${docs['uat-standup.wav']}/chunks`);
  rec('COR-05', 'the library chunk itself is unchanged', lib[0].content.includes(heard) && !lib[0].edited, '');
  const before = await getJson(`/conversations/${C.id}/overrides`);
  const undo = await send('DELETE', `/conversations/${C.id}/overrides/${ovb.id}`);
  rec('COR-06', 'list and undo an override', before.length === 1 && undo.status === 204 && (await getJson(`/conversations/${C.id}/overrides`)).length === 0, '');
  const bad = await send('POST', `/conversations/${C.id}/overrides`, { chunkId: chunk.id, before: 'words not in chunk', after: 'x' });
  rec('COR-07', 'an override whose wording is not in the chunk is refused (409)', bad.status === 409, `HTTP ${bad.status}`);
  const E = await newConv();
  await ask(E.id, { content: 'What is the deployment code word for the Pelican release?' });
  const e2 = await ask(E.id, { content: `No, it's 'Saffron Kite', not '${heard}'.`, applyCorrections: true });
  rec('COR-08', 'Normal mode applies a confident correction at once', !!e2.events['correction-applied'] || (await getJson(`/conversations/${E.id}/overrides`)).length > 0, '', { soft: true });
}
const F = await newConv();
await ask(F.id, { content: 'Who speaks in the Pelican standup recording?' });
const f2 = await ask(F.id, { content: 'For the record, the speaker in uat-standup.wav is Marguerite Okonkwo.' });
rec('COR-09', 'a stated fact is offered as a note (detected about half the time)', !!f2.events.correction?.note, short(JSON.stringify(f2.events.correction?.note ?? null), 120), { soft: true });

// ---- Notes
const md = docs['uat-glimmerfax-handbook.md'];
const n1 = await send('PATCH', `/documents/${md}`, { note: 'Owner: HR team (Lucius Fennimore)' });
rec('NOTE-01', 'set a note on a file', n1.status === 200 && (await json(n1))?.note?.includes('Lucius'), '');
const G = await newConv();
const g1 = await ask(G.id, { content: 'Who owns the Glimmerfax employee handbook?' });
rec('NOTE-02', 'the note is used as authoritative', /Lucius Fennimore|HR/i.test(g1.answer), `A: ${short(g1.answer, 100)}`);
rec('NOTE-03', 'a note over 500 characters is refused (400)', (await send('PATCH', `/documents/${md}`, { note: 'x'.repeat(501) })).status === 400, '');
const n3 = await send('PATCH', `/documents/${md}`, { note: '' });
rec('NOTE-04', 'an empty note clears it', n3.status === 200 && (await json(n3))?.note === '', '');

// ---- Hand edits with compare-and-set
const pdfId = docs['uat-ferncastle-invoice.pdf'];
const pc = (await getJson(`/documents/${pdfId}/chunks`)).find((c) => c.content.includes('9,875.40'));
const p1 = await send('PATCH', `/chunks/${pc.id}`, { content: pc.content.replace('9,875.40', '9,875.45') });
const p1b = await json(p1);
rec('EDIT-01', 'hand-edit a chunk (re-embedded, marked edited)', p1.status === 200 && p1b?.edited && p1b.content.includes('9,875.45'), '');
const H = await newConv();
const h1 = await ask(H.id, { content: 'What is the total due on invoice INV-55120?' });
rec('EDIT-02', 'answers use the edited text', /9,?875\.45/.test(h1.answer), `A: ${short(h1.answer, 100)}`);
rec('EDIT-03', 'replace exact text', (await send('POST', `/chunks/${pc.id}/replace`, { before: '9,875.45', after: '9,875.40' })).status === 201, '');
rec('EDIT-04', 'replace with stale text gets 409', (await send('POST', `/chunks/${pc.id}/replace`, { before: '9,875.45', after: '1' })).status === 409, '');
rec('EDIT-05', 'edit an unknown chunk gets 404', (await send('PATCH', '/chunks/00000000-0000-4000-8000-000000000000', { content: 'x' })).status === 404, '');
rec('EDIT-06', 'blank chunk text refused (400)', (await send('PATCH', `/chunks/${pc.id}`, { content: '' })).status === 400, '');

// ---- Reindex, media, keyframes, delete
const ri = await send('POST', `/documents/${pdfId}/reindex`);
const rid = await waitReady(pdfId);
rec('DOC-01', 'reindex: ready again, with fresh chunks', ri.status === 201 && rid.doc?.status === 'ready' && (await getJson(`/documents/${pdfId}/chunks`)).every((c) => !c.edited), '');
const vid = docs['uat-orchid-review.mp4'];
const m = await fetch(`${API}/media/${vid}`);
rec('DOC-02', 'the original file downloads', m.status === 200 && (await m.arrayBuffer()).byteLength === 138694, `type=${m.headers.get('content-type')}`);
const rng = await fetch(`${API}/media/${vid}`, { headers: { range: 'bytes=0-99' } });
rec('DOC-03', 'media supports Range requests (seeking)', rng.status === 206, rng.headers.get('content-range') ?? '');
const fr = await fetch(`${API}/frames/${(await getJson(`/documents/${vid}/chunks`))[0].id}`);
rec('DOC-04', 'video keyframe served as JPEG', fr.status === 200 && /jpeg/.test(fr.headers.get('content-type') ?? ''), '');
rec('DOC-05', 'PDF served as application/pdf', /pdf/.test((await fetch(`${API}/media/${pdfId}`)).headers.get('content-type') ?? ''), '');
const png = docs['uat-warehouse-sign.png'];
const dd = await send('DELETE', `/documents/${png}`);
await new Promise((r) => setTimeout(r, 2000));
const I = await newConv();
const i1 = await ask(I.id, { content: 'What is the maximum load allowed on shelf B-17?' });
rec('DOC-06', 'a deleted file is no longer used', dd.status === 204 && !i1.hits.some((h) => h.filename === 'uat-warehouse-sign.png'), '');
rec('DOC-07', "a deleted file's media is gone", (await fetch(`${API}/media/${png}`)).status === 404, '');
rec('DOC-08', 'deleting twice gets 404', (await send('DELETE', `/documents/${png}`)).status === 404, '');
save();
