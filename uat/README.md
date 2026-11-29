# UAT suites

User acceptance tests that drive the **running stack** through its public API and, for the UI checks, through the real web app in headless Chrome. They complement the unit tests in each repo: these check what a user would see — answers, citations, uploads, corrections — end to end, with the real models.

Everything they create is recorded and can be removed with `node cleanup.mjs`; nothing else in the library or in your chats is touched.

## Run

Prerequisites: the stack up and healthy (`docker compose up -d` in `..`), Node 20+.

```
cd infra/uat
npm install            # only for the browser suite (playwright-core, uses your installed Chrome)
node run-all.mjs       # suites 01-05 (+ the browser suite when installed): ~20 min
node cleanup.mjs       # remove the test data
```

`node run-all.mjs --yes` also runs **06** and **07**, which stop and restart containers. Each suite can also run on its own (`node suites/04-media.mjs`); 02 and 03 need 01 first, and 06 needs 04.

Results go to `out/` (git-ignored): `results-<suite>.json`, chunk dumps, screenshots in `out/shots/`, and `created.json` (what cleanup removes).

**Reading results.** `PASS` / `FAIL` / `NOTE` / `SOFT`. A **SOFT** check depends on the chat model's wording or on a known limit (for example, a stated fact is offered as a note about half the time); its failure is shown but does not fail the run. Read soft failures rather than counting them — several patterns are strict, and a correct answer phrased differently can miss.

| Suite | What it checks | Notes |
|---|---|---|
| `01-ingest` | One file per modality (Markdown, PDF, PNG, speech WAV, two-scene MP4): progress events, chunks, extracted facts (speech, OCR, slides), PDF pages; refused uploads (415, empty file, no file) | Writes `out/docs.json` |
| `02-chat` | Answers per modality with citations (PDF page, audio/video time), general questions with no citations, follow-up rewriting, a name the files mention but do not answer, inventory, personalities, history and token counts, disconnect mid-answer, input validation, no internal words in answers | Needs 01 |
| `03-manage` | Chat attachments and isolation between chats, corrections (override in one chat, auto-apply, fact as note), notes, hand edits with compare-and-set, reindex, media download and seeking, keyframes, delete | Needs 01. The correction checks need Whisper to mishear "Saffron Kite"; when it hears it right they are skipped with a NOTE |
| `04-media` | Scanned and mixed PDFs (OCR, page numbers), 6000×4000 camera JPEGs, a corrupt photo (plain error; the model is told), a 150 KB file and a fact buried in it, an exact code with the reranker on | |
| `05-focus` | The photo sent with a message is the one used (not earlier ones), a file named by the title part of `Title - Artist`, a comparison of two such files, plain language | |
| `06-fallback` | Reranker stopped: answers fall back to the cutoffs, health says so | **Disruptive** (`--yes`); needs 04 |
| `07-resilience` | Business layer restarted mid video ingest (job resumes, no duplicates); Redis restarted (queue, progress and delete events) | **Disruptive** (`--yes`) |
| `ui/browser.mjs` | Upload by browse and by real drag-and-drop (file, file + link, text only), a message held when its file failed, a source chip opening a video at its time, the missing-chat page, phone layout screenshots | Clicks use positions at 1440×900 (Flutter draws on a canvas); after a layout change, check `out/shots/` and update them. `UAT_CHROME` overrides the Chrome path |

Environment: `UAT_API` (default `http://localhost:3000/rag/v1`), `UAT_APP` (`http://localhost:8080`), `UAT_CHROME`.

## Wording harness

`node harness/wording.mjs` asks the chat model directly (Ollama, `qwen3.5:4b`) with prompts built like the app's and the app's real system prompt, and scores answers for internal words ("excerpt", "transcript", "[image 1 attached]"…), kept citations, and the cases where the files mention a name but do not answer. Use it **before and after** changing any prompt wording: on 2026-11-29 the current wording scored 43/45 free of internal words against 27/45 for the old one, with the same behaviour. The framing in the script mirrors `business-layer/src/app/modules/chat/domain/utils/prompt-builder.util.ts`; keep the two in sync. `RUNS=10` for a steadier number; `UAT_MODEL`, `UAT_OLLAMA` to change model or host.

## Fixtures

All facts in them are invented, so the model cannot answer from general knowledge.

| File | Made with |
|---|---|
| `uat-glimmerfax-handbook.md`, `uat-quillon-secret.txt`, `uat-big-log.md`, `uat-ui-*.md`, `uat-drop-*.md` | Written by hand / generated text |
| `Harbour Lights - The Wavecrest.md`, `Copper Morning - Delia Vance.md` | Generated text, ~12 chunks each (title-naming and comparison checks) |
| `uat-standup.wav` | Windows speech synthesis (SAPI) |
| `uat-orchid-review.mp4`, `uat-kestrel-tour.mp4` | ffmpeg slides (`drawtext`) + SAPI narration |
| `uat-warehouse-sign.png` | ffmpeg `drawtext` |
| `uat-ferncastle-invoice.pdf` | Hand-built two-page PDF with a text layer |
| `uat-scan-only.pdf`, `uat-mixed-report.pdf` | A noisy, slightly rotated JPEG "scan" embedded as an image page (no text layer) |
| `uat-camera-landscape.JPG`, `uat-camera-portrait.jpg` | ffmpeg `testsrc2`, 6000×4000 / 4000×6000, `yuvj422p` like a camera |
| `uat-corrupt.jpg`, `uat-bad.exe`, `uat-empty.txt` | Random bytes / a stub / empty |
