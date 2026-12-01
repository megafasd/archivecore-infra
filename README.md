# Archive Core

Part of **Archive Core**, a six-repo project cloned side by side in one folder; see [Get the code](https://github.com/megafasd/archivecore-infra#2-get-the-code).

| Repo | What it holds |
|---|---|
| [archivecore-infra](https://github.com/megafasd/archivecore-infra) | Docker Compose setup, this README, the [user guide](docs/USER-GUIDE.md) and the UAT suites |
| [archivecore-web](https://github.com/megafasd/archivecore-web) | Flutter web app: chat, Archive, source viewer |
| [archivecore-bl-api](https://github.com/megafasd/archivecore-bl-api) | Business layer (NestJS): REST + SSE, the chat loop, media ingestion |
| [archivecore-sl-service](https://github.com/megafasd/archivecore-sl-service) | Service layer (NestJS): documents, chunks, search and conversations over gRPC |
| [archivecore-db-schema](https://github.com/megafasd/archivecore-db-schema) | Database schema: Liquibase migrations, DBML diagrams |
| [archivecore-common-proto](https://github.com/megafasd/archivecore-common-proto) | Shared gRPC contracts and generated TypeScript |

Archive Core is a chatbot that answers from your own text, PDF, audio, video and image files when they are relevant, and from general knowledge when they are not. Everything runs locally:
- Flutter web
- two NestJS services: a business layer and a service layer
- PostgreSQL + pgvector (through Prisma)
- Redis
- Ollama and Whisper, plus an optional reranker (Hugging Face TEI)

The two Nest services follow the file structure and naming of the reference repos (`reference-bl-api`, `reference-sl-service`).

This repo (`infra`) holds the Docker Compose file and is the entry point. The apps are its siblings:

```
ai-test/
  archivecore-infra/          docker-compose.yml, this README
  archivecore-web/            Flutter web (nginx)
  archivecore-bl-api/         business layer: REST + SSE, the chat loop, media ingestion (one Nest app)
  archivecore-sl-service/     service layer: documents, chunks, search, conversations over gRPC (one Nest app, Prisma client)
  archivecore-db-schema/      the database schema: Liquibase migrations, DBML diagrams (like the reference project's reference-db-schema)
  archivecore-common-proto/   the gRPC contracts and their generated TypeScript; a git submodule of both layers
```

## Architecture

```
Browser ── Flutter web (:8080)
              │ HTTP + server-sent events, /rag/v1/...
              ▼
        business-layer (:3000) ──────────────────────────────▶ Ollama (host), Whisper, ffmpeg, reranker (TEI)
          modules: document, chunk, conversation, chat, ingestion, health, ai
              │ gRPC (knowledge_service_api, conversation_service_api, healthcheck)
              ▼
        service-layer (:50051)
          modules: knowledge-domain/{document,chunk}, conversation-domain/{conversation,message}, health
              │ Prisma
              ▼
        Postgres "rag": schema knowledge (pgvector) + schema conversation
              ▲
        db-schema (one-off): Liquibase update from rag-db-schema, before service-layer starts

        Redis: event bus (pub/sub) + ingest queue (BullMQ), used by both layers
```

| Service | Layer | Owns | Port |
|---|---|---|---|
| **business-layer** | business | The only public API: routes, uploads, media and keyframes, SSE, aggregated health. The RAG chat loop. Ingestion (ffmpeg, Whisper, vision captions and OCR, embeddings), one queued job at a time (one GPU) | 3000 |
| **service-layer** | service | Documents, chunks, vectors, hybrid search, per-chat chunk overrides (schema `knowledge`); conversations and messages (schema `conversation`) | 50051 |
| **reranker** (optional) | AI runtime | Cross-encoder relevance scores for the chat loop (see [Reranker](#reranker)) | 8001 |

Rules the layout enforces:
- **The database schema has its own repo.** [`archivecore-db-schema`](https://github.com/megafasd/archivecore-db-schema) defines and migrates every schema, table and index with Liquibase. The service layer never migrates; it introspects the database (`prisma db pull`) and generates its Prisma client.
- **Schema per domain.** The knowledge and conversation domains each own a Postgres schema in one database. The only link between them, `knowledge.document.conversation_id`, is a plain id kept consistent by events.
- **The business layer never touches a database.** All data goes through gRPC to the service layer. The contracts live in [`archivecore-common-proto`](https://github.com/megafasd/archivecore-common-proto) (`proto/<domain_x>/<entity>/<entity>_{entities,service}.proto`), a git submodule of both layers that also holds the generated TypeScript, so neither layer runs protoc. The business layer serves no gRPC.
- **The frontend only talks to the business layer.**

### Events and jobs (Redis)

| Name | Kind | From → to | Effect |
|---|---|---|---|
| `ingest` | BullMQ queue | BL document module → BL ingestion module | Durable job per upload. If the process dies mid-job, the job is handed out again when it comes back |
| `document.progress` | event | BL ingestion module → BL document module | Relayed to the browser over SSE (`GET /rag/v1/documents/:id/events`) |
| `conversation.deleted` | event | SL conversation domain → SL knowledge domain | The chat's attachments and its chunk overrides are deleted |
| `document.deleted` | event | SL knowledge domain → BL document and ingestion modules | Files are removed from the volume; a running job is cancelled |

Chat streaming: `POST /rag/v1/conversations/:id/messages` runs the chat module in-process and writes each step as one SSE event. When the browser disconnects, generation is aborted and the partial answer is saved. The question itself is saved only once retrieval has succeeded, so a failure never leaves a question without an answer.

Both layers reconnect to Redis after it restarts; without that, a Redis restart silently stopped event handling until the apps were restarted.

### Models

| Role | Model | Why |
|---|---|---|
| Embeddings | `qwen3-embedding:0.6b`, 1024 dimensions | Small (639 MB), multilingual, instruction-aware |
| Chat and vision | `qwen3.5:4b` (`qwen3.5:9b` optional, see below) | Reads images, so one model answers questions, describes video frames and images, and reads scanned pages (OCR) |
| Reranking (optional) | `cross-encoder/ms-marco-MiniLM-L-12-v2` on TEI, CPU | 0.4–1 s for 20 passages on the CPU; see [Reranker](#reranker) |
| Speech | faster-whisper `large-v3-turbo` | Segment timestamps, which Ollama's audio models do not give |

All model names are environment variables. The default `qwen3.5:4b` fits entirely in an 8 GB GPU (RTX 3060 Ti) next to the embedding model; peak VRAM during video ingestion is about 6.1 GB. `qwen3.5:9b` gives somewhat better answers but does not fit: about 88% of it runs on the GPU and the rest on the CPU, so answers take roughly 3× longer (measured: 4.5–11 s end to end, against 1.6–3.8 s with 4B), and much longer when other apps also use VRAM (see below). It was the default for a while and was moved back to 4B for that reason.

### Switching models

```
node scripts/switch-model.mjs        # status: configured model, what Ollama has loaded, pulled models
node scripts/switch-model.mjs 4b     # qwen3.5:4b
node scripts/switch-model.mjs 9b     # qwen3.5:9b (or any pulled model by full name)
```

It sets `CHAT_MODEL` in `.env` (and `../archivecore-bl-api/.env`), unloads the old model, restarts the business layer, waits until it is healthy, and loads the new chat model and the embedding model with the app's own `num_ctx` and `keep_alive`, so the first question does not wait for a load. A switch takes about 12–15 s. It warns when part of the model runs on the CPU.

Two things matter on an 8 GB GPU:
- **Unload what you are not using.** Ollama keeps a model loaded for `OLLAMA_KEEP_ALIVE` (2 minutes) after its last use; two chat models at once do not fit. The script unloads the old one; by hand: `curl http://localhost:11434/api/generate -d '{"model":"qwen3.5:9b","keep_alive":0}'`.
- **Other apps use VRAM too** (editors, browsers, music apps). With `qwen3.5:9b` the GPU is nearly full, and when Windows starts paging graphics memory a question can take minutes instead of seconds (measured: 146 s for a question that took 4.5–11 s earlier the same day). Close GPU-heavy apps or switch to 4B.

## Install and run

Everything except Ollama runs in Docker and is built from source by `docker compose`, so the computer needs no Node, Flutter or Postgres of its own.

### 1. Requirements

| | NVIDIA GPU (Windows or Linux) | No NVIDIA GPU (Windows or Linux) | Mac (Apple Silicon) |
|---|---|---|---|
| Git | yes | yes | yes |
| [Docker Desktop](https://www.docker.com/products/docker-desktop/), Compose 2.24.4 or newer | with WSL2 on Windows, and a recent NVIDIA driver | with WSL2 on Windows | yes |
| [Ollama](https://ollama.com) 0.40 or newer, on the host (not in Docker) | uses the GPU | runs on the CPU (some AMD GPUs work) | uses the Apple GPU (Metal) |
| Whisper (speech to text) | GPU image | CPU image, see step 4 | CPU image, see step 4 |
| Reranker | yes | yes | turn off, see step 4 |

Plan for about 16 GB of RAM and 20 GB of free disk: the Docker images, about 4 GB of Ollama models, and 1.6 GB of Whisper model.

### 2. Get the code

The six repos sit side by side in one folder, under their own names, because `docker-compose.yml` builds from `../archivecore-bl-api`, `../archivecore-sl-service` and so on:

```
mkdir ai-test && cd ai-test
git clone --recurse-submodules https://github.com/megafasd/archivecore-bl-api
git clone --recurse-submodules https://github.com/megafasd/archivecore-sl-service
git clone https://github.com/megafasd/archivecore-web
git clone https://github.com/megafasd/archivecore-infra
git clone https://github.com/megafasd/archivecore-db-schema
git clone https://github.com/megafasd/archivecore-common-proto
cd archivecore-infra
```

The result is one folder with six siblings:

```
ai-test/
  archivecore-bl-api/      archivecore-sl-service/   archivecore-web/
  archivecore-infra/       archivecore-db-schema/    archivecore-common-proto/
```

- **`common-proto` is a submodule of both layers.** It holds the gRPC contracts, at `src/app/common-proto`. Its URL is relative (`../archivecore-common-proto`), so on GitHub it must be a repo named `archivecore-common-proto` under the same owner as the layers.
- **From a fork or another account,** replace `megafasd` with that owner in every URL. If a repo has a different name there, clone it into the expected folder: `git clone <url> archivecore-bl-api`.
- **If a layer was cloned without `--recurse-submodules`,** fetch the submodule afterwards: `git -C archivecore-bl-api submodule update --init`.
- **When cloning from a local folder instead of GitHub,** git blocks file-path submodules unless `protocol.file.allow=always` is set: `git -c protocol.file.allow=always clone --recurse-submodules <path>/business-layer`.

### 3. Pull the models

```
ollama pull qwen3-embedding:0.6b
ollama pull qwen3.5:4b        # optional: ollama pull qwen3.5:9b, see Models
```

### 4. Configure

```
cd infra
cp .env.example .env     # turns the reranker on (COMPOSE_PROFILES=rerank, RERANK_ENABLED=true); see Reranker
```

Then edit `.env` for the machine:
- **NVIDIA GPU:** nothing to change.
- **No NVIDIA GPU, or a Mac:** uncomment the two lines below. `docker-compose.yml` reserves an NVIDIA GPU for Whisper, and Docker will not start Whisper (or the business layer, which depends on it) without one. `docker-compose.cpu.yml` runs Whisper on its CPU image without that reservation, and every `docker compose` command picks it up.
  ```
  COMPOSE_PATH_SEPARATOR=:
  COMPOSE_FILE=docker-compose.yml:docker-compose.cpu.yml
  ```
  Setting `WHISPER_IMAGE_TAG=latest-cpu` on its own does not help here: the GPU reservation stays. That tag only frees VRAM on a machine that has an NVIDIA GPU.
- **Mac:** also turn the reranker off with `COMPOSE_PROFILES=` and `RERANK_ENABLED=false`. Its image (TEI `cpu-1.10`) is built for x86 only, so on Apple Silicon it runs emulated, slowly or not at all. Without it, relevance falls back to the similarity and keyword cutoffs; see [Reranker](#reranker).

### 5. Start

```
docker compose up -d --build
```

The first build takes several minutes, mostly for the Flutter web image. Open http://localhost:8080.

On every start, the one-off `db-schema` container runs Liquibase `update` from `../archivecore-db-schema`. On first start that creates the `knowledge` and `conversation` schemas, their tables and the `vector` extension in the `rag` database; later starts apply only new changesets. `service-layer` waits for it to finish successfully. The first audio or video upload downloads the Whisper model (about 1.6 GB) into a volume.

**Upgrading from the old layout:** the five services used two databases (`rag_knowledge`, `rag_conversation`), and an interim version created the tables with Prisma migrations, which Liquibase would collide with. Start fresh with `docker compose down -v`, which deletes all volumes, including uploads and the Whisper cache.

### 6. Check it

- **Health:** `GET http://localhost:3000/rag/v1/health` reports every dependency:
  - the service layer (both domains)
  - Ollama
  - the connected ingestion workers and queued jobs
  - Whisper
  - the reranker (`reranker`; reported, but not counted towards `ok`)
- **API docs:** Swagger UI is at http://localhost:3000/rag/api.
- **Redis** is published on host port **6380** (6379 is often taken by other projects).
- **No NVIDIA GPU:** use the `COMPOSE_FILE` switch from step 4. With an NVIDIA GPU but too little VRAM, `WHISPER_IMAGE_TAG=latest-cpu` moves Whisper alone to the CPU.
- **Speed without a GPU (expected, not measured here):**
  - **Windows or Linux without NVIDIA:** chat, captions and transcription all run on the CPU, so answers and ingestion take several times longer.
  - **Mac:** Ollama uses the Apple GPU outside Docker, so chat should be reasonably fast. Whisper still runs on the CPU, so audio and video ingestion is slower.
- **Serving to other machines:** set `PUBLIC_API_BASE` to the business-layer URL the browser should use (including `/rag/v1`), and `CORS_ORIGIN` to the frontend's origin.

## What the demo shows

New to the app? The **[user guide](docs/USER-GUIDE.md)** walks through it with screenshots: Normal mode for everyday use, Developer mode for seeing how each answer was found.

**Knowledge base.** Drop in `.txt`, `.md`, `.pdf` (scanned pages included), audio, video, or `.png`/`.jpg`/`.webp` images. Each file shows its pipeline stage live (queued, extracting, transcribing, reading pictures, analyzing, embedding, ready), and **Reindex** runs the pipeline again on a stored file. Opening a file shows its **chunk inspector**: every chunk's text, approximate token count, time range or PDF page, picture, and the first values of its embedding vector.

**Chat.** Answers stream token by token. Citation markers like `[1]` and the chips under an answer open the source; audio and video open at the cited timestamp. When the model writes no markers (small models often do not), the chips list every source it was given. Citations of PDFs show their page. The **retrieved context** panel shows, for the selected answer, the search query actually used, every candidate chunk with its cosine similarity, its vector and full-text rank, fused score and reranker score, whether it went into the prompt and why (a file you sent, the reranker, similarity, or an exact-word match) or why not, whether a correction from this chat was read into it, and the real prompt and completion token counts from Ollama next to our own estimate.

Files attached inside a chat are searchable only in that chat. A message is held, not sent, when a file sent with it could not be processed: send it anyway (the model is then told the file could not be read) or take it back. A question with files sent or named in it is about those files: the chat's other attachments are left out, and only their pictures go to the model ("which song fits this picture" with a photo attached is about that photo, not an earlier one).

## Tokens

A model never sees characters; it sees **tokens**, sub-word pieces from a fixed vocabulary. Token counts decide what fits in a context window and what a call costs.

- **Counting** uses a BPE tokenizer in the business layer ([`token-count.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/common/utils/token-count.util.ts), OpenAI's `o200k_base`), because Ollama has no tokenize endpoint. It is not the chat model's own tokenizer (Qwen's), so every count is an estimate, and the estimate can be low, especially for non-English text.
- **Chunk sizing:** chunks target about 400 tokens with 60 tokens of overlap. A PDF is chunked page by page, so a chunk never spans two pages; media chunks leave about 70 tokens free for their Transcript, Delivery and Tone lines.
- **Prompt budgeting** ([`prompt-builder.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/chat/domain/utils/prompt-builder.util.ts)): the prompt must fit in `num_ctx` (8192) minus room for the answer (1024), **minus a 12% safety margin** (`TOKEN_SAFETY_MARGIN`) for the tokenizer difference. That margin matters because Ollama does not fail on a prompt that is too long: it silently drops the start of it. The system prompt and question always go in, a share is held for recent history, then retrieved chunks are added best-first until the budget runs out. Each picture (keyframe or image) is charged a flat estimate (`IMAGE_TOKENS`, 400), and only an excerpt that is used can take one; an excerpt that fits only without its picture goes in without it. `num_ctx` is set explicitly because Ollama's default context is smaller and would truncate long prompts.
- **Input limit:** a message is at most 8000 characters (about 2k tokens). A longer paste would use up the budget, leaving no room for excerpts.
- **Real counts:** after each answer, Ollama reports `prompt_eval_count` and `eval_count`. They are stored with the message and shown in the UI beside the estimate, and the business layer logs a warning when the real count passes the budget (the margin was eaten).

## Vectorization

An embedding model maps text to a point in a 1024-dimensional space where similar meanings land close together, so "how much holiday do I get?" lands near "27 days of paid annual leave" even with no word in common.

1. **Extract** text ([`ingestion-pipeline.service.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/services/ingestion-pipeline.service.ts)):
   - Markdown and plain text as is.
   - PDFs page by page ([`extract-text.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/utils/extract-text.util.ts)). A page with no text layer (a scan) is rendered to an image and read by the vision model (OCR), up to `OCR_MAX_PAGES` per document.
   - Audio: Whisper transcripts with timestamps.
   - Video: transcripts plus a vision model's description of each keyframe, including any on-screen text.
   - Images: the vision model's description, with every piece of visible text transcribed.
2. **Chunk** it ([`chunker.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/utils/chunker.util.ts)): split recursively on paragraphs, lines, sentences, then words, and pack the pieces into overlapping windows. PDF chunks keep their page; media transcripts keep their timestamps ([`segment-chunker.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/utils/segment-chunker.util.ts)), and windows are capped at 30 seconds so a citation points at a short span.
3. **Embed** every chunk with `qwen3-embedding` ([`ollama.service.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ai/domain/services/ollama.service.ts)).
   - **Asymmetric:** queries get a task instruction prefix and documents do not; this is how the model was trained, and it improves retrieval.
   - **With context:** a chunk is embedded as `File: <name>` followed by its text ([`embedding-input.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/common/utils/embedding-input.util.ts)). A chunk on its own often does not say what it belongs to ("Total due: 12,400" could be any statement), so a question that names the file would miss it. Only the embedding sees the prefix; the stored text, citations and corrections do not. Re-embedding after a correction uses the same input, so vectors stay comparable.
4. **Store** the vectors in the service layer ([table definitions](https://github.com/megafasd/archivecore-db-schema/blob/main/migrations/domains/knowledge/001-knowledge-tables.sql), [Prisma schema](https://github.com/megafasd/archivecore-sl-service/blob/main/prisma/schema.prisma)): `knowledge.chunk.embedding vector(1024)` with an **HNSW** index for fast approximate nearest-neighbour search, beside a generated `tsvector` with a GIN index for keyword search. The `tsvector` holds the text twice: stemmed English words, and every word as written (the `simple` configuration), so names, codes and non-English transcripts match too. Prisma has no vector type, so the introspected schema marks these columns `Unsupported`; vector queries are parameterised raw SQL through the Prisma client. At startup the embedding model's dimension is checked against the column.
5. **Search** them ([`chunk.repository.ts`](https://github.com/megafasd/archivecore-sl-service/blob/main/src/app/modules/knowledge-domain/chunk/domain/repositories/chunk.repository.ts)). The HNSW scan uses pgvector's iterative scan, so it keeps going when the scope filter (library plus this chat's attachments) removes rows. That mode can return rows slightly out of order, so the nearest candidates are re-sorted by exact distance before their rank is used. The keyword half ORs the question's words in both configurations, leaving out English stopwords on the as-written side, since `ts_rank_cd` gives common words no lower weight.

Changing how chunks are made or embedded only affects files ingested afterwards; **Reindex** (`POST /rag/v1/documents/:id/reindex`) applies it to a stored file.

### All modalities share one vector space

Audio, video, images and scanned pages are turned into text before embedding, so a single index and a single search path serve every file type. For video ([`ingestion-pipeline.service.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/services/ingestion-pipeline.service.ts), [`video-scenes.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/utils/video-scenes.util.ts)):

1. Keyframes are taken at **scene changes**, not at a fixed rate, with at least one every 30 seconds and at most 40 per video. The cut threshold adapts to the video: a frame counts as a cut when it changes far more than the video's typical frame-to-frame change, which catches slide changes that a fixed film threshold misses.
2. Whisper transcribes the audio track with timestamps.
3. The vision model describes each keyframe and transcribes visible text, given the nearby narration as context.
4. Each scene becomes a chunk: `Speech: … / Delivery: … / Tone: … / On screen: …`, stored with its start and end time and keyframe path.

An **image** becomes `On screen: <description and its text>`, with the image itself kept as the chunk's picture. A **scanned page** becomes the text the vision model read from it, stored with its page number.

At answer time the **real pictures** go to the vision model with the text: the keyframes of video excerpts and the images of image items, but only for excerpts that made it into the prompt, best first, up to `MAX_PROMPT_IMAGES` (3). Each excerpt header says `[image k attached]`, so the model knows which picture belongs to which excerpt.

So a question about something only said, only shown on a slide, or only written in a photo can be answered and cited to the right moment, page or image.

**Limit:** pictures are searched through their descriptions, not through an image embedding. A detail the description misses cannot be found by search, although the model sees it once the excerpt is retrieved.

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

- **Delivery** ([`delivery.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/utils/delivery.util.ts)) is measured from Whisper's word timestamps (speaking rate, pauses) and ffmpeg's per-second loudness, each compared with the recording's own median. Wording is descriptive only: "speaking fast", "quieter than usual", never "nervous".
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

**Hallucination filter.** Over long noise or music, Whisper can invent text: a phrase looped inside a segment, the last real sentence repeated segment after segment, or segments timed after the audio ends (with `WHISPER_PROMPT` set, the loops tend to be the prompt terms). Such text would be indexed and searched like speech, so [`hallucination.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/utils/hallucination.util.ts) drops it before chunking, together with the segment's own words:

| Rule | Catches |
|---|---|
| The segment's own text compresses more than 2.4× (Whisper's own failure threshold) | Loops inside one segment |
| Same text as the previous segment, at least 3 words | A sentence repeated as segment after segment (the first stays) |
| Starts after the audio's duration | Segments timed past the end |

The server's own scores are not used: `no_speech_prob` was 0 even on pure noise, and its `compression_ratio` covers a whole 30 s window, so real speech sharing a window with a loop would be lost. Whisper's voice-activity filter (`vad_filter`) stopped one hallucination but caused another on a clean recording, so it stays off. Not caught: a single invented phrase that does not repeat, and genuine word-for-word back-to-back repeats of 3+ words or a song chorus (the repeat is dropped). Dropped segments are logged by the ingestion module; `WHISPER_FILTER_HALLUCINATIONS=false` turns the filter off.
- `WHISPER_PROMPT` lists names and jargon so Whisper spells them right, because a misheard name makes its chunk unfindable.

## Retrieval-augmented generation

For each message, in the business layer chat module ([`chat.service.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/chat/domain/services/chat.service.ts)):

1. **Condense.** A follow-up like "and who runs it?" is rewritten into a standalone query using the conversation.
2. **Embed** the query, and the message as typed when it differs (**re-querying**: a rewrite can drop the very word that matches; the two result lists are fused with RRF). Chunks were embedded with their file name in front (`File: <name>`), so a question that names an item finds its chunks.
3. **Hybrid search** in the service layer ([`chunk.repository.ts`](https://github.com/megafasd/archivecore-sl-service/blob/main/src/app/modules/knowledge-domain/chunk/domain/repositories/chunk.repository.ts)): nearest chunks by cosine distance through the HNSW index, plus a full-text search, fused with **Reciprocal Rank Fusion** ([`rrf.util.ts`](https://github.com/megafasd/archivecore-sl-service/blob/main/src/app/modules/knowledge-domain/chunk/domain/utils/rrf.util.ts)), `score = Σ 1/(60 + rank)`. Vector search finds paraphrases; full-text search finds exact names, codes and numbers that embeddings blur. Scope: the shared library plus only this conversation's attachments.
4. **Relevance gate** ([`relevance.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/chat/domain/utils/relevance.util.ts)). With the optional **reranker** (a cross-encoder on TEI, `cross-encoder/ms-marco-MiniLM-L-12-v2` by default), 20 candidates are scored against the question and those at `RERANK_MIN_SCORE` or above are kept, best first; ahead of them, one of the 3 best full-text matches that holds a code of the question (a term with a digit, such as GEN-50917) is kept whatever its score, because the cross-encoder scores the whole chunk and a code in one sentence of a chunk about other things scored 0.05. Without it (off or down), a chunk is kept when its cosine similarity is at least 0.45 **or** it is among the 3 best full-text matches *and* contains a distinctive term of the question (a code, a number, an acronym or a mid-sentence name). An exact code or name that only full-text search found used to fall under the cosine cutoff; a full-text rank alone is not enough, since the keyword query ORs every word and an unrelated question would pull in any chunk sharing a common word. If nothing is left, the model answers from general knowledge and is told not to cite anything. This is how "use the uploads only when necessary" is enforced. When the dropped candidates still contain a distinctive term of the question, the model is told which files mention it and that they do not answer the question, instead of that nothing shared is relevant; the note speaks of the passages found, never of what a file contains, and a file counts only when the reranker found the passage holding the name relevant (score of at least 6e-4: a country in a statement's address is no mention) ([`mentionedFiles`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/chat/domain/utils/relevance.util.ts)): asked for "the Glimmerfax dental insurance provider" when the handbook names Glimmerfax but not dental insurance, the 4B model otherwise called the company fictional or made one up (9 times in 10).
   **Except for files the user points at** ([`focus.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/chat/domain/utils/focus.util.ts)): files sent with the message, files the message names (by the whole file name, or by a part of it joined by a spaced dash: "Quiet Harbor" names `Quiet Harbor - The Tidewells.mp3`), or a recently sent file the follow-up refers to ("summarize this file", "who sings it?"). Each such file gets its own search for its best 3 chunks (a file of up to 8 chunks goes in whole), and the files take turns in the prompt, so a comparison of two songs gets both; these chunks skip the cutoff and come first, and the prompt names the file the question is about. Which file a follow-up refers to is decided by the condense step, which returns `{query, file}` as structured output over the chat's recently sent file names. Similarity alone cannot make this call: "summarize this file" scored 0.29 against the file, an unrelated "write a haiku" 0.36.
5. **Assemble** the prompt within the token budget (minus a 12% safety margin, since tokens are counted with a GPT tokenizer), with numbered excerpts fenced in `<excerpts>`. Pictures (video keyframes, image items) go only to excerpts that are used, best first, up to 3, and each excerpt header says `[image k attached]`. This chat's corrections of library items are read into the excerpts (see below).
6. **Stream** the answer to the browser over SSE, then store it in the service layer with its citations and real token counts. Citation numbers that point at no excerpt are removed before saving.

### When the transcript is wrong

Automatic transcripts get things wrong, especially songs. These keep a misheard line from overruling the user:

- **The system prompt** says transcripts can be misheard, that the user's corrections and statements about a file win over an excerpt, and that details must never carry over from one file to another.
- **Low-confidence lines.** A media chunk whose average Whisper confidence (`exp(avg_logprob)`) is below `WHISPER_LOW_CONFIDENCE` (0.7) gets `Transcript: low confidence, may contain mishearings` ([`confidence.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/ingestion/domain/utils/confidence.util.ts)). It is a weak hint: this server scores whole 30 s windows, and Whisper can be confidently wrong. In the test song, the misheard "top of my lip" sat in a window scoring 0.78, while a garbled verse (0.67) was flagged. Clean speech scored 0.75 and up.
- **A note per file**, set in the chunk inspector ("Artist: Ivo Brandt"). It is shown to the model under the file's first excerpt as `Note from the user about this file: …`, and the prompt treats it as authoritative. It is not itself searchable.
- **Correcting in the chat** ([`correction.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/modules/chat/domain/utils/correction.util.ts)). The condense step also returns `wrong`/`right` when the message corrects a file ("the actual line is 'top of my lip'") and `fact` when it states one ("it's by Ivo Brandt"). The answer to that message is told the correction directly. The chat module then looks for the misheard words in the chunks the previous answer cited and in up to 3 related files: it compares stretches of the text to the corrected wording by characters, and keeps the best fit across chunks (a repeated chorus line counts every time). The proposed edits arrive as a `correction` event and appear as a card under the answer, with the old words struck through. In Developer mode nothing changes until the user clicks Save; in Normal mode a confident correction is applied at once, with Undo. A fact is offered as "Save as note".
  **Where a correction goes:** a file attached to this chat is edited at exactly the matched occurrences (`POST /chunks/:id/replace` with their offsets; compare-and-set, 409 if the text changed meanwhile), and Undo puts those occurrences back. A **library** file, which every chat searches, is never edited from a chat: the correction becomes an **override** for this conversation only (`/conversations/:id/overrides`), read into the excerpt whenever this chat's prompt is built, while other chats still see the original. The keyword search also looks for the stored (misheard) wording when a question uses the corrected one, so the chunk is still found. Two guards drop what the model invents: the corrected wording must appear in the user's message, and so must a fact's value.
  Measured on the test song (6 corrections in different phrasings, 6 ordinary follow-ups, full pipeline, two runs): 6/6 and 4/6 corrections detected, no false alarms, and every proposed edit was the right line. Putting the correction fields first in the structured-output schema took detection from 2/6 to 6/6 in isolation; adding example phrasings to the prompt made it worse. Misses are subtle phrasings ("the lyric says …"), so there is a fallback:
- **Correcting a chunk by hand**: "Correct this text" and "Edit note" in the source viewer (opened from a citation), or the edit button in the chunk inspector. The new text is re-embedded and stored (`PATCH /chunks/:id`); full-text search follows automatically, and the model sees the excerpt marked "(transcript corrected by the user)".

Limits: unsaved correction cards are not stored, so a reload drops them (repeat the correction or use the fallback); only wording is fixed, not timestamps; a correction belongs to one stored copy of a file, and re-uploading or re-indexing the file loses it; an override is not searchable by meaning (the stored embedding keeps the misheard words; only the keyword search compensates).

Files sent with a message are recorded on that message and shown on it, so the composer only lists files not yet sent.

## Verification

```
# Unit tests: chunking, timestamp windows, scene planning, prompt budgeting and pictures, RRF,
# relevance (reranker, keyword rule), overrides, corrections, PDF pages and rendering, timeouts
(cd ../archivecore-bl-api && npm test)
(cd ../archivecore-sl-service && npm test)

# End to end, against the running stack
(cd ../archivecore-sl-service && npm run smoke)          # every RPC, paging, scope isolation, overrides, compare-and-set, conversation.deleted
(cd ../archivecore-sl-service && npm run test:e2e)       # boots the service layer, gRPC health
(cd ../archivecore-bl-api && npm run test:e2e)      # HTTP contract: /rag/v1 routes, validation, error mapping
(cd ../archivecore-bl-api && node scripts/e2e.mjs <library-file> <attachment-file>)
(cd ../archivecore-bl-api && node scripts/ask.mjs "question" ...)

# User acceptance tests: every modality, citations, attachments, corrections, OCR,
# photos, plain language, the UI in headless Chrome (see uat/README.md)
(cd uat && npm install && node run-all.mjs && node cleanup.mjs)
```

`e2e.mjs` checks that a library file is used and cited, that an unrelated question uses no context and cites nothing, that a chat attachment is found in its chat and never from another one, that deleting the chat removes the attachment (through the event), and that messages persist with real token counts.

Resilience: `docker compose restart business-layer` during a video ingest; the job is handed out again and the document still reaches `ready`.

Calling the service layer directly:

```
docker run --rm -v "$PWD/../archivecore-common-proto/proto:/proto" fullstorydev/grpcurl \
  -plaintext -import-path /proto -proto health/grpc-health-check.proto \
  host.docker.internal:50051 healthcheck.HealthCheckService/Check
docker run --rm -v "$PWD/../archivecore-common-proto/proto:/proto" fullstorydev/grpcurl \
  -plaintext -import-path /proto -proto domain_knowledge/knowledge_service.proto -d '{"limit": 5}' \
  host.docker.internal:50051 knowledge_service_api.DocumentService/ListDocuments
```

Database:

```
docker exec -it ai-test-postgres-1 psql -U rag -d rag -c '\d knowledge.chunk'
docker exec -it ai-test-postgres-1 psql -U rag -d rag -c '\dt conversation.*'
docker compose run --rm db-schema status --verbose   # pending changesets
docker compose run --rm db-schema history            # applied changesets
```

After adding a migration to `../archivecore-db-schema`, apply it with `docker compose build db-schema && docker compose run --rm db-schema`. Then refresh the service layer's client: `npm run prisma:pull && npm run prisma:generate` in `../archivecore-sl-service`.

## Reranker

A cross-encoder that reads the question and each candidate passage together and scores how well the passage answers it. It replaces the cosine and keyword cutoffs as the relevance gate (see [Retrieval-augmented generation](#retrieval-augmented-generation), step 4). It runs in the `reranker` service: [Hugging Face text-embeddings-inference](https://github.com/huggingface/text-embeddings-inference) (TEI) on the CPU, with `cross-encoder/ms-marco-MiniLM-L-12-v2`. The GPU stays with Ollama and Whisper.

### Setup

Two settings in `.env`, both in `.env.example`:

```
COMPOSE_PROFILES=rerank   # docker compose up starts the reranker service too
RERANK_ENABLED=true       # the business layer uses it
```

Then `docker compose up -d`. The first start downloads the model (about 130 MB) into the `tei-cache` volume and takes a minute; later starts take seconds. Check it:

```
curl http://127.0.0.1:8001/health                  # the reranker itself (200 when ready)
curl http://localhost:3000/rag/v1/health           # "reranker": {"enabled": true, "ok": true, ...}
docker compose logs business-layer | grep -i rerank   # "reranked 20 in 600 ms" per question
```

The retrieval panel (Developer mode) then shows each hit's rerank score, the threshold says "Reranked", and kept hits say why.

On a Mac (Apple Silicon), leave it off: the TEI CPU image is built for x86 (amd64) only.

### Turning it off and on

- **Off:** set `RERANK_ENABLED=false`, then `docker compose up -d business-layer`. To also free its memory (about 330 MB), remove `rerank` from `COMPOSE_PROFILES` and run `docker compose stop reranker`.
- **On again:** set both settings back and run `docker compose up -d`.
- `RERANK_ENABLED` decides; the container alone changes nothing. With `RERANK_ENABLED=true` and the container stopped, every answer falls back to the cutoffs (one warning per question in the business-layer log).

### When to use it

Use it by default. Measured on this library: without it, a question about one ticket also put a bank statement chunk (cosine 0.452) and an unrelated scan into the prompt; with it, only the ticket log went in. Asked about one page of a report, it kept only that page. Fewer stray excerpts mean a shorter prompt and less for a small model to mix up, and the gap grows with the library. It costs about 0.5–1 s per question and about 330 MB of RAM.

Turn it off, or change the model, when:
- **The material or the questions are not in English.** MiniLM is English-only: it scores a correct passage in another language near 0 and drops it. Use `RERANK_MODEL=BAAI/bge-reranker-v2-m3` (multilingual) instead, but only with a GPU image (`RERANK_IMAGE_TAG`, e.g. a `cuda-` or `89-` tag of TEI) and about 1.2 GB of free VRAM. On the CPU it took 17–23 s per question here, past the timeout every time.
- **The log keeps saying "reranker unavailable".** Every answer then waits for the timeout (`RERANK_TIMEOUT_SECONDS`, 10 s) before falling back. Fix the container or turn it off.
- **You are tuning search.** With it off, the panel shows the plain similarity and keyword decisions, which are easier to reason about.
- **The library is a handful of short files.** The cutoffs already pick the right chunks; the reranker only adds latency.

### Settings

| Variable | Default | Effect |
|---|---|---|
| `RERANK_ENABLED` | `false` in compose, `true` in `.env.example` | Use the reranker |
| `COMPOSE_PROFILES` | `rerank` in `.env.example` | Start the `reranker` service with the stack |
| `RERANK_MODEL` | `cross-encoder/ms-marco-MiniLM-L-12-v2` | Any TEI reranker; a new model downloads on the next start |
| `RERANK_IMAGE_TAG` | `cpu-1.10` | TEI image; a GPU tag for a large model |
| `RERANK_MIN_SCORE` | `0.2` | Score (0..1) a passage needs, unless it is from a file the user pointed at |
| `RERANK_CANDIDATES` | `20` | Passages fetched for it to choose `RAG_TOP_K` from; latency grows with it |
| `RERANK_TIMEOUT_SECONDS` | `10` | Longest wait before falling back to the cutoffs |
| `RERANK_HOST_PORT` | `8001` | Host port (127.0.0.1 only) |

**Calibrating `RERANK_MIN_SCORE`** (after changing the model): run `node scripts/ask.mjs` in `../archivecore-bl-api` with questions your files answer and a few unrelated ones, and pick a score between the two groups. The output shows each hit's `rerankScore`. MiniLM gave answering passages ~1.00 and the rest ≤0.01, so 0.2 has a wide margin.

**Files the user points at** (sent with the message, or named in it) are never filtered by the reranker: such a file's chunks always go in, as without it.

**Passages are scored as they were embedded**, with their `File: <name>` line in front ([`embedding-input.util.ts`](https://github.com/megafasd/archivecore-bl-api/blob/main/src/app/common/utils/embedding-input.util.ts)). A chunk that does not name its subject is otherwise dropped although search found it through the name: a slide reading only "Revenue target 7.2 million florins" scored 0.03 for "What is the Orchid Line revenue target?" on its own, and 0.99 with `File: uat-orchid-review.mp4`.

## Re-indexing

Documents ingested before a pipeline change keep their old chunks. `POST /rag/v1/documents/:id/reindex` (or **Reindex** in the library) runs ingestion again: PDFs get page numbers and OCR of scanned pages, and every chunk is embedded with its file name. The document is out of search until it is ready again. Corrections made to its chunks are lost.

## Configuration

See [`.env.example`](.env.example). The main knobs:

| Variable | Default | Effect |
|---|---|---|
| `CHAT_MODEL`, `EMBED_MODEL`, `EMBED_DIM` | `qwen3.5:4b`, `qwen3-embedding:0.6b`, `1024` | Changing the embedding dimension needs a new migration in `rag-db-schema` |
| `OLLAMA_NUM_CTX` | `8192` | Context window used for every chat call |
| `CHUNK_TOKENS`, `CHUNK_OVERLAP` | `400`, `60` | Chunk size and overlap |
| `MEDIA_WINDOW_SECONDS` | `30` | Longest span of audio or video per chunk |
| `RAG_TOP_K`, `RAG_MIN_SIMILARITY` | `6`, `0.45` | How many chunks are retrieved, and the relevance gate |
| `RAG_KEYWORD_KEEP` | `3` | Without the reranker, the best this many full-text matches also pass the gate |
| `RERANK_ENABLED`, `COMPOSE_PROFILES` | `true`, `rerank` (in `.env.example`) | The cross-encoder gate and its service; all settings under [Reranker](#reranker) |
| `TOKEN_SAFETY_MARGIN` | `0.12` | Share of the prompt budget held back for tokenizer differences |
| `OCR_MAX_PAGES` | `100` | Scanned PDF pages read by the vision model, per document |
| `OLLAMA_TIMEOUT_SECONDS`, `OLLAMA_STREAM_IDLE_SECONDS` | `120`, `60` | A stuck model call fails instead of blocking the queue or a chat |
| `WHISPER_TIMEOUT_SECONDS`, `FFMPEG_TIMEOUT_SECONDS` | `1800`, `900` | Same for transcription and ffmpeg |
| `BIND_ADDRESS` | `127.0.0.1` | Where the app's ports listen; `0.0.0.0` opens the frontend and business layer to the network (the data stores never are) |
| `CORS_ORIGIN` | `http://localhost:8080,…` | Origins allowed to call the business layer; add yours (or `*`) for `flutter run` |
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
- Uploads and keyframes live on a volume of the business layer, so it runs as one instance; object storage would let it scale out.
- Token counts for chunking are approximate (a different tokenizer from the model's); the per-answer counts are exact.
- Small local models sometimes answer without writing citation markers (seen most with the 4B model); the UI then lists the chunks it was given as its sources. With no context it may also make up an answer.
- Prisma introspection cannot express everything in the schema (the vector dimension, CHECK constraints); `rag-db-schema` is the source of truth, and the service layer must never run `prisma migrate`.
- Pictures (keyframes, images, scanned pages) are searched through the vision model's descriptions and transcriptions, not by an image embedding: a detail the description misses cannot be found by search, though the model sees the picture once its excerpt is retrieved.
- OCR is the chat model reading the page, so it can misread or skip text on dense or low-quality scans; it is also slow (one model call per page).
- Library files and files the user does not point at still go through the relevance gate, so a loosely worded question can miss them (the reranker narrows this gap). Deciding which sent file a follow-up means relies on the chat model; with the 4B model it was right on 12 of 12 test follow-ups (6 about a file, 6 unrelated).
- A file still being processed when the message is sent has no chunks yet, so it cannot be used for that message.
- The hallucination filter treats a sung chorus repeated inside one segment as a loop and drops it.
