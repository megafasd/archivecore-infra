// Deletes what the suites created, and nothing else: only the chats and
// documents recorded in out/created.json. Deleting a chat also deletes its
// attachments. Run after the suites (also safe to run twice).
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { API, OUT, created } from './lib.mjs';

const { conversations, documents } = created();
let deleted = 0;
for (const id of conversations) {
  const r = await fetch(`${API}/conversations/${id}`, { method: 'DELETE' });
  if (r.status === 204) deleted++;
}
await new Promise((r) => setTimeout(r, 2000)); // attachments go with their chat (an event)
for (const id of documents) {
  const r = await fetch(`${API}/documents/${id}`, { method: 'DELETE' });
  if (r.status === 204) deleted++;
}
console.log(`Deleted ${deleted} (recorded: ${conversations.length} chats, ${documents.length} documents; the rest were already gone).`);
const f = join(OUT, 'created.json');
if (existsSync(f)) rmSync(f);
