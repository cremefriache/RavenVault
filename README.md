<div align="center">

<img src="assets/ravenvault-banner.jpg" alt="RavenVault — Passive Markdown Wiki-RAG for SillyTavern" width="100%" />

**Drop in a Markdown folder (compatible with Obsidian vaults), a SillyTavern Lorebook, or a single setting doc—get razor-sharp world recall in `<= 800` tokens (configurable down to `450`) with `0 MB` extra GPU VRAM and zero keyword babysitting.**

[![SillyTavern](https://img.shields.io/badge/SillyTavern-1.20.0%2B-7c3aed?style=flat-square)](https://github.com/SillyTavern/SillyTavern)
[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B%20(node%3Asqlite)-339933?style=flat-square)](https://nodejs.org/)
[![GPU VRAM](https://img.shields.io/badge/Extra%20GPU%20VRAM-0%20MB%20(CPU%20ONNX)-0ea5e9?style=flat-square)](#-how-it-works)
[![Public Wiki Recall](https://img.shields.io/badge/25k%20Public%20Wiki%20Recall-42%2F43%20(98%25)-10b981?style=flat-square)](#-benchmarks-vs-vanilla-data-bank)
[![License](https://img.shields.io/badge/License-AGPL--3.0-f59e0b?style=flat-square)](LICENSE)
[![Discord](https://img.shields.io/badge/Discord-Support%20%26%20Beta-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/AhXhWaRKfM)

[Why Switch?](#-why-switch) · [How It Works](#-how-it-works) · [Benchmarks](#-benchmarks-vs-vanilla-data-bank) · [Installation](#-installation) · [Markdown Notes](#-authoring-markdown-notes-frontmatter-optional) · [Slash Commands](#-slash-commands-stscript) · [Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md) · [Discord](https://discord.gg/AhXhWaRKfM)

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
    RRF --> Out["Grounded Lore Block\n(Default Cap <= 800 Tokens)"]
```

Every Markdown heading (`#` / `##` / `###`)—plus standalone `**Bold Heading**` sections in raw `.txt`/`.md` lore dumps—is indexed with an automatic contextual header (`[Entity: Captain Vane | Type: character | Aliases: Old Iron-Hook | Section: Key Custody]`), eliminating orphan-pronoun chunk bleed.

When you send a message, RavenVault first checks whether the turn is pure small talk (injecting `0` tokens if so) and optionally filters out any `visibility: secret` notes based on your privacy mode (hiding secrets the active character shouldn't know in Character view, or revealing them in World Narrator mode only when an authorized knower is present). Matching turns combine title/alias hits, exact SQLite full-text search (`BM25`), and CPU semantic similarity via weighted **Reciprocal Rank Fusion (RRF)**, then attach short summaries of directly linked `[[Wikilink]]` pages (1-hop neighbors).

For semantic search, RavenVault loads its own isolated CPU embedding model (`Xenova/all-mpnet-base-v2`, `0 MB` GPU VRAM) instead of SillyTavern `1.20.1`'s default local Jina v2 embedder, which loses semantic separation under CPU WASM (**`6.2×` sharper match-vs-noise contrast**). The quantized model auto-downloads once into SillyTavern's `_cache` on your first sync—and gracefully falls back to instant keyword search if you are offline.

---

## 📊 Benchmarks vs. Vanilla Data Bank

### 1. Open Public Wiki Benchmark — *Morrowind: Bloodmoon — Raven Rock* (UESP, `45` Pages · `~25k` Tokens)

To avoid grading ourselves on a private custom vault—and to test strictly apples-to-apples on **both** a raw single-file info dump (`1 Big .md`) **and** a multi-file wiki (`45 .md` files uploaded directly to both engines)—we benchmarked head-to-head inside an isolated **SillyTavern `1.20.1`** instance on **45 pinned public [UESP `Bloodmoon: Raven Rock`](https://en.uesp.net/wiki/Bloodmoon:Raven_Rock) pages** (`~25,000` tokens, zero manual YAML tagging).

Our **No RAG (Baseline)** control proves the local 26B LLM ([**`Goetia-26B-A4B-v1.7`**](https://huggingface.co/Naphula/Goetia-26B-A4B-v1.7), fixed `seed = 42`) cannot coast on memorized *Elder Scrolls* / *Morrowind* lore (**`1 / 8`** on Lore Q&A with `16%` facts; **`2 / 7`** on Everyday Roleplay with `5` hallucinations).

#### A. Raw Single-File Dump (`1 Big .md`, `24,589` Tokens · Zero Manual Tagging)

<div align="center">
<img src="assets/ravenvault-bench-raw-dump.png" alt="Raw Single-File Dump Benchmark — RavenVault Drop-In vs. Stock SillyTavern Data Bank" width="100%" />
</div>

| Arm *(Exact Same 1 Combined `.md`)* | First-Time Import / Open Wait | Per-Turn Lookup (`p95`) | `14`-Query Recall (`43` Facts) | Casual Chitchat Overhead | Avg Lore Tokens | Live 26B Lore Q&A (`8`, Thinking ON) | Live 26B Everyday RP (`7`, Thinking OFF) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **No RAG** *(LLM Memory Baseline)* | — | — | — | `0` tok | `0` tok | `1 / 8` *(16% facts)* | `2 / 7` *(5 hallucinations)* |
| **Stock 1-File** *(Budget-Matched: `600ch × 3`)* | `72.5 s` *(UI frozen)* | `245.6 ms` (`286 ms`) | `3 / 14` full · `60%` (`26/43`) | ❌ `356` tok | `371` tok | *(retrieval parity arm)* | *(retrieval parity arm)* |
| **Stock 1-File** *(Vanilla Default: `2,500ch × 5`)* | `67.5 s` *(UI frozen)* | `214.0 ms` (`255 ms`) | `11 / 14` full · `88%` (`38/43`) | ❌ **`2,854` tok** | `2,982` tok | `6 / 8` *(`18/19` facts · `2,947`t)* | `5 / 7` *(`2,730`t · `11.9 s`)* |
| **RavenVault Drop-In** *(Compact: `<=450` tok)* | `58 ms` *(non-blocking)* | `138.8 ms` | `8 / 14` full · `79%` (`34/43`) | ✅ **`0` tok** | `393` tok | *(compact `4k–8k` mode)* | *(compact `4k–8k` mode)* |
| **RavenVault Drop-In** *(Default: `<=800` tok)* | **`58 ms`** *(`>1,150×` faster)* | **`128.6 ms`** *(`40%` faster)* | **`13 / 14` full · `98%` (`42/43`)** | ✅ **`0` tok** | **`641` tok** *(`4.6×` leaner)* | **`6 / 8`** *(`699`t · `25%` faster)* | **`5 / 7`** *(`668`t · `7.4 s`, `38%` faster)* |

#### B. Multi-File Wiki Vault (`45 .md` Files, `25,082` Tokens · `446` Native `[[Wikilinks]]`)

<div align="center">
<img src="assets/ravenvault-bench-multi-file.png" alt="Multi-File Wiki Vault Benchmark — RavenVault Wiki vs. Stock SillyTavern Data Bank (45 Files)" width="100%" />
</div>

| Arm *(Exact Same `45` `.md` Files)* | First-Time Import / Open Wait | Per-Turn Lookup (`p95`) | `14`-Query Recall (`43` Facts) | Casual Chitchat Overhead | Avg Lore Tokens | Live 26B Lore Q&A (`8`, Thinking ON) | Live 26B Everyday RP (`7`, Thinking OFF) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **No RAG** *(LLM Memory Baseline)* | — | — | — | `0` tok | `0` tok | `1 / 8` *(16% facts)* | `2 / 7` *(5 hallucinations)* |
| **Stock 45-File** *(Budget-Matched: `600ch × 3`)* | `76.3 s` *(UI frozen)* | `372.4 ms` (`415 ms`) | `3 / 14` full · `67%` (`29/43`) | ❌ `356` tok | `384` tok | *(retrieval parity arm)* | *(retrieval parity arm)* |
| **Stock 45-File** *(Vanilla Default: `2,500ch × 5`)* | `83.0 s` *(UI frozen)* | `364.1 ms` *(`+70%` slower!)* | `12 / 14` full · `98%` (`42/43`) | ❌ **`2,417` tok** | `2,380` tok | `5 / 8` *(`16/19` facts · `2,274`t)* | `5 / 7` *(`2,628`t · `8.0 s`)* |
| **RavenVault Wiki** *(Compact: `<=450` tok)* | `79 ms` *(non-blocking)* | `129.8 ms` | `8 / 14` full · `77%` (`33/43`) | ✅ **`0` tok** | `397` tok | *(compact `4k–8k` mode)* | *(compact `4k–8k` mode)* |
| **RavenVault Wiki** *(Default: `<=800` tok)* | **`79 ms`** *(`>1,050×` faster)* | **`129.1 ms`** *(`2.8×` faster)* | **`13 / 14` full · `98%` (`42/43`)** | ✅ **`0` tok** | **`711` tok** *(`3.3×` leaner)* | **`7 / 8` 🏆** *(`741`t · `18%` faster paired)* | **`7 / 7` 🏆** *(`692`t · `7.0 s` · `0` leaks)* |

- **No Weekend Wiki Setup Required:** Dropping the raw `25k`-token single `.md` dump straight into RavenVault already beats Stock Data Bank on retrieval (`98%` vs `88%` fact recall, `13/14` vs `11/14` full-pass queries), matches live 26B accuracy on both tracks using **`4.1–4.6×` fewer tokens**, runs **`40%` faster per lookup**, opens **`>1,150×` faster** (`58 ms` vs `67.5 s` UI freeze), and cuts live LLM turn time by **`25–38%`**.
- **Breaking Stock Data Bank's Multi-File Scaling Wall:** Uploading all `45` separate `.md` pages to Stock Data Bank causes its per-turn query latency to jump **`+70%`** (`214 ms → 364 ms`, scanning 45 separate vector collections), freezes the UI for **`83.0 s`**, still dumps `2,417–3,092` tokens on casual chitchat, and drops to `5/8` and `5/7` live. **RavenVault Wiki** keeps flat **`129 ms`** unified SQLite lookups (**`2.8×` faster**), uses **`3.3×` fewer tokens**, and wins outright on **both** live 26B tracks (**`7 / 8`** Lore Q&A + **`7 / 7`** blind Everyday Roleplay with zero off-topic leaks and zero hallucinations) while unlocking `visibility: secret` / `known_by`, Always-Active pinning, and per-note toggles.

> **Real Turn-1 Chitchat Hijack:** On pure small talk (`"Good morning! Did you sleep alright last night, or did that chill in your shoulder come back?"`), Stock ST Data Bank embedded the opening greeting and dumped **`2,417–3,092` tokens** of unrelated colony bios—forcing off-scene NPCs straight into a quiet morning conversation. **RavenVault** evaluated the user turn cleanly, injected **`0` tokens**, kept the scene intact, and answered dramatically faster.

### 2. Companion Roleplay Suites (Secret Isolation, Trait-Bleed & Implicit Scenes)

Because public wiki articles don't natively include hidden character secrets or zero-proper-noun roleplay cues, we also run two dedicated RP suites inside isolated SillyTavern `1.20.1`:
- **Secret Isolation & Trait-Bleed Suite (`16` pages, `12` probes):** **`12 / 12` (100%)** retrieval (`27/27` facts, `0` secret/noise leaks, `389` avg tok at `<=450` budget, `108.6 ms` query, `<350 ms` live external `.md` edit sync)—vs. Stock Default `7/12` (`5` leaks, `2,627` avg tok) and Budget-Matched `2/12` (`395` tok of greeting-contaminated noise on `"Good morning!"` that caused the 26B model to graft another NPC's brass monocle onto the active character).
- **Implicit Dark-Fantasy Sandbox Suite (`29` pages / `~29k` tokens, `16` zero-proper-noun RP probes):** **`16 / 16` (100%)** retrieval (`49/49` facts, `0` secret leaks across `4` `visibility: secret` notes, `0`-tok chitchat at both `450` and `1,200` budgets), plus **`+12` percentage points** higher world-custom adherence and `0` generic fantasy clichés when using the built-in **Scene-Grounding** wrapper.

<details>
<summary><b>🔬 Benchmark Methodology &amp; Reproducibility Notes</b></summary>

- **Combined 3-World Retrieval Total:** `41 / 42` queries (`98%`) and `118 / 119` target facts (`99.2%`) across `90` Markdown pages (`~60k+` tokens) with `0` secret leaks and `0` chitchat tokens injected.
- **Strict `2 × 2` Apples-to-Apples Setup:** All arms ran inside the same isolated SillyTavern `1.20.1` instance using CPU ONNX `Xenova/all-mpnet-base-v2` (`0 MB` extra GPU VRAM). For the UESP benchmark, the exact same 45 pinned MediaWiki revisions (CC BY-SA 2.5) were materialized as both `1` combined `.md` file (`24,589` tok, fed identically to Stock 1-File and RavenVault Drop-In) and `45` linked `.md` files (`25,082` tok, `446` native UESP `[[wikilinks]]`, zero manual YAML frontmatter, fed identically to Stock 45-File and RavenVault Wiki).
- **Two Live 26B Evaluation Tracks (`seed = 42`):** All live arms ran identically through SillyTavern's chat completion pipeline on [`Goetia-26B-A4B-v1.7.i1-Q5_K_M.gguf`](https://huggingface.co/mradermacher/Goetia-26B-A4B-v1.7-i1-GGUF) (quant of [`Naphula/Goetia-26B-A4B-v1.7`](https://huggingface.co/Naphula/Goetia-26B-A4B-v1.7); `seed = 42`, `temperature = 0.76`, `min_p = 0.06`, `DRY = 0.8`) with exact `extension_prompts` token capture:
  1. **Lore Q&A & Canon Traps (`8` scenes):** `reasoning_effort = medium`, `max_tokens = 1500`, using RavenVault's generic built-in Scene-Grounding wrapper (~`60`-tok framing included in live token averages; zero corpus-specific hints). Live turn-speed comparisons (`25%` faster on 1-File; `18%` faster on paired 45-File scenes) are strictly within-session.
  2. **Everyday Roleplay (`7` blind scenes):** `reasoning_effort = none` (thinking OFF), `max_tokens = 600`, neutral plain RP system prompt with **zero** RAG coaching or anti-hallucination directives—testing natural everyday immersion and susceptibility to off-topic context leaks.
</details>

---

## 🧰 Daily-Driver Features (`v1.4.1`)

- **✨ Clean Daily-Driver Drawer & Guided First Run:**
  - Keeps just 4 everyday controls upfront (**Enable RavenVault**, **Active Vault**, **Open Vault Manager**, and **Sync**) alongside a live active-tier indicator and a **Last turn** retrieval preview.
  - When a vault is empty, a built-in quick-start card lets you drop in notes, folders, or a Lorebook in one click.
  - Organizes optional controls cleanly under collapsible **Character & Chat Overrides**, **Import & Add Lore**, **Retrieval & Privacy**, and **Advanced: Engine & Prompt** sections.
- **📝 3-Mode Note Workbench (`Read` · `Edit` · `Raw .md`):**
  - **Read:** Browse cross-linked wiki pages with clickable `[[Wikilinks]]`, 1-click stub creation for missing links, and incoming **Backlinks**.
  - **Edit:** Manage **Note Properties** (`Title`, `Type`, `Visibility: Secret` + `Known By`, `Aliases`, `Tags`, `Relations`, `Summary`, `Include in RAG`, `Always Active`) with form fields and chips alongside a clean body-only Markdown editor—complete with live section/token counts (`> 320`-tok sub-chunk warning), section jumper, and `[[` wikilink autocomplete. Plain notes stay frontmatter-free unless you add properties, and existing custom YAML fields are preserved losslessly.
  - **Raw .md:** Edit raw Markdown and YAML directly (`Ctrl/Cmd+E` toggles `Read` ↔ `Edit`, `Ctrl/Cmd+S` saves), with automatic malformed-YAML protection and inline unsaved-changes guards.
- **🎨 Native SillyTavern Theme Matching & Responsive Layout:** Automatically adapts to your active SillyTavern dark or light theme, narrow sidebars, desktop popups, and mobile viewports—zero custom CSS tweaking required.
- **🎯 1-Click Scene-Grounding & Minimal Lore Wrapper Presets:** Toggle in **Advanced: Engine & Prompt** between a minimal `{{text}}` wrapper and a tested **Scene-Grounding** canon directive (`+12` percentage points higher setting adherence vs. `{{text}}` in open-ended scene tests) without spending any of your `<= 800`-token default retrieval budget (configurable from `80` to `2,500`, e.g. `450` for tight `4k–8k` contexts).
- **📌 Always-Active (`constant: true` / Blue-Dot) Persistent Notes & Context Gauge:** Pin any note from the Vault Manager in 1 click (or set `constant: true` in YAML—preserved automatically on Lorebook import) so it injects on every turn like a Constant / Blue-Dot Lorebook entry, without shrinking dynamic recall, leaking chitchat noise, or modifying `.md` files on disk. A live gauge tracks pinned tokens against SillyTavern's context window (`maxContext`) and warns if pinned lore grows heavy (`25%–79%`) or risks context blowout (`>= 80%`).
- **🗂️ 3-Tier Auto-Scoped Vaults (`Global` + `Character / Group` + `Chat`):** Bind a dedicated vault to a specific Character Card, Group Chat, or individual Chat layered over an optional Global vault. Multiple active tiers merge seamlessly under one shared `800`-token default retrieval cap—and if the same entry exists in more than one tier, `Chat` takes precedence over `Character/Group`, which takes precedence over `Global`.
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

Plain Markdown files with `# Headings` and `[[Wikilinks]]` work out of the box with **zero YAML frontmatter**—and you never have to edit YAML by hand if you prefer Vault Manager's visual **Edit** mode. Adding optional YAML properties unlocks aliases, summaries, Always-Active (`constant: true` / `always: true` / `pinned: true`) persistent notes, non-destructive `rag: false` drafts, and per-character secret isolation *(illustrated below with a fictional harbour setting)*:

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
| `/vault-search` | `/vault-search [vault=my-world] [scope=all\|global\|character\|group\|chat] return=prompt\|json\|paths budget=800 Who is Old Iron-Hook?` *(alias: `/vault-query`)* — Query active (or explicit) vaults directly from STscript. |
| `/vault-read` | `/vault-read [vault=my-world\|scope=all\|global\|character\|group\|chat] [heading="..."] [budget=600] [return=prompt\|json] [[Captain Vane]]` — Read a specific page or section heading by title, alias, path, or `[[wikilink]]` (respecting `visibility: secret`). |
| `/vault-neighbors` | `/vault-neighbors [vault=my-world\|scope=all\|global\|character\|group\|chat] [direction=both\|outgoing\|backlinks] [relation="..."] [limit=25] [return=prompt\|json] [[Captain Vane]]` — Inspect outgoing `[[wikilinks]]` and incoming backlinks for a note. |
| `/vault-sync` | `/vault-sync [vault=my-world] [force=true]` *(alias: `/vault-ingest`)* — Trigger an incremental or full index sync. |
| `/vault-state` | `/vault-state [true\|false\|on\|off\|toggle]` — Read or toggle whether RavenVault is enabled. |
| `/vault-select` | `/vault-select [scope=character\|group\|chat\|global] [my-world\|none]` — Read, bind, or clear (`none`) a vault for a scope. |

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

<sub>Obsidian is a trademark of Dynalist Inc. The Elder Scrolls, Morrowind, and Bloodmoon are trademarks of ZeniMax Media Inc. / Bethesda Softworks; UESP benchmark references are attributed under <a href="https://creativecommons.org/licenses/by-sa/2.5/">CC BY-SA 2.5</a>. RavenVault is an independent, community open-source project and is not affiliated with, endorsed by, or sponsored by Dynalist Inc., ZeniMax Media Inc., Bethesda Softworks, UESP, or SillyTavern.</sub>
