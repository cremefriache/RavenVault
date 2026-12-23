<div align="center">

<img src="assets/ravenvault-banner.jpg" alt="RavenVault — Passive Markdown Wiki-RAG for SillyTavern" width="100%" />

**Drop in a Markdown folder (compatible with Obsidian vaults), a SillyTavern Lorebook, or a setting doc—get razor-sharp world recall in `<= 450` tokens with `0 MB` extra GPU VRAM and zero keyword babysitting.**

[![SillyTavern](https://img.shields.io/badge/SillyTavern-1.20.0%2B-7c3aed?style=flat-square)](https://github.com/SillyTavern/SillyTavern)
[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B%20(node%3Asqlite)-339933?style=flat-square)](https://nodejs.org/)
[![GPU VRAM](https://img.shields.io/badge/Extra%20GPU%20VRAM-0%20MB%20(CPU%20ONNX)-0ea5e9?style=flat-square)](#-how-it-works)
[![Retrieval Recall](https://img.shields.io/badge/12--Probe%20Recall%20Benchmark-12%2F12%20(100%25)-10b981?style=flat-square)](#-benchmarks-vs-vanilla-data-bank)
[![License](https://img.shields.io/badge/License-AGPL--3.0-f59e0b?style=flat-square)](LICENSE)

[Why Switch?](#-why-switch) · [How It Works](#-how-it-works) · [Benchmarks](#-benchmarks-vs-vanilla-data-bank) · [Installation](#-installation) · [Markdown Notes](#-authoring-markdown-notes-frontmatter-optional) · [Slash Commands](#-slash-commands-stscript) · [Roadmap](ROADMAP.md)

</div>

---

## ✨ Why Switch?

Traditional SillyTavern worldbuilding forces an uncomfortable trade-off:
- **Keyword Lorebooks (World Info)** demand hours of hand-tuning trigger words, regex keys, recursion depths, and insertion priorities—and the moment you write *"the harbour officer missing two fingers"* instead of `"Captain Vane"`, keyword matching completely whiffs.
- **SillyTavern's built-in Vector Storage (Data Bank)** catches synonyms, *but* chops files mid-paragraph at blind character counts (`2,500` chars), severs pronouns (`"He keeps the key..."`—*who is "he"?*), misses exact alphanumeric codes like `Form-7B`, and dumps `400–2,600` tokens of greeting-contaminated noise onto casual `"Good morning!"` turns.

**RavenVault** replaces both headaches with a **human-editable folder of Markdown notes (`vault/**/*.md`, compatible with Obsidian vaults)** backed by a `<15ms` local hybrid index (combining title/alias matching, full-text search, CPU semantic embeddings, and `[[wikilinks]]`):

- **100% Passive by Default & Swipe-Safe:** Zero mid-chat state mutations and zero extra per-turn LLM calls out of the box (plus optional read-only AI tool lookups if you want multi-hop follow-up). Swipes, edits, regenerations, and checkpoints stay 100% drift-free.
- **Vault-Clean Disk Layout:** Your `.md` files are the sole source of truth. Derived `.sqlite` indexes and `.meta.json` toggles live *outside* your vault folder so database files never pollute Obsidian Sync or Git.
- **Fast Prompt Caching & Reasoning-Model Safe:** Injects lore by default at `In-Chat @ Depth 2 (Role: User)`—keeping your system prompt and character card prefix (`messages[0]`) 100% KV-cache-stable across turns so prompt processing stays fast, while preserving thinking/reasoning blocks (`<think>` / `<|channel>thought`) on models like Gemma 4, Qwen3, DeepSeek, and strict single-system chat templates.

---

## 🧠 How It Works

```mermaid
flowchart LR
    Turn["Latest Chat Turn"] --> Gate{"Chitchat &\nSecret-Note Gate"}
    Gate -- "Pure Banter" --> Zero["0 Tokens Injected\n(Zero Trait Bleed)"]
    Gate -- "Lore Signal" --> S1["1. Title & Alias Matcher\n(Gazetteer)"]
    Gate -- "Lore Signal" --> S2["2. Exact Keyword Search\n(SQLite FTS5 BM25)"]
    Gate -- "Lore Signal" --> S3["3. CPU Semantic Search\n(Contextual Heading Slices)"]
    S1 & S2 & S3 --> RRF["4. Weighted Merge (RRF) +\nLinked [[Wikilink]] Notes"]
    RRF --> Out["Grounded Lore Block\n(Hard Cap <= 450 Tokens)"]
```

Every Markdown heading (`#` / `##` / `###`)—plus standalone `**Bold Heading**` sections in raw `.txt`/`.md` lore dumps—is indexed with an automatic contextual header (`[Entity: Captain Vane | Type: character | Aliases: Old Iron-Hook | Section: Key Custody]`), eliminating orphan-pronoun chunk bleed.

When you send a message, RavenVault first checks whether the turn is pure small talk (injecting `0` tokens if so) and filters out any secret notes the active character shouldn't know. Matching turns combine title/alias hits, exact SQLite full-text search (`BM25`), and CPU semantic similarity via weighted **Reciprocal Rank Fusion (RRF)**, then attach short summaries of directly linked `[[Wikilink]]` pages (1-hop neighbors).

For semantic search, RavenVault loads its own isolated CPU embedding model (`Xenova/all-mpnet-base-v2`, `0 MB` GPU VRAM) instead of SillyTavern `1.20.1`'s default local Jina v2 embedder, which loses semantic separation under CPU WASM (**`6.2×` sharper match-vs-noise contrast**). The quantized model auto-downloads once into SillyTavern's `_cache` on your first sync—and gracefully falls back to instant keyword search if you are offline.

---

## 📊 Benchmarks vs. Vanilla Data Bank

Verified head-to-head inside an isolated **SillyTavern `1.20.1`** instance with a local 26B LLM (**`Goetia-26B-A4B`**) across a 16-page harbour-city test vault:

| Metric | Stock ST Data Bank *(Default: `2,500` chars × `5` chunks)* | Stock ST Data Bank *(Budget-Matched: `600` chars × `3` chunks)* | **RavenVault (`<= 450` Token Cap)** |
| :--- | :---: | :---: | :---: |
| **12-Probe Retrieval Pass Rate** | `7 / 12` (58%) | `2 / 12` (17%) | **`12 / 12` (100%)** |
| **Required Facts Recalled** | `27 / 27` (100%) | `17 / 27` (63%) | **`27 / 27` (100%)** |
| **Secret / Noise Leaks** | `5` | `2` | **`0`** |
| **Turn-1 Chitchat Lore Overhead** | `1,947` wasted tok | `395` wasted tok *(caused NPC trait bleed!)* | **`0` tok (Gated cleanly)** |
| **Avg Injected Tokens / Turn** | `2,627` tok | `425` tok | **`391` tok (`6.7×` leaner vs. default)** |
| **Browser Query Round-Trip** | `161.4 ms` | `163.3 ms` | **`104.9 ms` (`36%` faster vs. matched)** |
| **Live 26B Roleplay Grounding (4 Scenes)** | *Not run (`5×` over budget)* | `3 / 4` *(grafted another NPC's monocle!)* | **`4 / 4` (`0` leaks, `311` avg tok)** |

> **Real Trait-Bleed Catch:** On Turn 1 (`"Good morning! Did you sleep alright last night, or did that headache come back?"`), Stock ST Data Bank concatenated the character's opening greeting into the vector search and dumped `395` tokens of unrelated NPC bios—causing the 26B model to graft another NPC's (*Dockmaster Bren's*) brass monocle onto the character you were actually talking to (*Captain Vane*). **RavenVault** injected `0` tokens and kept the scene completely clean.

---

## 🧰 Daily-Driver Features (`v1.4.0`)

- **✨ Clean Daily-Driver Drawer & Guided First Run:**
  - Keeps just 4 everyday controls upfront (**Enable RavenVault**, **Active Vault**, **Open Vault Manager**, and **Sync**) alongside a live active-tier indicator and a **Last turn** retrieval preview.
  - When a vault is empty, a built-in quick-start card lets you drop in notes, folders, or a Lorebook in one click.
  - Organizes optional controls cleanly under collapsible **Character & Chat Overrides**, **Import & Add Lore**, **Retrieval & Privacy**, and **Advanced: Engine & Prompt** sections.
- **📝 3-Mode Note Workbench (`Read` · `Edit` · `Raw .md`):**
  - **Read:** Browse cross-linked wiki pages with clickable `[[Wikilinks]]`, 1-click stub creation for missing links, and incoming **Backlinks**.
  - **Edit:** Manage **Note Properties** (`Title`, `Type`, `Visibility: Secret` + `Known By`, `Aliases`, `Tags`, `Relations`, `Summary`, `Include in RAG`, `Always Active`) with form fields and chips alongside a clean body-only Markdown editor—complete with live section/token counts (`> 320`-tok sub-chunk warning), section jumper, and `[[` wikilink autocomplete. Plain notes stay frontmatter-free unless you add properties, and existing custom YAML fields are preserved losslessly.
  - **Raw .md:** Edit raw Markdown and YAML directly (`Ctrl/Cmd+E` toggles `Read` ↔ `Edit`, `Ctrl/Cmd+S` saves), with automatic malformed-YAML protection and inline unsaved-changes guards.
- **🎨 Native SillyTavern Theme Matching & Responsive Layout:** Automatically adapts to your active SillyTavern dark or light theme, narrow sidebars, desktop popups, and mobile viewports—zero custom CSS tweaking required.
- **🎯 1-Click Scene-Grounding & Minimal Lore Wrapper Presets:** Toggle in **Advanced: Engine & Prompt** between a minimal `{{text}}` wrapper and a tested **Scene-Grounding** canon directive (`+12` percentage points higher setting adherence vs. `{{text}}` in open-ended scene tests) without spending any of your `<= 450`-token retrieval budget.
- **📌 Always-Active (`constant: true` / Blue-Dot) Persistent Notes & Context Gauge:** Pin any note from the Vault Manager in 1 click (or set `constant: true` in YAML—preserved automatically on Lorebook import) so it injects on every turn like a Constant / Blue-Dot Lorebook entry, without shrinking dynamic recall, leaking chitchat noise, or modifying `.md` files on disk. A live gauge tracks pinned tokens against SillyTavern's context window (`maxContext`) and warns if pinned lore grows heavy (`25%–79%`) or risks context blowout (`>= 80%`).
- **🗂️ 3-Tier Auto-Scoped Vaults (`Global` + `Character / Group` + `Chat`):** Bind a dedicated vault to a specific Character Card, Group Chat, or individual Chat layered over an optional Global vault. Multiple active tiers merge seamlessly under one shared `450`-token retrieval cap—and if the same entry exists in more than one tier, `Chat` takes precedence over `Character/Group`, which takes precedence over `Global`.
- **📚 1-Click Lorebook, Multi-File Doc & Folder Onboarding (`0` LLM Calls):**
  - **Import Notes & Docs:** Upload multiple `.md`, `.txt`, `.pdf`, `.docx`, or `.epub` files at once directly into any vault—indexed locally in milliseconds.
  - **Import Lorebook `.json` or Bound World Info:** Deterministically converts SillyTavern World Info files or a character's embedded Lorebook (`character_book`) into cross-linked `.md` wiki pages in **`<50ms` with `0` LLM calls**.
  - **Import Markdown Folder:** Upload a full nested folder of `.md` and `.txt` files (compatible with Obsidian vaults) straight from your browser while preserving subfolders like `characters/`, `locations/`, `factions/`, and `items/`.
- **🪄 Optional One-Time AI Wiki Compiler & 1-Click Two-Note Merger:**
  - **Uses Your Active SillyTavern LLM (or Custom `/v1`):** Defaults to SillyTavern's currently connected AI backend—or switch to a **Custom OpenAI-Compatible `/v1` Endpoint** (KoboldCpp `:5001/v1`, Ollama `:11434/v1`, LM Studio `:1234/v1`) verified via **Test Compiler**. Compile buttons stay safely disabled until an LLM connection is ready.
  - **Multi-Doc Additive Wiki Building & In-Place Splitting:** Turn messy prose lore docs (or any already-uploaded note via Vault Manager's **AI Split Open Note to Wiki**) into cross-linked wiki pages. Compiling additional documents into an existing vault enriches and merges matching entities instead of overwriting them, and splitting an open note non-destructively excludes the original source file from retrieval without deleting it.
  - **1-Click Two-Note Merger:** Consolidate any two overlapping notes inside Vault Manager via **`Merge open note into:` → `AI Merge Into Target`**—automatically adding the folded note's title as an `alias` and excluding the duplicate from retrieval without deleting it from disk.
- **🧭 Opt-In Multi-Hop AI Tool Lookups & Standalone MCP Server (`vault_search`, `vault_read_page`, `vault_neighbors`):**
  - **Off by default** so normal roleplay stays 100% passive. Enable **Retrieval & Privacy → Allow AI tool lookups (Multi-hop Function Calling)** when using tool-capable models in SillyTavern to let the AI follow up across headings and `[[wikilink]]` backlinks on demand—strictly read-only (never edits files on disk) and protected against models trying to bypass `visibility: secret` rules inside their own reasoning or tool calls.
  - **Standalone MCP Server:** External MCP clients (like desktop AI assistants or coding agents) can also query your vaults directly via the zero-dependency local server `tools/vault-mcp.mjs` (`npm run vault:mcp`).
- **🤫 Per-Character Secret Isolation (`visibility: secret` + `known_by`):** Hide spoiler or conspiracy notes from characters who shouldn't know them—filtered in SQL *before* ranking or 1-hop `[[wikilink]]` expansion so secrets never leak sideways through backlinks.
- **🔄 Live External Save Sync & Magic Wand Shortcut:** Edit notes in Obsidian (or any text editor) while SillyTavern is running and changed sections hot-reindex in `<350ms`. Open the Vault Manager anytime from the chat bar via **`🪄` (Magic Wand) → Open RavenVault** (with a 1-click `ON`/`OFF` toggle pill and full keyboard navigation).
- **🔌 3 Clean Embedding Modes:** Switch anytime in **Advanced: Engine & Prompt** between:
  - **Built-in Local Search (`0` VRAM):** CPU ONNX `Xenova/all-mpnet-base-v2` (default; auto-cached once on first sync).
  - **Keyword Only (`0` Downloads):** Instant SQLite full-text search + title/alias matching + `[[wikilinks]]`, 100% offline.
  - **External Embeddings API (`/v1/embeddings`):** Connect Ollama, `llama.cpp`, `vLLM`, OpenAI, or OpenRouter—reusing your existing SillyTavern API keys server-side from `secrets.json` (never sent to the browser). *(Local ports `5001`, `11434`, `1234`, `8080`, and `5000` are pre-allowed; for other local ports such as vLLM `:8000`, set `ST_VAULT_RAG_ALLOWED_EMBEDDER_ORIGINS=http://127.0.0.1:8000` when starting SillyTavern.)*

---

## 🚀 Installation

### Prerequisites
- **SillyTavern `1.20.0+`** running on **Node.js `v22.5+`** (check with `node -v`—RavenVault uses Node's built-in `node:sqlite`, so no Docker, Python, or C++ build tools are needed).
- Enable Server Plugins in `<SillyTavern>/config.yaml`:
  ```yaml
  enableServerPlugins: true
  ```

### Option A — Native SillyTavern Install *(Recommended — Single URL!)*
1. **Install Server Plugin:** From your **SillyTavern root directory** (the folder containing `server.js`, `plugins.js`, and `config.yaml`):
   ```sh
   cd /path/to/SillyTavern
   node plugins.js install https://github.com/cremefriache/RavenVault.git
   ```
2. **Install UI Extension:** Open SillyTavern → **Extensions → Install extension**, paste this URL, and click **Install**:
   ```text
   https://github.com/cremefriache/RavenVault
   ```
   *(If you install the UI Extension first before installing the Server Plugin, RavenVault automatically shows an interactive 3-step setup walkthrough with copyable commands and a **Check Connection** button.)*
3. **Restart SillyTavern** so the Server Plugin loads, then click **`🪄` (Magic Wand) → Open RavenVault** (or open **Extensions → RavenVault**).

> **Updating later:** Update the UI Extension via SillyTavern's **Extensions → Manage extensions → Update**, then **restart SillyTavern**. If you installed via Option A, SillyTavern auto-updates git-installed server plugins on startup (`enableServerPluginsAutoUpdate: true` by default); if you installed manually or disabled auto-update, run `node plugins.js update` (or re-copy `plugins/RavenVault`) before restarting. If the Server Plugin is ever behind the UI Extension, passive recall keeps working and RavenVault shows an update reminder in its drawer status line.

### First-Time Quick Start *(30 Seconds)*
1. Open **Extensions → RavenVault** (or **`🪄` → Open RavenVault**) and use **Import & Add Lore** to drop in `.md`/`.txt` notes, an Obsidian/Markdown folder, or a SillyTavern Lorebook `.json`.
2. Toggle **Enable RavenVault** **`ON`**.
3. Send a chat message mentioning a character, place, or item from your vault and expand **Last turn:** in the drawer to inspect the exact lore block and token count injected.

### Option B — Manual Clone / Local Copy
```sh
git clone https://github.com/cremefriache/RavenVault.git
cp -R RavenVault /path/to/SillyTavern/plugins/RavenVault
cp -R RavenVault /path/to/SillyTavern/data/default-user/extensions/RavenVault
```
*(Replace `default-user` with your SillyTavern user handle if multi-user accounts are enabled, ensure `enableServerPlugins: true` is in `config.yaml`, and restart SillyTavern.)*

### Option C — Working With an Existing Obsidian / Markdown Vault *(Optional)*
- **Simplest path (zero config):** RavenVault stores managed vaults under `<SillyTavern>/data/<user>/vaults/<vaultId>/`. You can open that folder directly as a vault in Obsidian (or use **Import Markdown Folder** in the UI) and edits sync live in `<350ms`.
- **Advanced (external directory on disk):** To point RavenVault at a folder outside SillyTavern's `data/` directory, start SillyTavern with `ST_VAULT_RAG_EXTERNAL_DIRS` set to the allowed parent folder(s) (separated by `:` on Linux/macOS or `;` on Windows; requires an admin account when `enableUserAccounts: true`):
  ```sh
  ST_VAULT_RAG_EXTERNAL_DIRS="/path/to/MyMarkdownVaults" node server.js
  ```
  Then set `extension_settings.st_vault_rag.externalPath` in your SillyTavern user `settings.json` to the vault directory inside that allowed root (a **Clear** button appears in the drawer whenever an external path override is active).

---

## 📝 Authoring Markdown Notes *(Frontmatter Optional!)*

Plain Markdown files with `# Headings` and `[[Wikilinks]]` work out of the box with **zero YAML frontmatter**—and you never have to edit YAML by hand if you prefer Vault Manager's visual **Edit** mode. Adding optional YAML properties unlocks aliases, summaries, Always-Active (`constant: true` / `always: true` / `pinned: true`) persistent notes, non-destructive `rag: false` drafts, and per-character secret isolation:

```markdown
---
title: "Captain Vane"
type: character
aliases:
  - "Old Iron-Hook"
  - "Harbor-Captain Vane"
tags:
  - tide-wardens
related:
  - "[[Saltspire Customs House]]"
  - "[[Brass Vault Key Alpha]]"
visibility: public
summary: "Commander of the Grand Quay Tide-Wardens; carries Brass Vault Key Alpha."
---
# Captain Vane

Commander of the [[Tide-Wardens]] stationed at [[Saltspire Customs House]].

## Authority & Key Custody
Personally carries [[Brass Vault Key Alpha]] chained inside his coat pocket.
```

<details>
<summary><b>🤫 Hiding Character Secrets (<code>visibility: secret</code> &amp; <code>known_by</code>)</b></summary>

```yaml
---
title: "Brine-Gate Smuggling Tunnel"
type: location
visibility: secret
known_by:
  - "Factor Gellis"
  - "Maren Ashkettle"
---
```
- **1-on-1 Character Mode:** Only surfaces when the active character card matches `known_by` (resolved across titles and `aliases`). When talking to *Captain Vane*, this note is completely invisible to both primary search and 1-hop `[[wikilinks]]`.
- **World Narrator Mode:** Surfaces only when an authorized knower listed in `known_by` is explicitly named in the current turn.
</details>

---

## ⚡ Slash Commands (STscript)

Type these directly in SillyTavern's chat input or wire them into Quick Replies, character greetings, and custom buttons:

| Command | Examples & Description |
| :--- | :--- |
| `/vault-rag-prompt` | `/vault-rag-prompt [scope=all\|global\|character\|group\|chat]` — Preview the formatted lore block for the active chat. |
| `/vault-search` | `/vault-search [vault=saltspire] [scope=all\|global\|character\|group\|chat] return=prompt\|json\|paths budget=450 Who is Old Iron-Hook?` *(alias: `/vault-query`)* — Query active (or explicit) vaults directly from STscript. |
| `/vault-read` | `/vault-read [vault=saltspire\|scope=all\|global\|character\|group\|chat] [heading="..."] [budget=600] [return=prompt\|json] [[Captain Vane]]` — Read a specific page or section heading by title, alias, path, or `[[wikilink]]` (respecting `visibility: secret`). |
| `/vault-neighbors` | `/vault-neighbors [vault=saltspire\|scope=all\|global\|character\|group\|chat] [direction=both\|outgoing\|backlinks] [relation="..."] [limit=25] [return=prompt\|json] [[Captain Vane]]` — Inspect outgoing `[[wikilinks]]` and incoming backlinks for a note. |
| `/vault-sync` | `/vault-sync [vault=saltspire] [force=true]` *(alias: `/vault-ingest`)* — Trigger an incremental or full index sync. |
| `/vault-state` | `/vault-state [true\|false\|on\|off\|toggle]` — Read or toggle whether RavenVault is enabled. |
| `/vault-select` | `/vault-select [scope=character\|group\|chat\|global] [saltspire\|none]` — Read, bind, or clear (`none`) a vault for a scope. |

---

<details>
<summary><b>🛠️ Standalone CLI &amp; Verification Commands (Developers)</b></summary>

```sh
npm run check            # Verify public export SHA-256 manifest & file integrity
npm test                 # Run standalone parser, SQLite FTS5, multi-vault RRF, Lorebook, Server Plugin & MCP tests

# Standalone RavenVault CLI & Read-Only MCP Server:
npm run vault:cli -- sync            --vault /path/to/vault
npm run vault:cli -- query           --vault /path/to/vault --text "Who is Old Iron-Hook?" --mode world_narrator
npm run vault:cli -- import-lorebook --input lorebook.json --vault /path/to/vault
npm run vault:cli -- compile         --input setting.txt --vault /path/to/vault --api http://127.0.0.1:5001/v1
npm run vault:mcp -- --vault /path/to/vault
node /path/to/RavenVault/tools/vault-mcp.mjs --tier global=/path/to/global --tier character=/path/to/char --mode character --char "Captain Vane"
```
</details>

---

## 📄 License & Trademark Notice

Licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)—matching SillyTavern's upstream license for seamless ecosystem compatibility.

<sub>Obsidian is a trademark of Dynalist Inc. RavenVault is an independent, community open-source project and is not affiliated with, endorsed by, or sponsored by Dynalist Inc. or SillyTavern.</sub>
