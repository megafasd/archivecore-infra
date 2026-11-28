# Multimodal RAG chatbot

A chatbot that answers from your own text, audio and video files when they are relevant, and from general knowledge when they are not. Everything runs locally as microservices: Flutter web, five NestJS services, PostgreSQL + pgvector (through Prisma), Redis, Ollama and Whisper.

This repo (`infra`) holds the Docker Compose file and is the entry point. The apps are its siblings:

```
ai-test/
  infra/            docker-compose.yml, Postgres init, this README
  frontend/         Flutter web (nginx)
  business-layer/   Nest monorepo: api-gateway, ingestion-worker, chat-service
  service-layer/    Nest monorepo: knowledge-service, conversation-service (Prisma)
  common-proto/     the gRPC contracts and their generated TypeScript; a git submodule of both layers
```

## Architecture

```
Browser ── Flutter web (:8080)
              │ HTTP + server-sent events
              ▼
        api-gateway (:3000) ─────── gRPC stream ──────▶ chat-service (:50053) ──▶ Ollama (host)
              │         │                                   │        │
              │         └── BullMQ job ─▶ ingestion-worker ─┼────────┼──▶ Ollama, Whisper, ffmpeg
              │ gRPC                         │ gRPC         │ gRPC   │ gRPC
              ▼                              ▼              ▼        ▼
     ┌─ knowledge-service (:50051) ◀─────────┘◀─────────────┘   conversation-service (:50052)
     │   Prisma ─▶ rag_knowledge (pgvector)                      Prisma ─▶ rag_conversation
     │
     └──────────────── Redis: event bus (pub/sub) + ingest queue (BullMQ) ────────────────┘
```

| Service | Layer | Owns | Port |
|---|---|---|---|
| **api-gateway** | business | The only public API: routes, uploads, media and keyframes, SSE, aggregated health | 3000 |
| **ingestion-worker** | business | Turns files into chunks: ffmpeg, Whisper, vision captions, embeddings. Consumes the `ingest` queue, one job at a time (one GPU) | none |
| **chat-service** | business | The RAG loop; streams answers over gRPC | 50053 |
| **knowledge-service** | service | Documents, chunks, vectors, hybrid search; database `rag_knowledge` | 50051 |
| **conversation-service** | service | Conversations and messages; database `rag_conversation` | 50052 |

Rules the layout enforces:
- **Database per service.** Each data service owns its database and its Prisma schema; no other service reads it. The only cross-service link, `documents.conversation_id`, is a plain id kept consistent by events.
- **The business layer never touches a database.** All data goes through gRPC: [`knowledge.proto`](../common-proto/proto/knowledge.proto), [`conversation.proto`](../common-proto/proto/conversation.proto). [`chat.proto`](../common-proto/proto/chat.proto) is internal to the business layer. All three live in [`common-proto`](../common-proto), a git submodule of both layers, which also holds the generated TypeScript, so neither layer runs protoc.
- **The frontend only talks to api-gateway.**

### Events and jobs (Redis)

| Name | Kind | From → to | Effect |
|---|---|---|---|
| `ingest` | BullMQ queue | api-gateway → ingestion-worker | Durable job per upload. If the worker dies mid-job, the job is handed out again when it comes back |
| `document.progress` | event | ingestion-worker → api-gateway | Relayed to the browser over SSE (`GET /documents/:id/events`) |
| `conversation.deleted` | event | conversation-service → knowledge-service | The chat's attachments are deleted |
| `document.deleted` | event | knowledge-service → api-gateway, ingestion-worker | Files are removed from the shared volume; a running job is cancelled |

Chat streaming: api-gateway calls `ChatService.Answer`, a gRPC server stream, and relays each message as one SSE event. When the browser disconnects, the gateway cancels the call and chat-service aborts generation, keeping the partial answer.

### Models

| Role | Model | Why |
|---|---|---|
| Embeddings | `qwen3-embedding:0.6b`, 1024 dimensions | Small (639 MB), multilingual, instruction-aware |
| Chat and vision | `qwen3.5:4b` | Reads images, so one model answers questions and captions video frames |
| Speech | faster-whisper `large-v3-turbo` | Segment timestamps, which Ollama's audio models do not give |

All model names are environment variables. The stack is sized for an 8 GB GPU; peak VRAM during video ingestion is about 6.1 GB.

## Run it

Prerequisites: Docker Desktop with NVIDIA GPU support, and [Ollama](https://ollama.com) 0.40 or newer on the host.

```
ollama pull qwen3-embedding:0.6b
ollama pull qwen3.5:4b

# both layers take the gRPC contracts from the common-proto submodule
git -C ../business-layer -c protocol.file.allow=always submodule update --init
git -C ../service-layer -c protocol.file.allow=always submodule update --init

cp .env.example .env
docker compose up -d --build
```

The submodule URL is a local path (`../common-proto`) until the repos have remotes, and git blocks local-file submodules unless `protocol.file.allow=always` is set for the command. A fresh clone works the same way: `git -c protocol.file.allow=always clone --recurse-submodules <path>/business-layer`.

Open http://localhost:8080. On first start, Postgres creates the two databases ([`postgres/init`](postgres/init/01-databases.sql)) and each data service applies its Prisma migrations (`prisma migrate deploy`). The first audio or video upload downloads the Whisper model (about 1.6 GB) into a volume.

- `GET http://localhost:3000/health` reports every service: both data services, chat-service with Ollama, the number of connected ingestion workers and queued jobs, and Whisper.
- Redis is published on host port **6380** (6379 is often taken by other projects).
- No GPU for Whisper: set `WHISPER_IMAGE_TAG=latest-cpu` in `.env`.
- Serving to other machines: set `PUBLIC_API_BASE` to the gateway URL the browser should use, and `CORS_ORIGIN` to the frontend's origin.

## What the demo shows

**Knowledge base.** Drop in `.txt`, `.md`, `.pdf`, audio or video. Each file shows its pipeline stage live (queued, extracting, transcribing, captioning, analyzing, embedding, ready). Opening a file shows its **chunk inspector**: every chunk's text, approximate token count, time range, keyframe, and the first values of its embedding vector.

**Chat.** Answers stream token by token. Citation markers like `[1]` and the chips under an answer open the source; audio and video open at the cited timestamp. The **retrieved context** panel shows, for the selected answer, the search query actually used, every candidate chunk with its cosine similarity, its vector and full-text rank and fused score, whether it went into the prompt (and why not), and the real prompt and completion token counts from Ollama next to our own estimate.

Files attached inside a chat are searchable only in that chat.

## Tokens

A model never sees characters; it sees **tokens**, sub-word pieces from a fixed vocabulary. Token counts decide what fits in a context window and what a call costs.

- **Chunk sizing** uses an approximate BPE tokenizer ([`tokens.ts`](../business-layer/libs/common/src/tokens.ts)), because Ollama has no tokenize endpoint. Chunks target about 400 tokens with 60 tokens of overlap.
- **Prompt budgeting** ([`prompt-builder.ts`](../business-layer/libs/chat/src/prompt-builder.ts)): the prompt must fit in `num_ctx` (8192) minus room for the answer (1024). The system prompt and question always go in, a share is held for recent history, then retrieved chunks are added best-first until the budget runs out; each video keyframe is charged a flat estimate. `num_ctx` is set explicitly because Ollama's default context silently truncates long prompts.
- **Real counts**: after each answer, Ollama reports `prompt_eval_count` and `eval_count`. They are stored with the message and shown in the UI beside the estimate.

## Vectorization

An embedding model maps text to a point in a 1024-dimensional space where similar meanings land close together, so "how much holiday do I get?" lands near "27 days of paid annual leave" even with no word in common.

1. **Extract** text: PDF and Markdown parsing; Whisper transcripts for audio; for video, transcripts plus a vision model's description of each keyframe, including any on-screen text.
2. **Chunk** it ([`chunker.ts`](../business-layer/libs/ingestion/src/chunker.ts)): split recursively on paragraphs, lines, sentences, then words, and pack the pieces into overlapping windows. Media transcripts keep their timestamps ([`segment-chunker.ts`](../business-layer/libs/ingestion/src/segment-chunker.ts)), and windows are capped at 30 seconds so a citation points at a short span.
3. **Embed** every chunk with `qwen3-embedding` ([`ollama.service.ts`](../business-layer/libs/ai/src/ollama.service.ts)). Queries get a task instruction prefix and documents do not; this asymmetry is how the model was trained and it improves retrieval.
4. **Store** the vectors in knowledge-service ([Prisma schema](../service-layer/apps/knowledge-service/prisma/schema.prisma), [migration](../service-layer/apps/knowledge-service/prisma/migrations/20261128100729_init/migration.sql)): `chunks.embedding vector(1024)` with an **HNSW** index for fast approximate nearest-neighbour search, beside a generated `tsvector` with a GIN index for keyword search. Prisma has no vector type, so the schema marks these columns `Unsupported` and the migration SQL creates them; vector queries are parameterised raw SQL through the Prisma client. At startup the embedding model's dimension is checked against the column.

### All three modalities share one vector space

Audio and video are turned into text before embedding, so a single index and a single search path serve every file type. For video ([`ingestion.pipeline.ts`](../business-layer/apps/ingestion-worker/src/ingestion.pipeline.ts), [`video-scenes.ts`](../business-layer/libs/ingestion/src/video-scenes.ts)):

1. Keyframes are taken at **scene changes**, not at a fixed rate, with at least one every 30 seconds and at most 40 per video. The cut threshold adapts to the video: a frame counts as a cut when it changes far more than the video's typical frame-to-frame change, which catches slide changes that a fixed film threshold misses.
2. Whisper transcribes the audio track with timestamps.
3. The vision model describes each keyframe and transcribes visible text, given the nearby narration as context.
4. Each scene becomes a chunk: `Speech: … / Delivery: … / Tone: … / On screen: …`, stored with its start and end time and keyframe path.
5. At answer time the **real keyframes** of the best video hits are sent to the vision model with the text.

So a question about something only said, or only shown on a slide, can both be answered and cited to the right moment.

### How it was said

Audio and video chunks can carry two extra lines, which are embedded and full-text indexed like the rest of the chunk:

```
# audio chunk
<transcript window>
Delivery: speaking fast, louder than usual, long pause (3 s) at 4:12
Tone: negative, frustrated

# video chunk
Speech: <transcript>
Delivery: …
Tone: …
On screen: <caption>
```

- **Delivery** ([`delivery.ts`](../business-layer/libs/ingestion/src/delivery.ts)) is measured from Whisper's word timestamps (speaking rate, pauses) and ffmpeg's per-second loudness, each compared with the recording's own median. Wording is descriptive only: "speaking fast", "quieter than usual", never "nervous".
- **Tone** is the chat model's reading of the transcript text (sentiment and one emotion, via structured output). The audio itself is not analysed for emotion.
- Unremarkable chunks get neither line, so ordinary speech does not pollute the index. Files ingested before this feature keep their old chunks until re-uploaded.

**Guards for generic files.** Delivery assumes a person talking, so three guards keep it quiet when the sound is something else:

| Guard | Rule | Prevents |
|---|---|---|
| Mostly not speech | A chunk gets no Delivery line when talk (words plus gaps under 5 s) is under half of its *audible* time. Silence does not count against it. | "Louder than usual" or "long pause" describing a music bed, noise or B-roll |
| Video cuts | A gap between words that spans a detected scene cut is not a pause | An edit between two takes reported as "long pause" |
| Little speech | Files under 60 words per minute get no Delivery lines at all | Notes on a mostly silent screen recording or a sound clip |

What the guards cannot handle:
- **Several speakers.** A meeting or interview is compared against one blended baseline, so a naturally fast or quiet person gets flagged. Fixing this needs speaker separation, which this stack does not have.
- **Sung lyrics** count as words, so a song passes the speech guards.
- **Invented text that does not repeat.** See below: a single plausible phrase Whisper makes up over noise ("Thanks for watching!") is not caught.

**Hallucination filter.** Over long noise or music, Whisper can invent text: a phrase looped inside a segment, the last real sentence repeated segment after segment, or segments timed after the audio ends (with `WHISPER_PROMPT` set, the loops tend to be the prompt terms). Such text would be indexed and searched like speech, so [`hallucination.ts`](../business-layer/libs/ingestion/src/hallucination.ts) drops it before chunking, together with the segment's own words:

| Rule | Catches |
|---|---|
| The segment's own text compresses more than 2.4× (Whisper's own failure threshold) | Loops inside one segment |
| Same text as the previous segment, at least 3 words | A sentence repeated as segment after segment (the first stays) |
| Starts after the audio's duration | Segments timed past the end |

The server's own scores are not used: `no_speech_prob` was 0 even on pure noise, and its `compression_ratio` covers a whole 30 s window, so real speech sharing a window with a loop would be lost. Whisper's voice-activity filter (`vad_filter`) stopped one hallucination but caused another on a clean recording, so it stays off. Not caught: a single invented phrase that does not repeat, and genuine word-for-word back-to-back repeats of 3+ words or a song chorus (the repeat is dropped). Dropped segments are logged by ingestion-worker; `WHISPER_FILTER_HALLUCINATIONS=false` turns the filter off.
- `WHISPER_PROMPT` lists names and jargon so Whisper spells them right, because a misheard name makes its chunk unfindable.

## Retrieval-augmented generation

For each message, in chat-service ([`chat.service.ts`](../business-layer/apps/chat-service/src/chat.service.ts)):

1. **Condense.** A follow-up like "and who runs it?" is rewritten into a standalone query using the conversation.
2. **Embed** the query.
3. **Hybrid search** in knowledge-service ([`chunks.repository.ts`](../service-layer/apps/knowledge-service/src/chunks.repository.ts)): nearest chunks by cosine distance through the HNSW index, plus a full-text search, fused with **Reciprocal Rank Fusion** ([`rrf.ts`](../service-layer/libs/search/src/rrf.ts)), `score = Σ 1/(60 + rank)`. Vector search finds paraphrases; full-text search finds exact names, codes and numbers that embeddings blur. Scope: the shared library plus only this conversation's attachments.
4. **Relevance gate.** Chunks below a cosine similarity of 0.45 are dropped. If nothing is left, the model answers from general knowledge and is told not to cite anything. This is how "use the uploads only when necessary" is enforced.
   **Except for files the user points at** ([`focus.ts`](../business-layer/libs/chat/src/focus.ts)): files sent with the message, or a recently sent file the follow-up refers to ("summarize this file", "who sings it?"). Their best 3 chunks, from a search limited to those files, skip the cutoff and come first, and the prompt names the file the question is about. Which file a follow-up refers to is decided by the condense step, which returns `{query, file}` as structured output over the chat's recently sent file names. Similarity alone cannot make this call: "summarize this file" scored 0.29 against the file, an unrelated "write a haiku" 0.36.
5. **Assemble** the prompt within the token budget, with numbered excerpts.
6. **Stream** the answer to api-gateway over gRPC (and on to the browser over SSE), then store it in conversation-service with its citations and real token counts. Citation numbers that point at no excerpt are removed before saving.

### When the transcript is wrong

Automatic transcripts get things wrong, especially songs. These keep a misheard line from overruling the user:

- **The system prompt** says transcripts can be misheard, that the user's corrections and statements about a file win over an excerpt, and that details must never carry over from one file to another.
- **Low-confidence lines.** A media chunk whose average Whisper confidence (`exp(avg_logprob)`) is below `WHISPER_LOW_CONFIDENCE` (0.7) gets `Transcript: low confidence, may contain mishearings` ([`confidence.ts`](../business-layer/libs/ingestion/src/confidence.ts)). It is a weak hint: this server scores whole 30 s windows, and Whisper can be confidently wrong. In the test song, the misheard "top of my lip" sat in a window scoring 0.78, while a garbled verse (0.67) was flagged. Clean speech scored 0.75 and up.
- **A note per file**, set in the chunk inspector ("Artist: Ivo Brandt"). It is shown to the model under the file's first excerpt as `Note from the user about this file: …`, and the prompt treats it as authoritative. It is not itself searchable.
- **Correcting in the chat** ([`correction.ts`](../business-layer/libs/chat/src/correction.ts)). The condense step also returns `wrong`/`right` when the message corrects a file ("the actual line is 'top of my lip'") and `fact` when it states one ("it's by Ivo Brandt"). The answer to that message is told the correction directly. chat-service then looks for the misheard words in the chunks the previous answer cited and in up to 3 related files: it compares stretches of the text to the corrected wording by characters, and keeps the best fit across chunks (a repeated chorus line counts every time). The proposed edits arrive as a `correction` event and appear as a card under the answer, with the old words struck through. **Nothing changes until the user clicks Save** (`POST /chunks/:id/replace`; 409 if the text changed meanwhile); a fact is offered as "Save as note". Two guards drop what the model invents: the corrected wording must appear in the user's message, and so must a fact's value.
  Measured on the test song (6 corrections in different phrasings, 6 ordinary follow-ups, full pipeline, two runs): 6/6 and 4/6 corrections detected, no false alarms, and every proposed edit was the right line. Putting the correction fields first in the structured-output schema took detection from 2/6 to 6/6 in isolation; adding example phrasings to the prompt made it worse. Misses are subtle phrasings ("the lyric says …"), so there is a fallback:
- **Correcting a chunk by hand**: "Correct this text" and "Edit note" in the source viewer (opened from a citation), or the edit button in the chunk inspector. The new text is re-embedded and stored (`PATCH /chunks/:id`); full-text search follows automatically, and the model sees the excerpt marked "(transcript corrected by the user)".

Limits: unsaved correction cards are not stored, so a reload drops them (repeat the correction or use the fallback); only wording is fixed, not timestamps; a correction belongs to one stored copy of a file, and re-uploading the file loses it.

Files sent with a message are recorded on that message and shown on it, so the composer only lists files not yet sent.

## Verification

```
# Unit tests: chunking, timestamp windows, scene planning, prompt budgeting, RRF
(cd ../business-layer && npm test)
(cd ../service-layer && npm test)

# End to end, against the running stack
(cd ../service-layer && npm run smoke)          # both data services, scope isolation, conversation.deleted
(cd ../business-layer && node scripts/e2e.mjs <library-file> <attachment-file>)
(cd ../business-layer && node scripts/ask.mjs "question" ...)
```

`e2e.mjs` checks that a library file is used and cited, that an unrelated question uses no context and cites nothing, that a chat attachment is found in its chat and never from another one, that deleting the chat removes the attachment (through the event), and that messages persist with real token counts.

Resilience: `docker compose restart ingestion-worker` during a video ingest; the job is handed out again and the document still reaches `ready`.

Calling a data service directly:

```
docker run --rm -v "$PWD/../common-proto/proto:/proto" fullstorydev/grpcurl \
  -plaintext -import-path /proto -proto knowledge.proto host.docker.internal:50051 rag.knowledge.v1.HealthService/Check
```

Databases:

```
docker exec -it ai-test-postgres-1 psql -U rag -d rag_knowledge -c '\d chunks'
docker exec -it ai-test-postgres-1 psql -U rag -d rag_conversation -c '\dt'
```

## Configuration

See [`.env.example`](.env.example). The main knobs:

| Variable | Default | Effect |
|---|---|---|
| `CHAT_MODEL`, `EMBED_MODEL`, `EMBED_DIM` | `qwen3.5:4b`, `qwen3-embedding:0.6b`, `1024` | Changing the embedding dimension needs a new knowledge-service migration |
| `OLLAMA_NUM_CTX` | `8192` | Context window used for every chat call |
| `CHUNK_TOKENS`, `CHUNK_OVERLAP` | `400`, `60` | Chunk size and overlap |
| `MEDIA_WINDOW_SECONDS` | `30` | Longest span of audio or video per chunk |
| `RAG_TOP_K`, `RAG_MIN_SIMILARITY` | `6`, `0.45` | How many chunks are retrieved, and the relevance gate |
| `VIDEO_SCENE_THRESHOLD`, `VIDEO_MAX_KEYFRAMES` | `0.3`, `40` | Scene detection |
| `MAX_PROMPT_IMAGES` | `3` | Keyframes sent with one answer |
| `WHISPER_PROMPT` | empty | Names and jargon Whisper should spell right, sent as `prompt` and `hotwords` |
| `WHISPER_FILTER_HALLUCINATIONS` | `true` | Drop text Whisper invented over noise or music before it is indexed |
| `WHISPER_LOW_CONFIDENCE` | `0.7` | Media chunks below this transcript confidence get a "Transcript: low confidence" line; `0` turns it off |
| `DELIVERY_ENABLED`, `SENTIMENT_ENABLED` | `true`, `true` | Add `Delivery:` and `Tone:` lines to audio and video chunks |
| `WHISPER_TTL` | `0` | Seconds Whisper stays in VRAM after use |
| `REDIS_HOST_PORT` | `6380` | Host port for Redis (containers always use `redis:6379`) |

## Limits

- Single user, no authentication.
- Uploads and keyframes live on a volume shared by api-gateway, ingestion-worker and chat-service; object storage would remove that coupling.
- Token counts for chunking are approximate (a different tokenizer from the model's); the per-answer counts are exact.
- A 4B model sometimes answers without writing citation markers; the UI then lists the chunks it was given as its sources. With no context it may also make up an answer.
- `prisma migrate dev` reports drift for the HNSW index and the generated `tsvector` column, which Prisma's schema cannot express; `migrate deploy` (used by the containers) is unaffected.
- Scanned PDFs (images without a text layer) are not OCR'd.
- Library files and files the user does not point at still go through the similarity cutoff alone, so a loosely worded question can miss them. Deciding which sent file a follow-up means relies on the 4B model; it was right on 12 of 12 test follow-ups (6 about a file, 6 unrelated).
- A file still being processed when the message is sent has no chunks yet, so it cannot be used for that message.
- The hallucination filter treats a sung chorus repeated inside one segment as a loop and drops it.
