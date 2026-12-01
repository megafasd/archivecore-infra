// Screenshots for docs/USER-GUIDE.md, taken in headless Chrome at 1440x900.
//
// Run it against a CLEAN stack holding only the invented test files, never
// against your own library (its file names would appear in the pictures):
//
//   cd archivecore-infra
//   docker compose -p archivecore-docs up -d        # fresh volumes (see docs/USER-GUIDE.md)
//   cd uat && node ui/docs-shots.mjs
//
// It uploads the fixtures it needs, builds sample chats through the API, and
// writes PNGs to ../docs/images. Clicks use positions at 1440x900 (Flutter
// paints a canvas), so a layout change may need these coordinates updated.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { APP, ROOT, ask, getJson, newConv, upload, waitReady } from '../lib.mjs';

const CHROME = process.env.UAT_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUTDIR = join(ROOT, '..', 'docs', 'images');
mkdirSync(OUTDIR, { recursive: true });

// ---- data: the library, and a few chats
const LIBRARY = [
  ['uat-glimmerfax-handbook.md', 'text/markdown'],
  ['uat-ferncastle-invoice.pdf', 'application/pdf'],
  ['uat-warehouse-sign.png', 'image/png'],
  ['uat-standup.wav', 'audio/wav'],
  ['uat-orchid-review.mp4', 'video/mp4'],
  ['uat-card-statement.md', 'text/markdown'],
];
const have = new Map((await getJson('/documents?limit=500')).map((d) => [d.filename, d.id]));
for (const [f, mime] of LIBRARY) {
  if (!have.has(f)) have.set(f, (await upload(f, { name: f, mime })).body.id);
}
for (const [f] of LIBRARY) await waitReady(have.get(f));

const answers = await newConv();
await ask(answers.id, { content: 'How much do I owe on invoice INV-55120 and when is it due?' });
await ask(answers.id, { content: 'What is the Orchid Line revenue target?' });

const ferryChat = await newConv();
const ferry = (await upload('qa/qa-ferry.mp3', { name: 'qa-ferry.mp3', mime: 'audio/mpeg', conversationId: ferryChat.id })).body;
await waitReady(ferry.id);
await ask(ferryChat.id, { content: 'What is this recording about?', attachmentIds: [ferry.id] });

// ---- browser
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const settings = (o) =>
  `for (const [k, v] of Object.entries(${JSON.stringify(o)})) localStorage.setItem('flutter.' + k, JSON.stringify(v));`;

async function open(path, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(settings({ developerMode: false, themeMode: 'light', personality: 'neutral', ...opts }));
  const p = await ctx.newPage();
  await p.goto(APP + path, { waitUntil: 'networkidle' });
  await p.waitForTimeout(4000);
  return p;
}
const save = (p, name, clip) => p.screenshot({ path: join(OUTDIR, `${name}.png`), ...(clip ? { clip } : {}) });
async function send(p, text, wait = 14000) {
  await p.mouse.click(575, 835);
  await p.keyboard.type(text, { delay: 15 });
  await p.keyboard.press('Enter');
  await p.waitForTimeout(wait);
}

try {
  // Normal mode
  let p = await open('/library');
  await save(p, 'library');
  await p.close();

  p = await open(`/library/${have.get('uat-orchid-review.mp4')}`, { developerMode: true });
  await save(p, 'chunk-inspector');
  await p.close();

  p = await open(`/chat/${answers.id}`);
  await save(p, 'chat-normal');
  await save(p, 'assistant-modes', { x: 1056, y: 123, width: 360, height: 245 });
  await p.mouse.click(430, 636); // the video's chip under the second answer
  await p.waitForTimeout(3500);
  await save(p, 'source-viewer');
  await p.close();

  p = await open(`/chat/${ferryChat.id}`);
  await save(p, 'chat-attachment');
  await send(p, 'When does the Bramblecove ferry leave?');
  await save(p, 'remember-question');
  await p.close();

  p = await open(`/chat/${answers.id}`, { themeMode: 'dark' });
  await save(p, 'dark-mode');
  await p.close();

  // Developer mode
  p = await open(`/chat/${answers.id}`, { developerMode: true });
  await save(p, 'dev-chat');
  await p.mouse.click(1327, 140); // CONTEXT tab
  await p.waitForTimeout(2500);
  await save(p, 'dev-context');
  await p.close();

  const devFerry = await newConv();
  const ferry2 = (await upload('qa/qa-ferry.mp3', { name: 'qa-ferry.mp3', mime: 'audio/mpeg', conversationId: devFerry.id })).body;
  await waitReady(ferry2.id);
  await ask(devFerry.id, { content: 'What is this recording about?', attachmentIds: [ferry2.id] });
  p = await open(`/chat/${devFerry.id}`, { developerMode: true });
  await send(p, 'When does the Bramblecove ferry leave?');
  await save(p, 'dev-correction');
  await p.close();
} finally {
  await browser.close();
}
console.log(`screenshots in ${OUTDIR}`);
