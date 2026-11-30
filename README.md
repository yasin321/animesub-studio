# AnimeSub Studio

[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript Native](https://img.shields.io/badge/TypeScript-Native%20Strip-3178C6?logo=typescript&logoColor=white)](https://nodejs.org/api/typescript.html)
[![Zero NPM Dependencies](https://img.shields.io/badge/Dependencies-Zero%20NPM-blueviolet)](#-architecture)
[![Tests](https://img.shields.io/badge/Tests-26%20Passing-brightgreen)](#-testing)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Agentic Media Downloader, Context-Aware Persian Subtitle Translator & SoftSub MKV Muxer**

AnimeSub Studio is a full-stack, zero-dependency **Node.js + Native TypeScript** pipeline and web studio built for high-precision anime localization into Persian (Farsi) with **SoftSub MKV** output. It combines a 5-agent translation & QA workflow, pure-TypeScript binary container/torrent parsers, SQLite crash-resumable caching, and an RTL-first web dashboard.

---

## Highlights

- **5-Agent Localization Pipeline**
  1. **IntakeAgent**: Accepts local videos (`.mkv`, `.mp4`), standalone subtitles (`.ass`, `.ssa`, `.srt`, `.vtt`), `.torrent` files, `magnet:` URIs, or user-configured RSS/Torznab feeds; ranks releases and extracts text subtitle streams.
  2. **GlossaryAgent**: Samples dialogue and speaker (`Actor`) metadata to extract consistent character names, ability/Stand names, and locations, while preserving user-locked terms in SQLite.
  3. **TranslatorAgent**: Translates in context-windowed batches (`previousContext` + `nextContext`) with deterministic ASS override tag masking (`{\pos(...)}`, `{\i1}`, `{\fad(...)}`, `\N`), vector drawing detection (`{\p1}`), and SQLite translation caching.
  4. **QARepairAgent**: Audits every cue for tag parity, untranslated Latin leakage, broken timings, line count, and reading speed (CPS), running targeted LLM repair passes solely on failing cues.
  5. **MuxerAgent**: Emits styled Persian `.fa.ass` and `.fa.srt` files and muxes a **SoftSub `.mkv`** (preserving original video, audio tracks, chapters, fonts, and source subtitles) via `mkvmerge` or `ffmpeg`.
- **Persian RTL & ASS Typesetting Precision**
  - Converts Arabic `ي`/`ك` to Persian `ی`/`ک`, preserves ZWNJ (`\u200C`), normalizes Persian punctuation (`؟`, `،`), wraps overly long dialogue into balanced 2-line breaks (`\N`), and applies BiDi markers (`\u202B...\u202C` RLE or `RLI/PDI`) strictly **outside** `{...}` ASS override tags for crisp rendering in DirectVobSub / K-Lite, VLC, MPV, and smart TVs.
- **Zero-NPM Pure-TypeScript Core**
  - Custom **EBML / Matroska** track & attachment inspector (reads `.mkv` streams even without `ffprobe` or `mkvmerge`).
  - Custom **Bencode** decoder/encoder with exact `SHA-1` `info_hash` computation and Base32/Hex Magnet URI parsing.
  - Built-in **Aria2 JSON-RPC** and **qBittorrent WebUI** clients.
  - Persistent storage with Node's built-in `node:sqlite` (`DatabaseSync`).
- **Multi-Provider LLM Engine**
  - Supports **Google Gemini**, **OpenAI / OpenRouter / Groq** (OpenAI-compatible), **Anthropic Claude**, **Local Ollama**, and a deterministic **Mock** provider for offline testing.

---

## Architecture

```mermaid
flowchart LR
    Src["Input: Local MKV / Sub / Magnet / .torrent / User Feed"] --> A1["1. IntakeAgent\n(Torrent RPC + EBML/FFprobe + Extract)"]
    A1 --> A2["2. GlossaryAgent\n(Actors + Term Extraction + SQLite Lock)"]
    A2 --> A3["3. TranslatorAgent\n(Context Window + Tag Mask + BiDi + Cache)"]
    A3 --> A4["4. QARepairAgent\n(Tag Parity + Latin Check + Targeted Repair)"]
    A4 --> A5["5. MuxerAgent\n(.fa.ass + .fa.srt + SoftSub MKV)"]
```

---

## Project Structure

```text
animesub-studio/
├── src/
│   ├── agent/          # 5-agent orchestrator (Intake, Glossary, Translator, QARepair, Muxer)
│   ├── db/             # node:sqlite store (jobs, cues, glossary, translation_cache, events)
│   ├── llm/            # Gemini, OpenAI-compatible, Anthropic, Ollama, and Mock providers
│   ├── media/          # Pure-TS EBML MKV inspector, ffprobe/mkvmerge prober, extractor, SoftSub muxer
│   ├── server/         # HTTP REST + SSE server and RTL-first Web Studio frontend
│   ├── subtitle/       # ASS/SRT/VTT parser, tag masker, Persian BiDi normalizer, styler, QA engine
│   ├── torrent/        # Bencode/Magnet parser, release scorer, RSS/Torznab parser, Aria2 & qBit RPC
│   ├── utils/          # Safe execFile runner, retry/backoff, SSE event bus
│   ├── cli.ts          # Full CLI entrypoint
│   ├── config.ts       # .env + data/settings.json loader
│   └── types.ts        # Shared TypeScript interfaces
├── test/               # Unit & integration tests (node --test)
├── scripts/            # Windows tool checker (check-tools.ps1)
└── docker-compose.yml  # Optional aria2 RPC container
```

---

## Quick Start

### 1. Prerequisites
- **Node.js `>= 24`** (tested on `v26.13.0` with native TypeScript execution and `node:sqlite`).
- Optional external binaries for embedded MKV extraction, SoftSub muxing, and torrent downloads:
  ```powershell
  winget install MoritzBunkus.MKVToolNix   # mkvmerge & mkvextract (recommended for SoftSub MKV)
  winget install Gyan.FFmpeg               # ffmpeg & ffprobe fallback
  winget install aria2.aria2               # headless BitTorrent RPC (or use qBittorrent WebUI)
  ```
  Or run `aria2` via Docker:
  ```powershell
  docker compose up -d
  ```

### 2. Clone & Configure
```powershell
git clone https://github.com/yasin321/animesub-studio.git
cd animesub-studio
copy .env.example .env
```
Edit `.env` and configure your LLM provider (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `LLM_PROVIDER=ollama`).

### 3. Verify Environment (`Doctor`)
```powershell
npm run doctor
```

### 4. Launch Full-Stack Web Studio
```powershell
npm run open   # Starts server on http://127.0.0.1:4780 and opens your browser
# or double-click Launch-Studio.bat on Windows
```
Open **`http://127.0.0.1:4780`** in your browser:
- **Dashboard & Pipeline**: Drag & drop `.ass`/`.srt`/`.torrent`/`.ttf` files, browse local `.mkv`/`.mp4` files with the built-in File Explorer modal, or paste `magnet:` / RSS/Torznab URLs with live SSE logs.
- **Subtitle Studio**: Built-in HTML5 Video Preview player (`HTTP 206` range streaming) with a live Persian RTL subtitle overlay, click-to-seek cue timestamps, QA badges, inline edits, and one-click SoftSub re-muxing.
- **Glossary Manager**: Lock character, ability, and location translations per series.
- **Settings & Doctor**: Configure LLM/Torrent/Font/BiDi settings and inspect installed system binaries.

---

## Configuration Reference (`.env`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `4780` / `127.0.0.1` | Web Studio server bind address |
| `LLM_PROVIDER` | `gemini` | `gemini` \| `openai` \| `anthropic` \| `ollama` \| `mock` |
| `LLM_MODEL` | `gemini-2.5-flash` | Target model ID for translation & glossary agents |
| `BATCH_SIZE` | `25` | Dialogue cues translated per LLM batch |
| `CONTEXT_WINDOW` | `5` | Preceding translated cues passed as read-only context |
| `MAX_REPAIR_PASSES` | `2` | Maximum QA auto-repair iterations on failing cues |
| `PERSIAN_FONT_NAME` | `Vazirmatn` | Primary Persian dialogue font in styled `.ass` output |
| `PERSIAN_FONT_SIZE` | `54` | Target 1080p font size (auto-scaled to `PlayResY`) |
| `BIDI_MODE` | `rle` | `rle` (`\u202B...\u202C`) \| `isolate` (`\u2067...\u2069`) \| `none` |
| `TORRENT_CLIENT` | `aria2` | `aria2` \| `qbittorrent` \| `mock` |

---

## CLI Reference

```powershell
# Check installed media/torrent binaries and LLM readiness
node src/cli.ts doctor

# Inspect MKV tracks (works with or without ffprobe), .torrent, magnet URI, or RSS feed
node src/cli.ts inspect "D:\Videos\Episode07.mkv"
node src/cli.ts inspect "magnet:?xt=urn:btih:..."

# Parse & score anime release filenames
node src/cli.ts parse-release "[SubsPlease] Sample Show - 07 (1080p) [A1B2C3D4].mkv"

# Translate a standalone subtitle file (.ass / .srt / .vtt)
node src/cli.ts translate "./subtitles/ep07.ass" --title "Sample Show Ep 07"

# Run the complete 5-agent pipeline on a local MKV or user-supplied magnet/torrent
node src/cli.ts run --source local_video --uri "D:\Videos\Episode07.mkv" --title "Sample Show Ep 07"
node src/cli.ts run --source magnet --uri "magnet:?xt=urn:btih:..." --title "Sample Show Ep 07"
```

---

## REST & SSE API

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/doctor` | System binaries & LLM readiness check |
| `GET` / `PUT` | `/api/settings` | Read (masked secrets) or update runtime configuration |
| `GET` / `POST` | `/api/jobs` | List jobs or launch a new 5-agent pipeline job |
| `GET` / `DELETE` | `/api/jobs/:id` | Inspect job state, cues, and agent events, or delete job |
| `POST` | `/api/jobs/:id/cancel` | Cancel an active pipeline job |
| `GET` | `/api/jobs/:id/stream` | Real-time Server-Sent Events (`agent_event`, `job_state`) |
| `PATCH` | `/api/jobs/:id/cues/:cueId` | Edit a Persian cue inline and re-run QA validation |
| `POST` | `/api/jobs/:id/remux` | Re-export `.fa.ass`, `.fa.srt`, and SoftSub `.mkv` |
| `GET` | `/api/jobs/:id/download/:kind` | Download `ass`, `srt`, or `mkv` output |
| `GET` | `/api/jobs/:id/video` | Byte-range (`HTTP 206`) video preview stream |
| `POST` | `/api/upload` | Upload `.ass`/`.srt`/`.torrent`/`.ttf` via Drag & Drop |
| `GET` | `/api/fs/browse` | Local filesystem browser for picking large MKV/MP4 files |
| `GET` / `POST` / `DELETE` | `/api/glossary` | Manage locked terminology per `seriesKey` |

---

## Testing

All tests run natively via Node's built-in test runner without network access or external npm packages:

```powershell
npm test
```

---

## راهنمای سریع فارسی

1. فایل `.env.example` را به `.env` کپی کنید و کلید مدل زبانی خود (`GEMINI_API_KEY`، `OPENAI_API_KEY`، `ANTHROPIC_API_KEY` یا `OLLAMA`) را تنظیم کنید.
2. برای استخراج خودکار زیرنویس از MKV، ماکس کردن **SoftSub** و دانلود تورنت، ابزارهای `MKVToolNix`، `FFmpeg` و `aria2` را نصب کنید.
3. با دستور `npm start` داشبورد فارسی استودیو را روی آدرس `http://127.0.0.1:4780` اجرا کنید.
4. در تب **داشبورد** منبع خود (فایل ویدیو، زیرنویس، لینک مگنت یا `.torrent`) را ثبت کنید، لاگ زنده ۵ ایجنت را ببینید، در تب **استودیو زیرنویس** ترجمه‌ها را ویرایش کنید و خروجی نهایی `.Persian.SoftSub.mkv` را دانلود کنید.

---

## Responsible Use

This project is a general-purpose media localization, subtitle engineering, and BitTorrent automation toolkit. Users are solely responsible for ensuring they have the legal rights or authorization for any media files, `.torrent` files, magnet links, or feeds processed with this software.

## License

[MIT](LICENSE) © 2026 [Yasin Akbari](https://github.com/yasin321)
