// UI checks in headless Chrome (playwright-core, no bundled browser):
// upload by browse and by real drag-and-drop (file, file + link, text only),
// the held message for a file that could not be processed, a source chip
// opening a video at its time (Normal mode), the gone-chat page, and the
// phone layout. Clicks use positions at 1440x900 (Flutter paints a canvas),
// so a layout change may need these coordinates updated. Screenshots: out/shots.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { APP, FIX, OUT, ask, getJson, newConv, recorder, trackConversation, trackDocument, upload, waitReady } from '../lib.mjs';

const CHROME = process.env.UAT_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SHOTS = join(OUT, 'shots');
mkdirSync(SHOTS, { recursive: true });
const { rec, save } = recorder('ui');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];
async function page(viewport = { width: 1440, height: 900 }) {
  const p = await (await browser.newContext({ viewport })).newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  return p;
}
const settle = (p, ms = 3500) => p.waitForTimeout(ms);
/** Clicks where a file picker opens; retried, since a click before the app is ready does nothing. */
async function chooseFile(p, x, y, file) {
  for (let attempt = 1; ; attempt++) {
    try {
      const [chooser] = await Promise.all([p.waitForEvent('filechooser', { timeout: 6000 }), p.mouse.click(x, y)]);
      return chooser.setFiles(file);
    } catch (e) {
      if (attempt === 3) throw e;
      await p.waitForTimeout(1500);
    }
  }
}
const libraryIds = async () => new Set((await getJson('/documents?limit=500')).map((d) => d.id));
/** Runs `action`, then waits for a new library document named `filename` (older copies don't count). */
async function uploadedBy(filename, action) {
  const before = await libraryIds();
  await action();
  for (let i = 0; i < 30; i++) {
    const d = (await getJson('/documents?limit=500')).find((x) => x.filename === filename && !before.has(x.id));
    if (d) {
      trackDocument(d.id);
      return (await waitReady(d.id)).doc;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

try {
  // ---- Library: browse, and real drags (Chrome DevTools drag events)
  const lib = await page();
  await lib.goto(`${APP}/library`, { waitUntil: 'networkidle' });
  await settle(lib);
  const picked = await uploadedBy('uat-ui-picked.md', () => chooseFile(lib, 720, 275, join(FIX, 'uat-ui-picked.md')));
  rec('UI-BROWSE', 'upload by clicking the drop zone', picked?.status === 'ready', '');
  const cdp = await lib.context().newCDPSession(lib);
  const drag = async (data) => {
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 720, y: 275, data });
    await lib.waitForTimeout(1500);
  };
  const before = await libraryIds();
  await drag({ items: [{ mimeType: 'text/plain', data: 'some selected text' }], dragOperationsMask: 1 });
  await drag({ items: [{ mimeType: 'text/uri-list', data: 'https://example.com/' }], dragOperationsMask: 1 });
  const added = [...(await libraryIds())].filter((id) => !before.has(id));
  rec('UI-DROP-text', 'dropping text or a link uploads nothing, without errors', added.length === 0 && errors.length === 0, `new=${added.length} errors=${errors.length}`);
  const dropped = await uploadedBy('uat-drop-file.md', () => drag({ items: [], files: [join(FIX, 'uat-drop-file.md')], dragOperationsMask: 1 }));
  rec('UI-DROP-file', 'dropping a file uploads it', dropped?.status === 'ready', '');
  const mixed = await uploadedBy('uat-drop-mixed.md', () =>
    drag({ items: [{ mimeType: 'text/uri-list', data: 'https://example.com/pic' }], files: [join(FIX, 'uat-drop-mixed.md')], dragOperationsMask: 1 }),
  );
  rec('UI-DROP-mixed', 'dropping a file with a link uploads the file', mixed?.status === 'ready', '');
  await lib.screenshot({ path: join(SHOTS, 'library.png') });
  // Headless Chrome hands a file input's click only to the page in front.
  await lib.close();

  // ---- A file that cannot be processed holds the message
  const chat = await page();
  await chat.bringToFront();
  await chat.goto(`${APP}/chat`, { waitUntil: 'networkidle' });
  await settle(chat);
  const posts = [];
  chat.on('request', (r) => r.method() === 'POST' && posts.push(r.url()));
  await chooseFile(chat, 325, 835, join(FIX, 'uat-corrupt.jpg')); // the paperclip
  await chat.waitForTimeout(5000);
  await chat.mouse.click(575, 835);
  await chat.keyboard.type('Which of my songs would fit this picture?', { delay: 5 });
  await chat.keyboard.press('Enter');
  await chat.waitForTimeout(3000);
  const held = chat.url().match(/chat\/([0-9a-f-]{36})/)?.[1];
  if (held) trackConversation(held);
  rec('UI-HELD', 'a message whose file failed is held, not sent', !posts.some((u) => u.endsWith('/messages')), `posts=${posts.length}`);
  await chat.screenshot({ path: join(SHOTS, 'held.png'), clip: { x: 284, y: 640, width: 760, height: 240 } });

  // ---- A source chip opens the video at its time (Normal mode)
  const vid = await upload('uat-kestrel-tour.mp4', { mime: 'video/mp4' });
  await waitReady(vid.body.id);
  const c = await newConv();
  const o = await ask(c.id, { content: 'On the Kestrel Valley tour, who led the restoration of the stone bridge?' });
  const cite = o.citations.find((x) => x.filename === 'uat-kestrel-tour.mp4');
  const src = await page();
  await src.goto(`${APP}/chat/${c.id}`, { waitUntil: 'networkidle' });
  await settle(src);
  await src.screenshot({ path: join(SHOTS, 'answer.png') });
  await src.mouse.click(410, 675); // the first chip under the answer
  await src.waitForTimeout(4000);
  const t = await src.evaluate(() => {
    let v = null;
    const walk = (r) => r.querySelectorAll('*').forEach((el) => { if (el.tagName === 'VIDEO') v = el.currentTime; if (el.shadowRoot) walk(el.shadowRoot); });
    walk(document);
    return v;
  });
  rec('UI-CITE', 'a source chip opens the video at the cited time', cite && t != null && Math.abs(t - cite.startMs / 1000) <= 1.5, `video at ${t}s, cited ${cite?.startMs / 1000}s (if the chip moved, see out/shots/answer.png)`, { soft: true });
  await src.screenshot({ path: join(SHOTS, 'source-viewer.png') });

  // ---- A chat that no longer exists
  const gone = await page();
  await gone.goto(`${APP}/chat/00000000-0000-4000-8000-000000000000`, { waitUntil: 'networkidle' });
  await settle(gone);
  await gone.screenshot({ path: join(SHOTS, 'gone-chat.png') });
  await gone.mouse.click(660, 582); // New session
  await gone.waitForTimeout(2000);
  rec('UI-GONE', '"New session" on a missing chat goes to a fresh chat', new URL(gone.url()).pathname === '/chat', gone.url());

  // ---- Phone layout (screenshots; the widget tests check for overflow)
  const phone = await page({ width: 390, height: 844 });
  await phone.goto(`${APP}/chat/${c.id}`, { waitUntil: 'networkidle' });
  await settle(phone);
  await phone.screenshot({ path: join(SHOTS, 'phone-chat.png') });
  await phone.goto(`${APP}/library`, { waitUntil: 'networkidle' });
  await settle(phone);
  await phone.screenshot({ path: join(SHOTS, 'phone-library.png') });
  rec('UI-ERRORS', 'no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
}
save();
