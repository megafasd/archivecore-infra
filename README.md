# Multimodal RAG chatbot

A chatbot that answers from your own text, audio and video files when they are relevant, and from general knowledge when they are not. Everything runs locally: Flutter web, two NestJS services, PostgreSQL + pgvector, Ollama and Whisper.

This repo (`infra`) holds the Docker Compose file and is the entry point. The three apps are its siblings:

```
ai-test/
  infra/            docker-compose.yml, this README
  frontend/         Flutter web (nginx)
  business-layer/   NestJS, HTTP + SSE: orchestration and all model calls
  service-layer/    NestJS, gRPC: the only database client
```

## Architecture

```
Browser ── Flutter web (:8080)
              │ HTTP + server-sent events
              ▼
        Business Layer (:3000) ──HTTP──▶ Ollama on the host (:11434)   chat, vision, embeddings
              │                 ──HTTP──▶ Whisper / speaches (:8000)   speech-to-text
              │ gRPC
              ▼
        Service Layer (:50051)
              │ SQL
              ▼
        PostgreSQL 17 + pgvector (:5432)
```

- The **Service Layer** owns the schema and the search SQL and makes no AI calls. Contract: [`service-layer/proto/rag.proto`](../service-layer/proto/rag.proto).
- The **Business Layer** never imports a database driver; all data goes through gRPC. Uploaded files and keyframes live on its own volume.
- The **frontend** only talks to the Business Layer.

| Role | Model | Why |
|---|---|---|
| Embeddings | `qwen3-embedding:0.6b`, 1024 dimensions | Small (639 MB), multilingual, instruction-aware |
| Chat and vision | `qwen3.5:4b` | Reads images, so one model answers questions and captions video frames |
| Speech | faster-whisper `large-v3-turbo` | Segment timestamps, which Ollama's audio models do not give |

All model names are environment variables. The stack is sized for an 8 GB GPU; peak VRAM measured during video ingestion was 6.2 GB.

## Run it

Prerequisites: Docker Desktop with NVIDIA GPU support, and [Ollama](https://ollama.com) 0.40 or newer on the host.

```
ollama pull qwen3-embedding:0.6b
ollama pull qwen3.5:4b

cp .env.example .env
docker compose up -d --build
```

Open http://localhost:8080. The first audio or video upload downloads the Whisper model (about 1.6 GB) into a volume.

- `GET http://localhost:3000/health` reports Postgres (through gRPC), Ollama and Whisper.
- No GPU for Whisper: set `WHISPER_IMAGE_TAG=latest-cpu` in `.env`.
- Serving to other machines: set `PUBLIC_API_BASE` to the Business Layer URL the browser should use, and `CORS_ORIGIN` to the frontend's origin.

## What the demo shows

**Knowledge base.** Drop in `.txt`, `.md`, `.pdf`, audio or video. Each file shows its pipeline stage live (queued, extracting, transcribing, captioning, embedding, ready). Opening a file shows its **chunk inspector**: every chunk's text, approximate token count, time range, keyframe, and the first values of its embedding vector.

**Chat.** Answers stream token by token. Citation markers like `[1]` and the chips under an answer open the source; audio and video open at the cited timestamp. The **retrieved context** panel shows, for the selected answer, the search query that was actually used, every candidate chunk with its cosine similarity, its vector and full-text rank and fused score, whether it made it into the prompt (and why not), and the real prompt and completion token counts from Ollama next to our own estimate.

Files attached inside a chat are searchable only in that chat.

## Tokens

A model never sees characters; it sees **tokens**, sub-word pieces from a fixed vocabulary. Token counts decide what fits in a context window and what a call costs.

- **Chunk sizing** uses an approximate BPE tokenizer ([`tokens.ts`](../business-layer/src/tokens/tokens.ts)), because Ollama has no tokenize endpoint. Chunks target about 400 tokens with 60 tokens of overlap.
- **Prompt budgeting** ([`prompt-builder.ts`](../business-layer/src/chat/prompt-builder.ts)): the prompt must fit in `num_ctx` (8192) minus room for the answer (1024). The system prompt and question always go in, a share is held for recent history, then retrieved chunks are added best-first until the budget runs out; each video keyframe is charged a flat estimate. `num_ctx` is set explicitly because Ollama's default context silently truncates long prompts.
- **Real counts**: after each answer, Ollama reports `prompt_eval_count` and `eval_count`. They are stored with the message and shown in the UI beside the estimate, so the gap between estimate and reality is visible.

## Vectorization

An embedding model maps text to a point in a 1024-dimensional space where similar meanings land close together, so "how much holiday do I get?" lands near "27 days of paid annual leave" even with no word in common.

1. **Extract** text: PDF and Markdown parsing; Whisper transcripts for audio; for video, transcripts plus a vision model's description of each keyframe, including any on-screen text.
2. **Chunk** it ([`chunker.ts`](../business-layer/src/ingestion/chunker.ts)): split recursively on paragraphs, lines, sentences, then words, and pack the pieces into overlapping windows. Media transcripts keep their timestamps ([`segment-chunker.ts`](../business-layer/src/ingestion/segment-chunker.ts)), and windows are capped at 30 seconds so a citation points at a short span.
3. **Embed** every chunk with `qwen3-embedding` ([`ollama.service.ts`](../business-layer/src/ai/ollama.service.ts)). Queries get a task instruction prefix and documents do not; this asymmetry is how the model was trained and it improves retrieval.
4. **Store** the vectors in `chunks.embedding vector(1024)` with an **HNSW** index for fast approximate nearest-neighbour search, alongside a `tsvector` column with a GIN index for keyword search ([migration](../service-layer/src/database/migrations/1764316800000-init.ts)). At startup the Business Layer embeds a test string and refuses to run if the model's dimension does not match the column.

### All three modalities share one vector space

Audio and video are turned into text before embedding, so a single index and a single search path serve every file type. For video ([`ingestion.service.ts`](../business-layer/src/ingestion/ingestion.service.ts), [`video-scenes.ts`](../business-layer/src/ingestion/video-scenes.ts)):

1. Keyframes are taken at **scene changes**, not at a fixed rate, with at least one every 30 seconds and at most 40 per video. Static slides give one frame instead of dozens of duplicates. The cut threshold adapts to the video: a frame counts as a cut when it changes far more than the video's typical frame-to-frame change, which catches slide changes that a fixed film threshold misses.
2. Whisper transcribes the audio track with timestamps.
3. The vision model describes each keyframe and transcribes visible text, given the nearby narration as context.
4. Each scene becomes a chunk: `Speech: … / On screen: …`, stored with its start and end time and keyframe path.
5. At answer time the **real keyframes** of the best video hits are sent to the vision model with the text.

So a question about something only said, or only shown on a slide, can both be answered and cited to the right moment.

## Retrieval-augmented generation

For each message ([`chat.service.ts`](../business-layer/src/chat/chat.service.ts)):

1. **Condense.** A follow-up like "and who runs it?" is rewritten into a standalone query using the conversation.
2. **Embed** the query.
3. **Hybrid search** in the Service Layer ([`chunks.repository.ts`](../service-layer/src/chunks/chunks.repository.ts)): nearest chunks by cosine distance through the HNSW index, plus a full-text search, fused with **Reciprocal Rank Fusion** ([`rrf.ts`](../service-layer/src/chunks/rrf.ts)), `score = Σ 1/(60 + rank)`. Vector search finds paraphrases; full-text search finds exact names, codes and numbers that embeddings blur. Scope: the shared library plus only this conversation's attachments.
4. **Relevance gate.** Chunks below a cosine similarity of 0.45 are dropped. If nothing is left, the model answers from general knowledge and is told not to cite anything. This is how "use the uploads only when necessary" is enforced.
5. **Assemble** the prompt within the token budget, with numbered excerpts.
6. **Stream** the answer over server-sent events, then store it with its citations and real token counts. Citation numbers that point at no excerpt are removed before saving.

## Verification

```
# Unit tests: chunking, timestamp windows, scene planning, prompt budgeting, RRF
(cd ../business-layer && npm test)
(cd ../service-layer && npm test)

# End to end, against the running stack
(cd ../service-layer && npm run smoke)                       # every gRPC call, scope isolation
(cd ../business-layer && node scripts/e2e.mjs <library-file> <attachment-file>)
(cd ../business-layer && node scripts/ask.mjs "question" ...)
```

`e2e.mjs` checks that a library file is used and cited, that an unrelated question uses no context and cites nothing, that a chat attachment is found in its chat and never from another one, and that messages persist with real token counts.

The gRPC API can also be called directly:

```
docker run --rm -v "$PWD/../service-layer/proto:/proto" fullstorydev/grpcurl \
  -plaintext -import-path /proto -proto rag.proto host.docker.internal:50051 rag.v1.HealthService/Check
```

Useful checks:

```
docker exec -it ai-test-postgres-1 psql -U rag -d rag -c '\d chunks'
nvidia-smi                       # VRAM during video ingestion
```

## Configuration

See [`.env.example`](.env.example). The main knobs:

| Variable | Default | Effect |
|---|---|---|
| `CHAT_MODEL`, `EMBED_MODEL`, `EMBED_DIM` | `qwen3.5:4b`, `qwen3-embedding:0.6b`, `1024` | Changing the embedding dimension needs a new migration |
| `OLLAMA_NUM_CTX` | `8192` | Context window used for every chat call |
| `CHUNK_TOKENS`, `CHUNK_OVERLAP` | `400`, `60` | Chunk size and overlap |
| `MEDIA_WINDOW_SECONDS` | `30` | Longest span of audio or video per chunk |
| `RAG_TOP_K`, `RAG_MIN_SIMILARITY` | `6`, `0.45` | How many chunks are retrieved, and the relevance gate |
| `VIDEO_SCENE_THRESHOLD`, `VIDEO_MAX_KEYFRAMES` | `0.3`, `40` | Scene detection |
| `MAX_PROMPT_IMAGES` | `3` | Keyframes sent with one answer |
| `WHISPER_TTL` | `0` | Seconds Whisper stays in VRAM after use |

## Limits

- Single user, no authentication.
- Token counts for chunking are approximate (a different tokenizer from the model's); the per-answer counts are exact.
- A 4B model sometimes answers without writing citation markers; the UI then lists the chunks it was given as its sources.
- Scanned PDFs (images without a text layer) are not OCR'd.
