# RavenVault (`v1.4.1` — NimoTavern Edition)

Passive 4-Signal Markdown Wiki-RAG for **NimoTavern** ([NimoFramework v1](https://nimorp.lol/wiki/nimoframework)), running entirely inside your browser's encrypted Service Worker.

## Install on NimoTavern

1. Open **NimoTavern** -> **Extensions** -> **Install Extension**.
2. Paste:
   `https://github.com/cremefriache/RavenVault/tree/nimo`
3. Reload the page. Your Markdown vaults live inside your end-to-end encrypted NimoTavern storage and sync across your devices.

> Already installed RavenVault from `main`? Open **Extensions -> Manage Extensions -> RavenVault -> Switch branch -> `nimo`** and reload.

## Browser / NimoFramework Mode Notes

- **Search engine:** Runs full SQLite FTS5 (`porter unicode61`) BM25 + Gazetteer + 1-hop `[[wikilink]]` retrieval in-memory via WebAssembly (`sqlite3.wasm`) with **zero** binary `.sqlite` files uploaded to cloud sync.
- **Embeddings:** Defaults to instant **Keyword + Wikilink** search (local CPU ONNX models are disabled on NimoTavern). You can optionally configure an **OpenAI-compatible embeddings API** in Settings — vectors are cached in your encrypted plugin storage so Service Worker idle restarts do not re-bill your API.
- **Vaults:** Create notes in the built-in 3-mode Note Workbench, import `.md`/`.txt`/`.pdf`/`.docx`/`.epub` files, import Markdown folders, convert SillyTavern Lorebooks (0 LLM calls), or run the Doc-to-Wiki compiler. Local OS folder mounting is unavailable in browser mode.
- **Multiplayer:** NimoTavern disables all third-party extensions on `play.nimorp.lol`; RavenVault pauses automatically there and resumes in your private tavern.
- **Self-hosted SillyTavern?** Install from the [`main` branch](https://github.com/cremefriache/RavenVault) for native Node `v22.5+` `node:sqlite`, local CPU ONNX embeddings, and live local Obsidian folder sync.
