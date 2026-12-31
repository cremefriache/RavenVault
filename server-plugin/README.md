# RavenVault — SillyTavern Server Plugin (`v2.0.0`)

Self-contained Server Plugin (`/api/plugins/ravenvault/*`) bundling `core/` (Markdown/YAML/Wikilink parser, 4NF relational `node:sqlite` FTS5 + bundled Kestrel WASM 3-mode hybrid retriever, opt-in `v2` branch-temporal episodic memory ledger, post-turn episodic extractor, Memory Sleep consolidator, deterministic ST Lorebook converter, and Doc-to-Wiki compiler).

## Requirements
- SillyTavern `1.20.0+` running on **Node.js `v22.5+`** (uses built-in `node:sqlite`).
- `enableServerPlugins: true` in SillyTavern's `config.yaml`.

## Install
Copy this folder to `<SillyTavern>/plugins/ravenvault` (or run `node plugins.js install https://github.com/cremefriache/RavenVault.git`) and restart SillyTavern.
