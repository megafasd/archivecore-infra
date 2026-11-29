// 05 Focus: which files a question is about. A photo sent with the message
// (not earlier ones), a file named by the title part of "Title - Artist",
// a comparison of two such files (each over 8 chunks, so each needs its own
// share), and plain language throughout. Standalone.
import { JARGON, ask, newConv, recorder, short, upload, usedFiles, waitReady } from '../lib.mjs';

const { rec, save } = recorder('focus');
const answers = [];
const say = (id, o) => (answers.push([id, o.answer]), o);
const attach = async (conv, file, name) => (await waitReady((await upload(file, { name, mime: 'image/jpeg', conversationId: conv })).body.id)).doc;

// ---- The photo sent is the one meant
const c = await newConv();
const a = await attach(c.id, 'uat-camera-landscape.JPG', 'PHOTO_A.JPG');
const q1 = say('PH-1', await ask(c.id, { content: 'What is in this picture?', attachmentIds: [a.id] }));
rec('PH-1', 'photo A sent: the answer is about it', usedFiles(q1).includes('PHOTO_A.JPG') && /saffron|stall 27|harbour/i.test(q1.answer), `used=[${usedFiles(q1)}] | A: ${short(q1.answer, 120)}`);
const b = await attach(c.id, 'uat-camera-portrait.jpg', 'PHOTO_B.JPG');
const q2 = say('PH-2', await ask(c.id, { content: 'which song fits this picture', attachmentIds: [b.id] }));
rec('PH-2', 'photo B sent: only B is used, never the earlier A', usedFiles(q2).includes('PHOTO_B.JPG') && !usedFiles(q2).includes('PHOTO_A.JPG'), `used=[${usedFiles(q2)}]`);
const q3 = say('PH-3', await ask(c.id, { content: "i'm just referring to PHOTO_B.JPG" }));
rec('PH-3', 'naming B: only B', usedFiles(q3).filter((f) => f.startsWith('PHOTO')).every((f) => f === 'PHOTO_B.JPG'), `used=[${usedFiles(q3)}]`);
const q4 = say('PH-4', await ask(c.id, { content: 'compare it with the previous photo, PHOTO_A.JPG' }));
rec('PH-4', 'asking for the earlier photo still brings it', usedFiles(q4).includes('PHOTO_A.JPG'), `used=[${usedFiles(q4)}]`);

// ---- Files named by title, compared
const SONGS = { harbour: 'Harbour Lights - The Wavecrest.md', copper: 'Copper Morning - Delia Vance.md' };
for (const f of Object.values(SONGS)) {
  const up = await upload(f, { mime: 'text/markdown' });
  const d = (await waitReady(up.body.id)).doc;
  rec(`SONG-up-${f}`, `${f} ingests with more than 8 chunks`, d.status === 'ready' && d.chunkCount > 8, `chunks=${d.chunkCount}`);
}
const s = await newConv();
const by = (o, f) => o.hits.filter((h) => h.n != null && h.filename === f).length;
for (const [id, q] of [
  ['SONG-1', 'Compare the songs Harbour Lights and Copper Morning.'],
  ['SONG-2', 'How is Copper Morning different from Harbour Lights?'],
]) {
  const o = say(id, await ask(s.id, { content: q }));
  rec(id, `${q}: both songs, named by title only, get excerpts`, by(o, SONGS.harbour) > 0 && by(o, SONGS.copper) > 0, `harbour=${by(o, SONGS.harbour)} copper=${by(o, SONGS.copper)} focus=${o.hits.filter((h) => h.focus).length}`);
}
const t = say('SONG-3', await ask(s.id, { content: 'What does Copper Morning say about the father?' }));
rec('SONG-3', 'a question naming one song by title is answered from it', by(t, SONGS.copper) > 0 && /furnace|gloves|worked/i.test(t.answer), `A: ${short(t.answer, 120)}`);

// ---- A name a file holds in passing is no mention (a statement's address)
const card = await upload('uat-card-statement.md', { mime: 'text/markdown' });
await waitReady(card.body.id);
const ph = say('MEN-1', await ask((await newConv()).id, { content: "what cheeses can i substitute for lasagna that's locally available in the Philippines?" }));
rec('MEN-1', 'a country in a statement\'s address does not make the statement "mention" it', (ph.events.retrieval?.mentions ?? []).length === 0, `mentions=${JSON.stringify(ph.events.retrieval?.mentions)}`);
rec('MEN-2', 'and the answer does not talk about the files', !/your files|provided files|statement|uat-card/i.test(ph.answer), `A: ${short(ph.answer, 120)}`, { soft: true });

// ---- Plain language in every answer above
const leaks = answers.filter(([, x]) => JARGON.test(x));
rec('LANG-1', 'no internal words, labels or empty brackets in answers', leaks.length === 0, leaks.map(([id, x]) => `${id}: "${x.match(JARGON)[0]}"`).join('; ') || `${answers.length} answers clean`, { soft: true });
save();
