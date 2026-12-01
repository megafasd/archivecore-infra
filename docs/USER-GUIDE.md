# Archive Core user guide

Archive Core answers questions from your own files (documents, PDFs, recordings, videos and photos), and from general knowledge when your files don't cover it. Every answer drawn from your files shows where it came from. Everything runs on your machine.

The app has two modes:

- **Normal mode** (the default): clean answers with their sources. Start here.
- **Developer mode** (the **DEV** button in the header): the same chat, plus citation numbers, the search behind each answer, token counts and correction cards. Use it to understand or debug an answer.

To install and start the app, see [Install and run](../README.md#install-and-run). Open it at **http://localhost:8080**.

---

## Part 1: Using Archive Core (Normal mode)

### Add your files

There are two places to put files, and they differ in who can see them.

**The Archive (knowledge base):** files every chat can search. Open **ARCHIVE** in the header, then drop files onto the box or click it to browse.

![The Archive with several files ready](images/library.png)

- **Supported:**
  - **Text:** `.txt`, `.md`, `.pdf` (scanned pages too).
  - **Audio:** `.mp3`, `.wav`, `.m4a`, `.ogg`, `.flac`, `.aac`, `.webm`.
  - **Video:** `.mp4`, `.mov`, `.mkv`, `.avi`, `.webm`.
  - **Images:** `.png`, `.jpg`, `.webp`.
- Each file shows its progress while it is processed (transcribing, reading pictures, embedding…) and turns **Ready** when it can be searched. A short recording takes seconds, a video longer.
- **↻ (reindex)** processes a file again; **🗑** deletes it.

**A chat:** attach a file with the **📎** button in the message box, or drop it onto the chat. The file is searchable **only in that chat**. The header shows how many files the chat has (**1 FILE**), and the file appears on the message you sent it with.

![A chat with a recording attached](images/chat-attachment.png)

Tip: give files descriptive names, especially recordings. A name like `Bramblecove ferry schedule.mp3` helps search, and it helps the speech recognizer spell names in the recording correctly.

### Ask questions

Type in the box at the bottom and press **Enter** (or **TRANSMIT**). You can ask:

| You ask | What happens |
|---|---|
| About a file: "What is this recording about?" | Answered from the file, with its source under the answer |
| A follow-up: "And who is the captain?" | Understood in context; no need to repeat the file name |
| Across files: "Which of them mentions a captain?" | Each file in the chat is checked, and every match is named |
| What you've shared: "Which file was the video?" | Answered from the list of your files |
| General knowledge: "What is the capital of Canada?" | Answered normally, without your files |
| About the chat: "What was the first thing I asked?" | Answered from the conversation |

Under an answer, **follow-up suggestions** offer likely next questions; click one to ask it.

### See where an answer came from

Answers that use your files list their sources under **References**:

![An answer with its reference](images/chat-normal.png)

Click a reference to open the **source viewer**. Recordings and videos open at the moment the answer came from, PDFs show the page, and images show the picture:

![The source viewer, opened at 0:06 in a video](images/source-viewer.png)

From here you can **Correct this text** (fix a transcript), **Edit note** (add a fact about the file, such as who is speaking), or **Open in chunk inspector**.

### When a name was misheard

Speech recognition can split or misspell unusual names ("Bramble Cove" for "Bramblecove"). When you type a name that a recording spells differently, Archive Core asks once, under the answer:

![Should I remember "Bramblecove"?](images/remember-question.png)

**YES** saves your spelling, so later answers use it. For a file attached to the chat, the stored transcript is fixed; for an Archive file, the fix applies in this chat, and other chats keep the original. **NO** leaves it alone. Nothing changes until you choose.

You can also just tell it: *"It's Bramblecove, not Bramble Cove."*

### Assistant modes

The **Construct Matrix** panel switches the assistant's personality. It changes the *tone*, never the facts or the sources.

![The assistant modes](images/assistant-modes.png)

| Mode | Style |
|---|---|
| Standard Core | Neutral, plain answers (default) |
| Vision | Calm and precise |
| E.D.I.T.H. | Crisp, briefing style, bullet points |
| F.R.I.D.A.Y. | Warm and upbeat |
| Ultron | Dry wit, still the full answer |

### Sessions, theme and the side panels

- **SESSIONS** (left) lists your chats: **+ NEW SESSION** starts one, and **PURGE** (header) deletes the open chat and the files attached to it.
- The theme button in the header switches between the light theme (**White Vision**) and the dark one (**Vision**):

![The dark theme](images/dark-mode.png)

- **Context budget** shows how much of the model's memory the selected answer used. **Memory fragments** lists the files this chat can use; click one to ask about it.

### Good to know

- Answers come from a small model running on your computer, so wording varies a little between runs, and it can occasionally miss something on a borderline question. The sources under each answer let you check.
- If no file answers a question, it says so rather than guessing, or answers from general knowledge when the question is general.
- Videos take longest to process. Upload them before you need them.

---

## Part 2: Developer mode

Turn it on with **DEV** in the header; the setting is remembered. Everything from Part 1 still works. Developer mode adds:

### Citation numbers and token counts

Answers show inline markers like **[1]**. The chips under an answer are numbered and include the timestamp (`uat-orchid-review.mp4 @ 0:06`). The footer shows the real prompt and completion tokens, and how many file passages were in the prompt.

![An answer in Developer mode](images/dev-chat.png)

### The context panel: why an answer used what it used

Open the **CONTEXT** tab (top right) and click an answer. You see:
- the tokens it used;
- each passage the search returned, with its **similarity** score;
- its time range or page;
- whether it went into the prompt;
- the passage's text: the speech, how it was said (**Delivery**), and what was on screen.

![The retrieved context for an answer](images/dev-context.png)

Use this when an answer seems wrong: you can see whether the right passage was found and used.

### Correction cards

Where Normal mode asks one plain question, Developer mode shows the exact edit: the old words struck through, the new ones highlighted, and which file and moment they're in. **Save correction** applies it; **Not this** dismisses it.

![A correction card](images/dev-correction.png)

### The chunk inspector

Click a file in the Archive (or **Open in chunk inspector** in the source viewer) to see how it was processed:
- **Statistics:** its type, chunk count, approximate tokens, vector size and duration.
- **The media player.**
- **Every chunk:** its time range, keyframe, a preview of its embedding, and its text. Click the ✏ on a chunk to correct it.
- **A note about the file,** which the chatbot treats as true.

![The chunk inspector for a video](images/chunk-inspector.png)

---

### Updating these screenshots

The pictures are produced by [`uat/ui/docs-shots.mjs`](../uat/ui/docs-shots.mjs). It builds its sample chats from the invented test files in `uat/fixtures` and saves the images here.

Run it against a stack that holds only test files, never against your own library, because file names would appear in the pictures. A separate Compose project gives you an empty database and storage:

```
docker compose -p archivecore-docs up -d
cd uat && node ui/docs-shots.mjs
docker compose -p archivecore-docs down -v
```

The separate project has its own model caches, so its first start downloads the Whisper model (about 1.6 GB) again. Afterwards, start your usual stack with `docker compose up -d`.
