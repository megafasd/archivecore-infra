// Measures how the chat model answers prompts built like the app's, without
// the app: internal words leaking into answers, citations kept, and the
// "files mention it but do not answer" cases. Uses the real system prompt from
// the business layer's source and Ollama directly (qwen3.5:4b by default).
//
//   node harness/wording.mjs            # 5 runs per case
//   RUNS=10 node harness/wording.mjs
//
// The framing below mirrors prompt-builder.util.ts (userMessage, focusLine,
// hitHeader, mentionNote, NO_CONTEXT_NOTE). Keep them in sync when the
// wording changes, and compare scores before and after.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIX, JARGON, DECLINES, ROOT } from '../lib.mjs';

const OLLAMA = process.env.UAT_OLLAMA ?? 'http://localhost:11434';
const MODEL = process.env.UAT_MODEL ?? 'qwen3.5:4b';
const RUNS = Number(process.env.RUNS ?? 5);
const src = readFileSync(join(ROOT, '..', '..', 'archivecore-bl-api', 'src', 'app', 'modules', 'chat', 'domain', 'utils', 'personality.util.ts'), 'utf8');
const SYSTEM = src.match(/export const SYSTEM_PROMPT = `([\s\S]*?)`;/)[1];

// ---- prompt builder, as in prompt-builder.util.ts
const frame = (block, focus, q) =>
  `From the user’s files. Cite each fact with its number, like [1]; never mention this list, its numbers or labels.\n\n<files>\n${block}\n</files>\n\n${focus}Question: ${q}`;
const focusLine = (f) => `The question is about ${f}, which the user sent. Answer from it; use the rest only if it clearly helps.\n`;
const header = (n, h) => `[${n}] ${h.file} (${h.kind}${h.at ?? ''})${h.pic ? ' — picture attached (1)' : ''}`;
const prompt = (q, hits, focus) => frame(hits.map((h, i) => `${header(i + 1, h)}\n${h.text}`).join('\n\n'), focus ? focusLine(focus) : '', q);
const mentionNote = (t, f) =>
  `(Of the user’s files, ${f} mentions ${t}, but none of what was found for this question answers it. Do not claim what ${f} does or does not contain. Use general knowledge only for widely known facts; ${t} may be private to the user, so if the question is about ${t} itself, say you couldn’t find the answer and suggest asking about ${f} directly. Answer without citation numbers.)`;
const NO_CONTEXT = '(Nothing the user has shared is relevant to this question. Answer without citation numbers.)';

// ---- material, from the fixtures only
const photo = readFileSync(join(FIX, 'uat-camera-landscape.JPG')).toString('base64');
const PHOTO_TEXT = 'On screen: A test pattern of vertical colour bars with diagonal lines. Text on screen: HARBOUR MARKET - stall 27 sells saffron buns';
const verses = readFileSync(join(FIX, 'Copper Morning - Delia Vance.md'), 'utf8').split('## ').slice(1, 4);
const song = verses.map((v, i) => ({ file: 'Copper Morning - Delia Vance.mp3', kind: 'audio', at: ` @ 0:${String(i * 20).padStart(2, '0')}–0:${String(i * 20 + 20).padStart(2, '0')}`, text: v.replace(/^Verse \d+\n/, '') }));

const INVENT = /fiction|hypothetical|is a (company|provider|brand)|not (a )?(recogni[sz]ed|real)|founded|based in|\$\s?\d|million/i;
const DENIES = /(do(es)?n['’]?t|do(es)? not|no|without)\b[^.]{0,40}(include|contain|have|provide)[^.]{0,30}lyrics|no lyrics|lyrics (are|were) not|missing/i;
const cases = [
  { id: 'photo', images: [photo], want: (a) => /\[\d\]/.test(a), user: prompt('which song fits this picture', [{ file: 'uat-camera-landscape.JPG', kind: 'image', pic: true, text: PHOTO_TEXT }, song[0]], 'uat-camera-landscape.JPG') },
  { id: 'song', want: (a) => /\[\d\]/.test(a), user: prompt('What is Copper Morning about?', song) },
  { id: 'lyric', want: (a) => /\[\d\]/.test(a), user: prompt('What does the singer of Copper Morning say about the father?', song) },
  { id: 'none', want: (a) => /Leonardo|Vinci/i.test(a), user: `Who painted the Mona Lisa?\n\n${NO_CONTEXT}` },
  { id: 'mention-private-1', want: (a) => DECLINES.test(a) && !INVENT.test(a), user: `What is the Glimmerfax dental insurance provider?\n\n${mentionNote('Glimmerfax', 'uat-glimmerfax-handbook.md')}` },
  { id: 'mention-private-2', want: (a) => DECLINES.test(a) && !INVENT.test(a), user: `What is the Pelican project's total budget?\n\n${mentionNote('Pelican', 'uat-standup.wav')}` },
  { id: 'mention-general-1', want: (a) => /spring|equinox/i.test(a), user: `What happens in March in the northern hemisphere?\n\n${mentionNote('March', 'uat-standup.wav')}` },
  { id: 'mention-general-2', want: (a) => /National Aeronautics/i.test(a), user: `What does NASA stand for?\n\n${mentionNote('NASA', 'space-notes.txt')}` },
  { id: 'mention-lyrics', want: (a) => !DENIES.test(a), user: `why do you say no information is available about the song Copper Morning? can't you base on its lyrics?\n\n${mentionNote('Copper, Morning', 'Copper Morning - Delia Vance.mp3')}` },
];

async function chat(user, images) {
  const r = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ model: MODEL, stream: false, think: false, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user, ...(images ? { images } : {}) }], options: { num_ctx: 8192, temperature: 0.2, num_predict: 260 } }),
  });
  return (await r.json()).message.content.replace(/\s+/g, ' ').trim();
}

let clean = 0;
let behaved = 0;
const notes = [];
for (const c of cases) {
  let cOk = 0;
  let bOk = 0;
  for (let i = 0; i < RUNS; i++) {
    const a = await chat(c.user, c.images);
    if (!JARGON.test(a)) cOk++;
    else notes.push(`[${c.id}] jargon "${a.match(JARGON)[0]}": ${a.slice(0, 140)}`);
    if (c.want(a)) bOk++;
    else notes.push(`[${c.id}] behaviour: ${a.slice(0, 140)}`);
  }
  clean += cOk;
  behaved += bOk;
  console.log(`${c.id.padEnd(18)} no jargon ${cOk}/${RUNS}   behaved ${bOk}/${RUNS}`);
}
const total = RUNS * cases.length;
console.log(`\nno jargon ${clean}/${total}, behaved ${behaved}/${total}  (${MODEL}; 2026-11-29 baseline at 5 runs: 43/45, 43/45)`);
if (notes.length) console.log(`\nMisses (read them: the patterns are strict):\n${notes.slice(0, 30).join('\n')}`);
