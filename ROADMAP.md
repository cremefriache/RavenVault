# RavenVault — Roadmap

Active architectural roadmap for **RavenVault** on SillyTavern `1.20.0+`. *(Completed `v1.0`–`v1.3` core architecture, benchmarks, and daily-driver feature reference live in [README.md](README.md).)*

---

## Explicit Non-Goals (Deliberately Rejected From Stock ST Vector Storage)

- **No `chat.splice()` or in-place `message.mes` mutation** (breaks chronological history and mutates live message payloads).
- **No manual character-count chunk size / overlap `%` sliders or 16 hardcoded cloud vendor dropdowns.**
- **No shadow `WORLDINFO_FORCE_ACTIVATE` vector index** (made redundant by deterministic 1-click Lorebook -> Obsidian Vault conversion).
- **No naive raw scrolled-off chat vectorization (`enabled_chats`) in `v1`:** Retrieving raw old dialogue chunks without swipe/branch lineage or state supersession resurfaces contradicted past states and breaks `v1`'s zero-mid-chat-mutation guarantee; episodic chat memory belongs in `v2` in a separate per-chat DB (never mixed into the Obsidian Lore Vault).

---

## `v2` — Dynamic Episodic & Branch-Temporal Memory (Future Exploration)

- [ ] **Strict `4NF` Relational Decomposition (`page_aliases`, `page_tags`, `page_known_by` + `UNIQUE(page_id, section_ord)`):**
  - Replace `v1`'s read-only `aliases_json` / `tags_json` / `known_by_json` arrays on `pages` with indexed `4NF` junction tables so `known_by` epistemic checks, `#tag` filtering, and mid-chat branch mutations run via `O(log N)` SQL `EXISTS(...)` predicates without JSON update anomalies.
- [ ] **Branch-Temporal Quad/Edge Ledger (`edges` + `branches` + `active_swipes`):**
  - Pair in-story narrative valid time (`valid_from_tick`, `valid_until_tick`, `story_time_label`) with SillyTavern's native branch/swipe lineage (`chat_metadata.integrity`, `chat_metadata.main_chat`, `mesId`, `swipe_id`) inside a separate per-chat SQLite ledger so swiping or rewinding rolls back superseded facts in `<2ms` with zero LLM calls.
- [ ] **Post-Turn Async Delta Extractor (`GENERATION_ENDED`):**
  - Hook `GENERATION_ENDED` (since ST `1.20.1`'s `StreamingProcessor` skips `MESSAGE_RECEIVED` on streaming swipes) for lightweight background 6-turn window delta extraction (`reasoning_effort: "minimal"`).
- [ ] **Dynamic Epistemic & False-Belief Table (`edge_epistemics`):**
  - Separate objective world state from per-NPC witnessed events, rumors, and planted lies (`direct_witness` | `told_by` | `false_belief`).
- [ ] **Periodic "Sleep / Lint Pass" Wiki Recompiler:**
  - Reconcile expired SQLite edges into `## Historical & Superseded State` sections in Obsidian `.md` pages while respecting manual `human_obsidian` edits.
