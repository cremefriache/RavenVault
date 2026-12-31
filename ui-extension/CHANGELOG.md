# RavenVault Changelog

## v2.0.0
- **Bundled Kestrel (`wasm32-simd` + `-pthread`) Local Semantic Search Engine:**
  - Retired SillyTavern's `sillytavern-transformers` CPU ONNX dependency in favor of bundled **Kestrel**, a zero-dependency stripped `llama.cpp` (`ggml`) `wasm32-simd` + shared-memory `-pthread` runtime defaulting to `harrier-oss-v1-270m` (`Q8_0`, `640`-d, `0 MB` GPU VRAM, 100+ languages, `<5ms` `SharedArrayBuffer` preemption, and seamless legacy config migration), plus optional SHA-256-pinned `IQ4_NL_Q8_0` mixed-quant support.
  - Added unspaced-script / CJK FTS5 sparse tokenization parity, symmetric Int8 vector BLOB caching, and opt-in offline LLM PList **Compact Lore** caching inside the **World Lore** modal.
- **Strict `4NF` Relational Vault Schema (`SCHEMA_VERSION = '5'`) & Typed Graph Links:**
  - Decomposed `pages` into strict Fourth Normal Form (`page_aliases`, `page_tags`, `page_known_by`, `UNIQUE(page_id, section_ord)`), eliminating JSON-blob update anomalies and migrating legacy `v1`–`v4` indexes atomically.
  - Added 4-tier non-transitive canonical identity resolution, `O(log N)` rowid-aligned FTS5 deletions, and optional `tags`, `excludeTags`, and `entityTypes` filters across retrieval and `POST /query`.
  - Extended typed link extraction with linear-time balanced Dataview scanning (`predicate:: [[Target]]`, inline fields, frontmatter relations), multi-line inline code span masking, and section-scoped metadata.
  - Added opt-in **World Director** dormant `situation`/`event` hooks (`enableWorldDirector: false` by default) respecting SQL `visibility: secret` / `known_by` pre-filtering, turn-intent gating, and automatic rotation past events already recorded in episodic memory.
- **Opt-In Per-Chat Branch-Temporal, Epistemic & Two-Layer Temporally Anchored Episodic Ledger (`LEDGER_SCHEMA_VERSION = '3'`):**
  - Added isolated per-chat SQLite ledgers under `<user>/ravenvault-episodic/chat_<sha24>.sqlite` (strictly outside Markdown vaults so Obsidian Sync and Git stay clean), namespaced by `scopeKey` and shared SillyTavern branch lineage.
  - Implemented event-sourced branch and swipe supersession (`branches`, `active_swipes`, `branch_messages`, `edges`, `edge_supersessions`, `edge_thread_events`, 8-column `edges_fts`) enabling `<2ms` swipe rollback, swipe deletion index shifting, hash-anchored `MESSAGE_DELETED` splices, atomic `MESSAGE_EDITED` replacement, copy-on-write fork protection, and fail-closed read-only opening for MCP and CLI.
  - Bundled **Two-Layer Temporal Anchoring**: a zero-dependency Layer 1 narrative clock (`[Yesterday · Dusk]`, `[4 days ago · Dusk]`, `[In N days]`) paired with an opportunistic Layer 2 UTC Gregorian and `Day N` `event_time_label` resolver indexed in `edges_fts`, with zero `false_belief` temporal leakage.
  - Extended `visibility: secret`, `scene_local`, and `known_by` epistemic gating to live chat events via `edge_epistemics` (`direct_witness`, `present_in_scene`, `told_by`, `false_belief`), enforcing 1-on-1 anti-spoofing and group-chat room-presence scoping.
- **Post-Turn Async Episodic Extractor, Pre-Flight Backfill & Ledger-Only Memory Sleep:**
  - Added configurable background turn delta extraction (`episodicExtractInterval` `1..8`) on `MESSAGE_RECEIVED`, `GENERATION_ENDED`, and `MESSAGE_EDITED`, supporting SillyTavern Active API (`prepare -> generateRaw -> finalize`) and custom `/v1` endpoints with Poka-Yoke JSON validation, salience decay, story-arc summaries, and causal chain breadcrumbs.
  - Added pre-flight mid-chat coverage detection and opt-in chronologically chunked **Backfill Earlier Messages** with upfront AI-call confirmation, live progress, and drift-safe cancellation preserving committed batches.
  - Added instant **Deterministic Pruning (No AI calls)** and optional **AI-Assisted Contradiction Audit** Memory Sleep (manual or opt-in periodic `episodicAutoConsolidateTurns`), strictly keeping Markdown vaults 100% read-only by default.
- **Dual-Workspace Workbench (`World Lore | Chat Memory`), Archival UI `v2.4` Polish & Vault Lifecycle Parity:**
  - Migrated branding, routes (`/api/plugins/ravenvault/*`), storage directories, settings, `/vault-prompt` command, and env vars from legacy `st-vault-rag`, with automatic non-destructive legacy migration shims.
  - Promoted **Episodic Chat Memory** to an equal-weight peer card beside **World Lore (Vault)** with primary **Inspect Timeline** parity, inline **Memory Tuning** drawer with `Defaults`/`Custom` badge, unified status pill, **Chat Memory Only** (`0`-vault) support, and standalone **Diagnostics & About** with an in-app **Changelog** viewer.
  - Upgraded Vault Manager to a **Dual-Workspace Workbench (`World Lore` | `Chat Memory`)** featuring accessible pill hero switches, entity glyphs, `<mark>` fuzzy highlights, compact button-style **Direct Import** and **AI Wiki Builder** trays, Jakob's Law icon controls, full **Chat Memory** field tooltips and margin polish, CoW-safe episodic CRUD with whole-chat pins, and **Vault Actions** (rename, duplicate, `.zip` / Lorebook `.json` / single `.md` export, plus note duplicate and copy/move).
  - Preserved `v1` passive zero-mutation defaults (`enableEpisodicMemory: false`, `0` episodic `.sqlite` files created while opted out), plus `/vault-episodic-status`, `/vault-consolidate`, CLI episodic commands, and read-only `vault_episodic_search` in MCP.
- **NimoFramework `v1` Browser-Mode Compatibility (`nimo` branch):**
  - Extracted zero-dependency runtime platform seams so `main` stays pure Node `v22.5+` while compiling a self-contained Service Worker bundle (`server.cjs` + `sqlite3.wasm`) for NimoTavern with in-memory `4NF` SQLite FTS5, pure-JS vault export, encrypted embedding cache, and automatic Multiplayer pause/resume walkthroughs.

## v1.4.1
- **Retrieval Packing, Broad-RP Precision & Default Budget:**
  - Raised the default dynamic retrieval budget (`tokenBudget`) from `450` to `800` tokens (`450` remains selectable for compact `4k–8k` context windows) and allowed up to `3` sections per matched page at `> 600`-token budgets.
  - Upgraded Pass 1–3 candidate packing with bounded budget-skipping and an RRF floor so oversized low-fit chunks never starve relevant smaller hits.
  - Upgraded 1-hop `### Connected Entities` expansion to rank neighbors by query relevance with capped neighbor token and snippet budgets.
  - Added matched-term document-frequency (DF) damping to page and section-heading Gazetteer boosts, suppressed zero-prose stub sections, debiased unanchored dialogue chunks, added broad-query orientation priors, and preserved underscore-separated codes (e.g. `CO_8`, `CO_12a`) in FTS5 tokenization.
- **Public Multi-Layout Benchmarks:**
  - Added strictly apples-to-apples *Morrowind: Bloodmoon — Raven Rock* head-to-head benchmarks across both Raw Single-File and Multi-File Wiki layouts for Lore Q&A and Everyday Roleplay.

## v1.4.0
- **Opt-In Read-Only Multi-Hop Tool Calling & Standalone MCP Server:**
  - Added opt-in SillyTavern function calling (`vault_search`, `vault_read_page`, `vault_neighbors`, off by default) with cross-backend JSON schemas and `extractAgentSceneKnowerContext` anti-spoofing so models cannot unlock `visibility: secret` notes from their own reasoning.
  - Added SQLite-only epistemic agent primitives (`readVaultPageUnified`, `queryVaultNeighborsUnified`) with macro escaping, zero existence leaks on secret/muted/shadowed notes, and cross-tier shadowing.
  - Added `/vault-read` and `/vault-neighbors` STscript slash commands, a standalone zero-dependency stdio MCP server (`tools/vault-mcp.mjs`), and a Server Plugin / UI Extension version and capability handshake on `GET /status`.

## v1.3.3
- **Structured 3-Mode Note Workbench (`Read` · `Edit` · `Raw .md`):**
  - Added zero-XSS editorial **Read** mode with metadata badges, `#`–`####` and standalone `**Bold**` headings, code fences, clickable resolved `[[Wikilinks]]`, 1-click missing-entity stub creation, and a **Connections & Backlinks** footer.
  - Added structured YAML Properties and a zero-dependency strict YAML engine (`Title`, `Type`, `Visibility`, `Known By`, `Aliases`, `Tags`, `Relations`, `Summary`, `Include in RAG`, `Always Active`) preserving `id` and custom fields losslessly.
  - Added body-only **Edit** mode with formatting toolbar, section jumper, live token telemetry, `[[` autocomplete listbox, capture-phase `Escape` precedence, WCAG 2.1.2 list-only `Tab` indentation, `Ctrl/Cmd+S/B/K/E` shortcuts, malformed-YAML auto-routing to **Raw .md**, and `0ms` canonical sync.
- **1-Click Two-Note AI Consolidation & Copy Hygiene:**
  - Added **AI Merge Into Target** inside **AI Wiki Builder** to fold any open note into another target note while unioning aliases/tags/relations, enforcing strictest secret visibility, and muting the folded source without deleting it from disk.
  - Standardized neutral plain-English copy (`Markdown Wiki-RAG`, `Import Markdown Folder`, `cross-linked wiki pages`) across UI, server metadata, and documentation.

## v1.3.2
- **Additive Multi-Document Wiki Merging:**
  - Compiling additional documents into an existing vault now detects matching entity notes by slug, title, or alias, enriches existing Markdown bodies rather than overwriting them, unions `aliases`/`tags`/`related` frontmatter while preserving `constant: true` and `visibility: secret` settings, seeds cross-document `[[wikilinks]]`, and updates `wiki/index.md` cumulatively.

## v1.3.1
- **Always-Active (`constant: true`) Notes & Context-Blowout Gauge:**
  - Added 1:1 SillyTavern Lorebook `constant: true` persistent note support (`SCHEMA_VERSION = '4'`) with additive chitchat-safe injection outside the dynamic retrieval budget and non-invasive 1-click Always-Active pin toggles via `.meta.json`.
  - Added a live `maxContext` context-blowout gauge in both the Extensions drawer and Vault Manager (`Healthy`, `Heavy` at `25%–79%`, `Blowout` at `>= 80%`).
- **AI Wiki Builder Upgrades, Hybrid Gate Fixes & Archival Design System:**
  - Added native SillyTavern Active API (`generateRaw`) support as the default compiler source, Poka-Yoke readiness gating, **AI Split Open Note**, and hardened multi-chunk JSON parsing.
  - Added 1-click **Scene-Grounding** and **Minimal (`{{text}}`)** prompt wrapper presets, standalone `**Bold Heading**` section splitting, and same-section hybrid lexical + semantic gate corroboration.
  - Consolidated styling into the single-root `--rv-*` SmartTheme token system with Two-Box Depth Ceiling, `@container` responsiveness, and Null-State first-run onboarding.

## v1.3.0
- **Porter Stemming FTS5, Small-Vault Smoothing & Gazetteer Inflections:**
  - Upgraded SQLite FTS5 (`SCHEMA_VERSION = '3'`) to `porter unicode61`, added positive-IDF BM25+ smoothing for small vaults (`< 8` sections) with chitchat gating, bidirectional singular/plural/possessive Gazetteer matching, leaf `##` section-heading Gazetteer indexing, compendium scaling, and full gate `telemetry`.
- **Drawer Redesign, Setup Walkthrough & Multi-Format Direct Import:**
  - Redesigned the Extensions drawer with Miller's Law chunking, live target-vault indicator, 3-step copyable Server Plugin Setup Walkthrough, inline `role="alertdialog"` confirmation and unsaved-changes guards, and direct import support for `.md`, `.txt`, `.pdf`, `.docx`, `.epub`, folders, and Lorebook `.json` files (no AI calls).

## v1.2.1
- **Magic Wand Quick Shortcut:**
  - Added a 1-click **Open RavenVault** entry inside SillyTavern's chat-bar Magic Wand menu with a live `ON` / `OFF` quick-toggle pill synchronized with Vault Manager's **Active** toggle.

## v1.2.0
- **3-Mode Embedding Providers & STscript Slash Commands:**
  - Added Built-in Local CPU ONNX, Keyword Only, and OpenAI-Compatible `/v1/embeddings` provider modes with `POST /embedder/test`, SSRF/redaction guards, and cache eviction on switch.
  - Added `/vault-search`, `/vault-sync`, `/vault-state`, `/vault-select`, and `/vault-rag-prompt` slash commands, dynamic extension folder detection, and `disable` / `clean` lifecycle hooks.

## v1.1.0
- **3-Tier Auto-Scoped Vaults, Lorebook Converter & Vault Manager:**
  - Added `Global`, `Character / Group`, and `Chat Override` vaults fused through unified cross-vault 4-signal RRF, instant SillyTavern Lorebook / bound Character World Info to Markdown conversion, nested Markdown folder upload (compatible with Obsidian vaults), built-in Vault & Note Manager, `.meta.json` note toggles, `rag: false` / `draft: true` support, and macro-safe prompt wrappers.

## v1.0.0
- **Initial Release:**
  - Passive 4-Signal Markdown Wiki-RAG (Gazetteer + `node:sqlite` FTS5 BM25 + isolated CPU ONNX `Xenova/all-mpnet-base-v2` + 1-Hop `[[wikilinks]]`, compatible with Obsidian vaults), Turn-1 chitchat zero-token gate, `visibility: secret` / `known_by` epistemic filtering, live `fs.watch` external save sync, and optional Doc-to-Wiki compiler.
