<div align="center">

# 🐦‍⬛ RavenVault
### *Passive Obsidian Markdown Wiki-RAG for SillyTavern*

**Drop in an Obsidian folder, a Lorebook, or a setting doc—get razor-sharp world recall in `<= 450` tokens with `0 MB` extra GPU VRAM and zero keyword babysitting.**

[![SillyTavern](https://img.shields.io/badge/SillyTavern-1.20.0%2B-7c3aed?style=flat-square)](https://github.com/SillyTavern/SillyTavern)
[![Node.js](https://img.shields.io/badge/Node.js-22.5%2B%20(node%3Asqlite)-339933?style=flat-square)](https://nodejs.org/)
[![GPU VRAM](https://img.shields.io/badge/Extra%20GPU%20VRAM-0%20MB%20(CPU%20ONNX)-0ea5e9?style=flat-square)](#how-it-works)
[![Suite A Recall](https://img.shields.io/badge/Suite%20A%20Benchmark-12%2F12%20(100%25)-10b981?style=flat-square)](#benchmarks-vs-vanilla-data-bank)
[![License](https://img.shields.io/badge/License-AGPL--3.0-f59e0b?style=flat-square)](LICENSE)

[Why Switch?](#-why-switch) · [How It Works](#-how-it-works) · [Benchmarks](#-benchmarks-vs-vanilla-data-bank) · [Installation](#-installation) · [Obsidian Note Format](#-authoring-obsidian-notes-frontmatter-optional) · [STscript Commands](#-stscript--slash-commands)

</div>

---

## ✨ Why Switch?

Traditional SillyTavern worldbuilding forces an uncomfortable trade-off:
- **Keyword Lorebooks** demand hours of hand-tuning trigger words, regex keys, recursion depths, and insertion priorities—and the moment you write *"the harbour officer missing two fingers"* instead of `"Captain Vane"`, keyword matching completely whiffs.
- **Vanilla Vector Storage (Data Bank)** catches synonyms, *but* chops files mid-paragraph at blind character counts (`2,500` chars), severs pronouns (`"He keeps the key..."`—*who is "he"?*), misses exact alphanumeric codes like `Form-7B`, and dumps `400–2,600` tokens of greeting-contaminated noise onto casual `"Good morning!"` turns.

**RavenVault** replaces both headaches with a **human-editable Obsidian Markdown folder (`vault/**/*.md`)** backed by a `<15ms` 4-signal hybrid SQLite + CPU ONNX index:

- **100% Passive & Swipe-Safe:** Zero mid-chat state mutations and zero per-turn LLM calls. Swipes, edits, regenerations, and checkpoints stay 100% drift-free.
- **Obsidian-Clean Disk Layout:** Your `.md` files are the sole source of truth. Derived `.sqlite` indexes and `.meta.json` toggles live *outside* your vault so binaries never pollute Obsidian Sync or Git.
- **KV-Cache & Reasoning-Model Safe:** Injects by default at `In-Chat @ Depth 2 (Role: User)`—keeping `messages[0]` 100% KV-cache-stable across turns and preserving `<|channel>thought` / `<think>` blocks on Gemma 4, Qwen3, and strict ChatML templates.

---

## 🧠 How It Works

```mermaid
flowchart LR
    Turn["Latest Chat Turn"] --> Gate{"Chitchat &\nknown_by Gate"}
    Gate -- "Pure Banter" --> Zero["0 Tokens Injected\n(Zero Trait Bleed)"]
    Gate -- "Lore Signal" --> S1["1. Title & Alias Gazetteer"]
    Gate -- "Lore Signal" --> S2["2. SQLite FTS5 BM25\n(Exact Nouns & Codes)"]
    Gate -- "Lore Signal" --> S3["3. CPU ONNX Cosine\n(Contextual Heading Slices)"]
    S1 & S2 & S3 --> RRF["4. Weighted RRF +\n1-Hop [[Wikilink]] Neighbors"]
    RRF --> Out["Grounded Lore Block\n(Hard Cap <= 450 Tokens)"]
```

Every Markdown heading (`#` / `##` / `###`)—plus standalone `**Bold Heading**` sections in raw `.txt`/`.md` lore dumps—is indexed with an automatic contextual header (`[Entity: Captain Vane | Type: character | Aliases: Old Iron-Hook | Section: Key Custody]`), eliminating orphan-pronoun chunk bleed while fixing SillyTavern `1.20.1`'s default Jina v2 WASM ONNX ALiBi cosine collapse (**`6.2×` sharper semantic separation** via isolated `Xenova/all-mpnet-base-v2` on CPU).

---

## 📊 Benchmarks vs. Vanilla Data Bank

Verified head-to-head inside isolated **SillyTavern `1.20.1`** + **`Goetia-26B-A4B`** across a 16-page harbour-city vault:

| Metric | Stock ST Data Bank (`2500×5` Default) | Stock ST Data Bank (`600×3` Budget-Matched) | **RavenVault (`<= 450` Tok Cap)** |
| :--- | :---: | :---: | :---: |
| **12-Probe Suite A Pass Rate** | `7 / 12` (58%) | `2 / 12` (17%) | **`12 / 12` (100%)** |
| **Fact Group Recall** | `27 / 27` (100%) | `17 / 27` (63%) | **`27 / 27` (100%)** |
| **Secret / Noise Leaks** | `5` | `2` | **`0`** |
| **Turn-1 Chitchat Lore Overhead** | `1,947` wasted tok | `395` wasted tok *(caused NPC trait bleed!)* | **`0` tok (Gated cleanly)** |
| **Avg Injected Tokens / Turn** | `2,627` tok | `425` tok | **`391` tok (`6.7×` leaner)** |
| **Browser Query Round-Trip** | `161.4 ms` | `163.3 ms` | **`104.9 ms` (`36%` faster)** |
| **Live `Goetia-26B` Roleplay Grounding** | — | `3 / 4` *(grafted another NPC's monocle!)* | **`4 / 4` (`0` leaks, `311` avg tok)** |

> **Real Trait-Bleed Catch:** On Turn 1 (`"Good morning! Did you sleep alright last night, or did that headache come back?"`), Stock ST Data Bank concatenated the character's greeting into the vector query and dumped `395` tokens of random NPC bios—causing the 26B model to graft *Dockmaster Bren's brass monocle* onto *Captain Vane*. **RavenVault** injected `0` tokens and kept the scene completely clean.

---

## 🧰 Daily-Driver Features (`v1.3.3`)

- **✨ Clean Daily-Driver Drawer & Progressive Disclosure:** Keeps `<= 5` everyday controls upfront (Enable toggle, 3-tier Vault Scopes, **Open Vault Manager**, and **Sync**) with a live active-tier & write-target readout, while tucking technical tuning and import tools into a collapsible **Advanced Settings, Imports & Tuning** section.
- **🛡️ Safe Inline Note & Vault Manager (`Ctrl+S` / `Cmd+S`):** Features a live dirty/saved badge, `Ctrl+S` / `Cmd+S` saving, empty-vault onboarding cards, in-modal 1-click imports, Last Retrieval preview, and inline confirmation guards before deleting notes/vaults or discarding unsaved edits.
- **🎨 Obsidian Archival SmartTheme UI & Container-Responsive Layout:** Built on a unified `--SmartTheme*` `color-mix()` token system, de-boxed two-layer hierarchy, shared Atom → Molecule DOM primitives (`molecules.js`), and CSS `@container` queries so narrow sidebars, desktop popups, and mobile viewports stay crisp in both dark and light themes.
- **🎯 1-Click Scene-Grounding & Minimal Lore Wrapper Presets:** Toggle instantly between a minimal `{{text}}` wrapper and a tested **Scene-Grounding** canon directive (`+12pp` open-ended setting adherence over generic tropes) without eating into your `<= 450`-token retrieval budget.
- **📌 Always-Active (`constant: true` / Blue-Dot) Persistent Notes & Live `maxContext` Blowout Gauge:** Pin any note from the Vault Manager with 1 click (or set `constant: true` in YAML—preserved automatically on Lorebook import) to inject it additively on every turn without starving dynamic recall, leaking dynamic chitchat noise, or mutating `.md` files on disk. A live SillyTavern `maxContext` fuel gauge warns you whenever pinned notes grow heavy (`25%–79%`) or risk context blowout (`>= 80%`).
- **🗂️ 3-Tier Auto-Scoped Vaults (`Global` + `Character / Group` + `Chat`):** Bind world vaults per Character Card, Group Chat, or individual Chat override layered over an optional Global vault. Multiple active tiers fuse through **unified cross-vault RRF under a single shared `450`-token cap** (`Chat > Character/Group > Global` precedence).
- **📚 1-Click ST Lorebook, Multi-File `.txt`/`.pdf`/`.docx` & Folder Onboarding:**
  - **Import Notes & Docs (`0` LLM Calls):** Upload multiple `.md`, `.txt`, `.pdf`, `.docx`, or `.epub` world files at once directly into any vault—indexed locally in milliseconds.
  - **Import Lorebook `.json` or Bound World Info:** Deterministically converts one or more SillyTavern World Info files or embedded `character_book` lore into cross-linked Obsidian `.md` pages in **`<50ms` with `0` LLM calls**.
  - **Import Obsidian Folder (`webkitdirectory`):** Uploads full nested vaults (`.md` and `.txt`) preserving `characters/`, `locations/`, `factions/`, and `items/` subfolders.
  - **Optional One-Time AI Doc-to-Wiki Compiler & 1-Click Two-Note Merger (Poka-Yoke Gated & Multi-Doc Additive):** Uses **SillyTavern's Active API (`generateRaw`)** by default—automatically unlocking once an LLM is connected—or switch to a **Custom OpenAI-Compatible `/v1` Endpoint** (KoboldCpp `:5001/v1`, Ollama `:11434/v1`, LM Studio `:1234/v1`) verified via **Test Compiler** to split messy prose books (or any already-uploaded note via Vault Manager's 1-click **AI Split Open Note to Wiki**, auto-muting the original monolith on completion) into cross-linked wiki pages that **enrich & merge into existing vault notes** across multi-file world dumps—or consolidate any two differently-named vault notes directly in 1 click via **`Merge open note into:` → `AI Merge Into Target`** (auto-adding the folded note's title as an `alias` and muting the duplicate).
- **🤫 Static Character Theory-of-Mind (`visibility: secret` + `known_by`):** Hide spoiler or conspiracy pages from characters who shouldn't know them in 1-on-1 roleplay—filtered in SQL *before* ranking or 1-hop `[[wikilink]]` backlink expansion.
- **🔄 Live `Ctrl+S` Obsidian Save Sync + Magic Wand `Open RavenVault` Shortcut:** Edit notes in Obsidian while SillyTavern is running and changed sections hot-reindex in `<350ms`, or click **`🪄` → Open RavenVault** right from the chat bar (complete with a 1-click `ON`/`OFF` toggle pill and full keyboard accessibility) to browse, edit, create, and mute notes inline.
- **🔌 3 Clean Embedding Modes:** Switch anytime between **Local CPU ONNX (`Xenova/all-mpnet-base-v2`, `0` VRAM)**, **Lexical Only (`0`-Model Instant FTS5 + Gazetteer + Wikilinks)**, and **OpenAI-Compatible `/v1/embeddings`** (Ollama, `llama.cpp`, `vLLM`, OpenAI, OpenRouter—resolved securely via SillyTavern's server-side `secrets.json`).

---

## 🚀 Installation

### Prerequisites
- **SillyTavern `1.20.0+`** running on **Node.js `v22.5+`** (uses Node's built-in `node:sqlite`—no Docker, Python, or native C++ compilation needed).
- Enable Server Plugins in SillyTavern's `config.yaml`:
  ```yaml
  enableServerPlugins: true
  ```

### Option A — Native SillyTavern Install *(Recommended — Single URL!)*
1. **Install Server Plugin:** From your **SillyTavern root directory** (where `server.js` and `plugins.js` live):
   ```sh
   cd /path/to/SillyTavern
   node plugins.js install https://github.com/cremefriache/RavenVault.git
   ```
2. **Install UI Extension:** Open SillyTavern → **Extensions → Install extension**, paste this URL, and click **Install**:
   ```text
   https://github.com/cremefriache/RavenVault
   ```
3. Restart SillyTavern and click **`🪄` (Magic Wand) → Open RavenVault** (or open **Extensions → RavenVault**) to toggle RavenVault **`ON`** and manage your vaults.

### Option B — Manual Clone / Local Copy
```sh
git clone https://github.com/cremefriache/RavenVault.git
cp -R RavenVault /path/to/SillyTavern/plugins/RavenVault
cp -R RavenVault /path/to/SillyTavern/data/default-user/extensions/RavenVault
```

### Option C — Pointing Directly at an Existing External Obsidian Vault *(Optional)*
By default, vaults live under `<SillyTavern>/data/<user>/vaults/<vaultId>/` (which you can open directly as a vault in Obsidian!). To allow external directories on disk:
```sh
ST_VAULT_RAG_EXTERNAL_DIRS="/path/to/MyObsidianVaults" node server.js
```

---

## 📝 Authoring Obsidian Notes *(Frontmatter Optional!)*

Plain Markdown files with `# Headings` and `[[Wikilinks]]` work out of the box with **zero YAML frontmatter**. Adding optional Obsidian Properties unlocks nicknames/aliases, summaries, Always-Active (`constant: true` / `always: true` / `pinned: true`) persistent notes, non-destructive `rag: false` drafts, and character secret isolation:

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
- **World Narrator Mode:** Surfaces only when an authorized knower is explicitly named in the current turn.
</details>

---

## ⚡ STscript & Slash Commands

Full automation parity for Quick Replies, character greetings, and custom UI buttons:

| Command | Examples & Description |
| :--- | :--- |
| `/vault-rag-prompt` | `/vault-rag-prompt [scope=all\|global\|character\|chat]` — Preview the formatted lore block for the active chat. |
| `/vault-search` | `/vault-search return=prompt\|json\|paths budget=450 Who is Old Iron-Hook?` *(alias: `/vault-query`)* — Query active vaults directly from STscript. |
| `/vault-sync` | `/vault-sync [vault=saltspire] [force=true]` *(alias: `/vault-ingest`)* — Trigger an incremental or full index sync. |
| `/vault-state` | `/vault-state [true\|false]` — Get or toggle whether Passive Vault RAG is enabled. |
| `/vault-select` | `/vault-select scope=character\|group\|chat\|global saltspire` — Bind or switch vaults dynamically per scope (`none` to clear). |

---

<details>
<summary><b>🛠️ Standalone CLI &amp; Verification Commands (Developers)</b></summary>

```sh
npm run check            # Verify public export SHA-256 manifest & file integrity
npm test                 # Run standalone parser, SQLite FTS5, multi-vault RRF, Lorebook & Server Plugin tests

# Standalone RavenVault CLI:
npm run vault:cli -- sync            --vault /path/to/vault
npm run vault:cli -- query           --vault /path/to/vault --text "Who is Old Iron-Hook?" --mode world_narrator
npm run vault:cli -- import-lorebook --input lorebook.json --vault /path/to/vault
npm run vault:cli -- compile         --input setting.txt --vault /path/to/vault --api http://127.0.0.1:5011/v1
```
</details>

---

## 📄 License

Licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)—matching SillyTavern's upstream license for seamless ecosystem compatibility.
