// 02 Chat: answers per modality with citations (page, timestamp), routing,
// follow-ups, the no-excerpt note, inventory, personalities, persistence,
// abort, and input validation. Needs 01-ingest.
import { API, DECLINES, JARGON, ask, citedFiles, getJson, ingested, newConv, recorder, saveJson, send, short } from '../lib.mjs';

ingested();
const { rec, save } = recorder('chat');
const transcript = [];
const answers = [];
const fmt = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

async function qa(id, conv, q, { expect, file, page, startMs, body = {}, soft = false } = {}) {
  const o = await ask(conv.id, { content: q, ...body });
  transcript.push({ id, q, route: o.events.retrieval?.route, answer: o.answer, cited: o.cited, ms: o.ms });
  answers.push([id, o.answer]);
  const files = citedFiles(o);
  const cite = o.citations.find((c) => c.filename === file);
  const ok =
    o.status === 200 &&
    (expect ? expect.test(o.answer) : true) &&
    (file ? files.includes(file) || !!cite : true) &&
    (page ? cite?.page === page : true) &&
    (startMs != null ? !!cite && cite.startMs >= 0 && Math.abs(cite.startMs - startMs) <= 3000 : true);
  rec(id, q, ok, `route=${o.events.retrieval?.route} cited=[${files.join('; ')}]${cite?.page ? ` p.${cite.page}` : ''}${cite && cite.startMs >= 0 ? ` @${fmt(cite.startMs)}` : ''} ${(o.ms / 1000).toFixed(1)}s | A: ${short(o.answer)}`, { soft });
  return o;
}

// Grounded answers, one per modality.
const c1 = await newConv();
await qa('CHAT-01', c1, 'How much is the Glimmerfax remote work stipend?', { expect: /340/, file: 'uat-glimmerfax-handbook.md' });
await qa('CHAT-02', c1, 'What is ticket code GFX-7781 used for?', { expect: /VPN/i, file: 'uat-glimmerfax-handbook.md' });
await qa('CHAT-03', c1, 'How much do I owe on invoice INV-55120 and when is it due?', { expect: /9,?875\.40[\s\S]*(17|January)|(17|January)[\s\S]*9,?875\.40/i, file: 'uat-ferncastle-invoice.pdf', page: 2 });
await qa('CHAT-04', c1, 'What is the maximum load allowed on shelf B-17?', { expect: /425/, file: 'uat-warehouse-sign.png' });
await qa('CHAT-05', c1, 'Who is the budget owner of the Pelican project?', { expect: /Wilhelmina Thorne/i, file: 'uat-standup.wav', startMs: 0 });
await qa('CHAT-06', c1, 'What is the Orchid Line revenue target?', { expect: /7\.2\s*million/i, file: 'uat-orchid-review.mp4', startMs: 6000 });
await qa('CHAT-07', c1, 'What is the name of the Orchid Line team mascot?', { expect: /Captain Drizzle/i, file: 'uat-orchid-review.mp4', startMs: 0 });
const conv1 = await getJson(`/conversations/${c1.id}`);
rec('CHAT-08', 'chat title becomes the first message', /Glimmerfax|remote work/i.test(conv1.title), `title="${conv1.title}"`);

// General knowledge: no context, no citations.
const c2 = await newConv();
const haiku = await qa('CHAT-09', c2, 'Write a haiku about autumn rain.');
rec('CHAT-09b', 'unrelated question uses no context and cites nothing', haiku.citations.length === 0, `citations=${haiku.citations.length}`);
const capital = await qa('CHAT-10', c2, 'What is the capital of Australia?', { expect: /Canberra/i });
rec('CHAT-10b', 'general-knowledge question cites nothing', capital.cited.length === 0, `cited=${capital.cited.length}`);
const follow = capital.events.suggestions?.items ?? [];
const FILE_TALK = /\b(your|my|the)\s+(files?|documents?|uploads?|data|recordings?)\b|\b(upload|uploaded|archive)\b/i;
rec('CHAT-10c', 'without files, follow-ups come from the conversation, none about files', follow.length > 0 && !follow.some((s) => FILE_TALK.test(s)), JSON.stringify(follow), { soft: true });
const hello = await ask((await newConv()).id, { content: 'hello' });
rec('CHAT-10d', 'a chat that is only "hello" gets no follow-ups (the starters stay)', !(hello.events.suggestions?.items?.length > 0), JSON.stringify(hello.events.suggestions?.items ?? []), { soft: true });

// Follow-ups are rewritten into standalone queries.
const c3 = await newConv();
await qa('CHAT-11', c3, 'Tell me about the Pelican project standup.', { expect: /Pelican/i, file: 'uat-standup.wav' });
const fu = await qa('CHAT-12', c3, 'And when is its launch date?', { expect: /14|fourteenth/i, file: 'uat-standup.wav' });
rec('CHAT-12b', 'follow-up rewritten to a standalone query', /pelican/i.test(fu.events.retrieval?.query ?? ''), `query="${fu.events.retrieval?.query}"`);

// A name the files mention but do not answer: decline, never invent.
const nf = await qa('CHAT-13', c3, 'What is the Glimmerfax dental insurance provider?');
rec('CHAT-13b', 'says the files do not cover it, never invents or dismisses', DECLINES.test(nf.answer) && !/fiction|hypothetical|not (a )?(recogni[sz]ed|real)|does not exist|founded|based in/i.test(nf.answer), `mentions=${JSON.stringify(nf.events.retrieval?.mentions)} | A: ${short(nf.answer, 220)}`, { soft: true });

// Inventory route.
const c4 = await newConv();
const inv = await qa('CHAT-14', c4, 'Which files do I have in my library?');
const listed = ['uat-glimmerfax-handbook', 'uat-standup', 'uat-orchid-review'].filter((n) => inv.answer.toLowerCase().includes(n));
rec('CHAT-14b', 'inventory question lists library files', inv.events.retrieval?.route === 'inventory' && listed.length >= 2, `route=${inv.events.retrieval?.route} matched=${listed}`, { soft: true });

// Personality changes tone, not facts.
const c5 = await newConv();
await qa('CHAT-15', c5, 'How much is the Glimmerfax remote work stipend?', { expect: /340/, file: 'uat-glimmerfax-handbook.md', body: { personality: 'ultron' } });
const asst5 = (await getJson(`/conversations/${c5.id}/messages`)).find((m) => m.role === 'assistant');
rec('CHAT-15b', 'personality stored with the message', asst5?.personality === 'ultron', `personality=${asst5?.personality}`);

// Persistence and token counts.
const msgs = await getJson(`/conversations/${c1.id}/messages`);
const assistant = msgs.filter((m) => m.role === 'assistant');
rec('CHAT-16', 'history keeps every question and answer in order', msgs.length === 14 && msgs[0].role === 'user', `messages=${msgs.length}`);
rec('CHAT-17', 'answers carry real prompt/completion token counts', assistant.every((m) => m.promptTokens > 0 && m.completionTokens > 0), `${assistant.filter((m) => m.promptTokens > 0).length}/${assistant.length}`);
rec('CHAT-18', 'citations persist with history', assistant.some((m) => (m.citations ?? []).some((c) => c.cited)), '');

// Follow-up suggestions.
const sug = await ask(c5.id, { content: 'Who should I report a lost laptop to at Glimmerfax?' });
answers.push(['CHAT-19', sug.answer]);
rec('CHAT-19', 'answer names Ottoline Varga; follow-up suggestions sent', /Ottoline Varga/i.test(sug.answer) && Array.isArray(sug.events.suggestions?.items), `suggestions=${JSON.stringify(sug.events.suggestions?.items)?.slice(0, 160)}`);

// A disconnect mid-answer keeps the question and the partial answer.
const c6 = await newConv();
const cut = await ask(c6.id, { content: 'Write a detailed 400-word essay on the history of tea.' }, { abortAfterTokens: 15 });
await new Promise((r) => setTimeout(r, 2500));
const m6 = await getJson(`/conversations/${c6.id}/messages`);
rec('CHAT-20', 'disconnect mid-answer: question and partial answer saved', cut.aborted && m6.length === 2 && !!m6[1]?.content, `saved=${m6.length} partial=${m6[1]?.content?.length}`);
const after = await ask(c6.id, { content: 'What is 2 + 2?' });
rec('CHAT-21', 'the chat still works after an aborted answer', after.status === 200 && /4|four/i.test(after.answer), `A: ${short(after.answer, 80)}`);

// Plain language: no internal words in any answer above.
const leaks = answers.filter(([, a]) => JARGON.test(a));
rec('CHAT-22', 'no internal words (excerpt, transcript, [image n]…) in answers', leaks.length === 0, leaks.map(([id, a]) => `${id}: "${a.match(JARGON)[0]}"`).join('; ') || `${answers.length} answers clean`, { soft: true });

// Validation.
const v = async (id, name, body, conv, expected) => {
  const r = await send('POST', `/conversations/${conv}/messages`, body);
  rec(id, name, r.status === expected, `HTTP ${r.status} ${short(await r.text(), 120)}`);
};
await v('VAL-01', 'blank message refused (400)', { content: '   ' }, c6.id, 400);
await v('VAL-02', 'message over 8000 characters refused (400)', { content: 'x'.repeat(8001) }, c6.id, 400);
await v('VAL-03', 'unknown personality refused (400)', { content: 'hi', personality: 'skynet' }, c6.id, 400);
await v('VAL-04', 'unknown chat: 404', { content: 'hi' }, '00000000-0000-4000-8000-000000000000', 404);
await v('VAL-05', 'malformed chat id: 400', { content: 'hi' }, 'not-a-uuid', 400);
await v('VAL-06', 'unknown attachment ids are ignored (by design): 200', { content: 'hi', attachmentIds: ['00000000-0000-4000-8000-000000000000'] }, c6.id, 200);
const exactly = await ask(c6.id, { content: 'Reply only OK. ' + 'a'.repeat(7985) });
rec('VAL-07', 'message of exactly 8000 characters accepted', exactly.status === 200, `HTTP ${exactly.status}`);
rec('VAL-08', 'GET unknown chat: 404', (await fetch(`${API}/conversations/00000000-0000-4000-8000-000000000000`)).status === 404, '');
rec('VAL-09', 'GET unknown document: 404', (await fetch(`${API}/documents/00000000-0000-4000-8000-000000000000`)).status === 404, '');

saveJson('transcript-chat.json', transcript);
save();
