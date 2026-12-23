# RavenVault — Roadmap

Active architectural roadmap for **RavenVault** on SillyTavern `1.20.0+`. *(Completed `v1.0`–`v1.4` core architecture, Structured Note Workbench & Lite Lore IDE, opt-in multi-hop tool-calling & MCP server, benchmarks, and daily-driver feature reference live in [README.md](README.md).)*

---

## Explicit Non-Goals (Deliberately Rejected From Stock ST Vector Storage)

- **No `chat.splice()` or in-place `message.mes` mutation** (breaks chronological history and mutates live message payloads).
- **No manual character-count chunk size / overlap `%` sliders or 16 hardcoded cloud vendor dropdowns.**
- **No shadow `WORLDINFO_FORCE_ACTIVATE` vector index** (made redundant by deterministic 1-click Lorebook -> Markdown Vault conversion).
- **No naive raw scrolled-off chat vectorization (`enabled_chats`) in `v1`:** Retrieving raw old dialogue chunks without swipe/branch lineage or state supersession resurfaces contradicted past states and breaks `v1`'s zero-mid-chat-mutation guarantee; episodic chat memory belongs in `v2` in a separate per-chat DB (never mixed into the Markdown Lore Vault).

---

## `v1.x` — Read-Only Agentic Multi-Hop Retrieval Seam *(Shipped in `v1.4.0`)*

- [x] **Opt-In Multi-Hop Tool-Calling & MCP Loop (`vault_search`, `vault_read_page`, `vault_neighbors`):**
  - Shipped in `v1.4.0`: exposed SQLite-backed `readVaultPageUnified` / `queryVaultNeighborsUnified`, `POST /api/plugins/st-vault-rag/agent/read-page` & `/agent/neighbors`, opt-in SillyTavern `registerFunctionTool` hooks (`#st_vault_rag_agent_tools`), STscript `/vault-read` & `/vault-neighbors`, and the standalone zero-dependency stdio MCP server (`tools/vault-mcp.mjs` / `npm run vault:mcp`) with strict `visibility: secret` / `known_by` and `extractAgentSceneKnowerContext()` anti-spoofing—preserving `v1`'s 100% read-only, swipe-safe guarantee.

---

## `v2` — Dynamic Episodic & Branch-Temporal Memory (Future Exploration)

- [ ] **Strict `4NF` Relational Decomposition (`page_aliases`, `page_tags`, `page_known_by` + `UNIQUE(page_id, section_ord)`):**
  - Replace `v1`'s read-only `aliases_json` / `tags_json` / `known_by_json` arrays on `pages` with indexed `4NF` junction tables so `known_by` epistemic checks, `#tag` filtering, and mid-chat branch mutations run via `O(log N)` SQL `EXISTS(...)` predicates without JSON update anomalies.
- [ ] **Branch-Temporal Quad/Edge Ledger (`edges` + `branches` + `active_swipes`):**
  - Build atop `page_links` and typed `[predicate:: [[Target]]]` properties to pair in-story narrative valid time (`valid_from_tick`, `valid_until_tick`, `story_time_label`) with SillyTavern's native branch/swipe lineage (`chat_metadata.integrity`, `chat_metadata.main_chat`, `mesId`, `swipe_id`) inside a separate per-chat SQLite ledger so swiping or rewinding rolls back superseded facts in `<2ms` with zero LLM calls.
- [ ] **Post-Turn Async Episodic Extractor, Causal Chains & Salience Decay (`GENERATION_ENDED`):**
  - Hook `GENERATION_ENDED` (since ST `1.20.1`'s `StreamingProcessor` skips `MESSAGE_RECEIVED` on streaming swipes) for lightweight background 6-turn window delta extraction (`reasoning_effort: "minimal"`), modeling multi-scene **causal event chains / story-arc progression** and **salience decay** (fading routine minor events over 500+ turn logs while keeping unresolved plot threads retrievable).
- [ ] **Dynamic Epistemic, Room-Presence & False-Belief Ledger (`edge_epistemics`):**
  - Extend static world-canon `visibility: secret` + `known_by` (`core/markdown-parser.mjs`) to live chat events—separating objective world state from per-NPC witnessed events, **group-chat room presence & active bystander scoping**, rumors, and planted lies (`direct_witness` | `present_in_scene` | `told_by` | `false_belief`).
- [ ] **Periodic "Memory Sleep / Consolidation" & Contradiction Pruning:**
  - Reuse `core/doc-compiler.mjs`'s Poka-Yoke-gated LLM-to-Markdown compilation loop for offline/periodic memory consolidation—detecting and pruning contradicted episodic facts, reconciling expired SQLite edges into `## Historical & Superseded State` sections in `.md` pages, and preserving manual `human_authored` edits (staying 100% clean for Git and Obsidian vaults).

