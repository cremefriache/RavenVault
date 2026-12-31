# RavenVault `v2.0.0` — Distribution & 3rd-Party Shipping Bundle

Self-contained distribution artifacts for shipping **RavenVault** (passive `v1` 4-Signal Hybrid RAG + Markdown vaults + 4NF relational index + opt-in `v2` branch-temporal episodic memory & Memory Sleep consolidation) to SillyTavern `1.20.0+` (Node `v22.5+`) users:

- `dist/ui-extension/` — Standalone SillyTavern 3rd-party UI Extension (`manifest.json` at root; works under any extension folder name).
- `dist/server-plugin/` — Standalone SillyTavern Server Plugin with `./core/*.mjs` bundled inside (no sibling `../core` copy needed).
- `dist/install.sh` — One-command local installer into an existing SillyTavern checkout.
- `dist/dist-manifest.json` — Deterministic SHA-256 checksums verified by `npm run check:dist`.

---

## Option 1: Local One-Command Install (`install.sh`)

```sh
bash dist/install.sh /path/to/SillyTavern --user default-user
```
Then confirm `enableServerPlugins: true` in `<SillyTavern>/config.yaml` and restart SillyTavern.

---

## Option 2: Native SillyTavern Git Install (Single-URL Public Export)

RavenVault's public export pipeline (`npm run export:public` / `npm run publish:public`) places `manifest.json` + UI extension assets at the root of `main` alongside root `package.json` (`"main": "server-plugin/index.mjs"`), so SillyTavern users can install both halves from **one repository URL on `main`** with zero separate `extension`/`plugin` branches:

1. **Server Plugin:** `node plugins.js install https://github.com/cremefriache/RavenVault.git`
2. **UI Extension:** In SillyTavern -> **Extensions -> Install Extension**, enter `https://github.com/cremefriache/RavenVault`.
3. **NimoTavern Browser Mode (`nimo` branch):** Built and published via `npm run export:nimo` / `npm run publish:nimo` and installed from `https://github.com/cremefriache/RavenVault/tree/nimo`.

If you prefer publishing split branches directly from this self-contained `dist/` tree instead of the unified public export, `dist/ui-extension/` and `dist/server-plugin/` remain fully self-contained and standalone.

---

## Option 3: Official `SillyTavern-Content` Listing Checklist

When ready to list in SillyTavern's built-in **Download Extensions & Assets** catalog (`SillyTavern/SillyTavern-Content`):
1. Verify `https://github.com/cremefriache/RavenVault` (`main`) is synced via `npm run export:public` with root `manifest.json` and an OSI license (`AGPL-3.0`).
2. Note clearly in the extension description that it requires Node `v22.5+` and the companion `ravenvault` Server Plugin (`enableServerPlugins: true`).
3. Open a small catalog PR adding the extension entry to `extensions.json` in `SillyTavern/SillyTavern-Content`.
