# RavenVault `v2.0.0` — Distribution & 3rd-Party Shipping Bundle

Self-contained distribution artifacts for shipping **RavenVault** (passive `v1` 4-Signal Markdown Wiki-RAG + 4NF relational index + opt-in `v2` branch-temporal episodic memory & Memory Sleep consolidation) to SillyTavern `1.20.0+` (Node `v22.5+`) users:

- `dist/ui-extension/` — Standalone SillyTavern 3rd-party UI Extension (`manifest.json` at root; works under any extension folder name).
- `dist/server-plugin/` — Standalone SillyTavern Server Plugin with `./core/*.mjs` bundled inside (no sibling `../core` copy needed).
- `dist/install.sh` — One-command local installer into an existing SillyTavern checkout.
- `dist/dist-manifest.json` — Deterministic SHA-256 checksums verified by `npm run check:dist`.

---

## Option 1: Local One-Command Install (`install.sh`)

```sh
./dist/install.sh /path/to/SillyTavern --user default-user
```
Then confirm `enableServerPlugins: true` in `<SillyTavern>/config.yaml` and restart SillyTavern.

---

## Option 2: Native SillyTavern Git Install (Publishing Branches for Users)

SillyTavern's browser **Install Extension** dialog expects `manifest.json` at the root of the cloned branch, while `node plugins.js install` clones a Server Plugin into `<SillyTavern>/plugins/`.

You can publish dedicated `extension` and `plugin` branches straight from `dist/` in two commands:

```sh
git subtree split --prefix=dist/ui-extension -b extension
git subtree split --prefix=dist/server-plugin -b plugin
git push origin extension plugin --force-with-lease
```

Once pushed, any SillyTavern user can install with zero manual file copying:
1. **Server Plugin:** `node plugins.js install https://github.com/<owner>/<repo>.git` *(also works straight from `main` via root `package.json` `"main"`!)*
2. **UI Extension:** In SillyTavern -> **Extensions -> Install Extension**, enter `https://github.com/<owner>/<repo>` with branch `extension`.

---

## Option 3: Official `SillyTavern-Content` Listing Checklist

When ready to list in SillyTavern's built-in **Download Extensions & Assets** catalog (`SillyTavern/SillyTavern-Content`):
1. Push the `extension` branch (or a dedicated extension repo containing `dist/ui-extension/*` at root) to public GitHub with an OSI license.
2. Note clearly in the extension description that it requires Node `v22.5+` and the companion `ravenvault` Server Plugin (`enableServerPlugins: true`).
3. Open a small catalog PR adding the extension entry to `extensions.json` in `SillyTavern/SillyTavern-Content`.
