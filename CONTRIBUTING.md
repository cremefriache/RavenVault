# Contributing to RavenVault

Thanks for your interest in contributing to **RavenVault**!

## Requirements

- **Node.js `v22.5+`** (uses Node's built-in `node:sqlite`)
- **SillyTavern `1.20.0+`** (for manual integration testing)

## Running Checks Locally

```sh
npm run check   # Verify public export manifest & file integrity
npm test        # Run standalone parser, SQLite FTS5, multi-vault RRF, Lorebook, Server Plugin & UI unit tests
```

## Pull Request Guidelines

1. Keep changes focused, small, and backwards-compatible with existing Obsidian Markdown vaults and SillyTavern settings.
2. Never add bare npm runtime dependencies to `core/`, `server-plugin/`, or root browser scripts—RavenVault runs dependency-free on Node `v22.5+` and SillyTavern `1.20.0+`.
3. Ensure `npm test` passes before opening a pull request.
4. All contributions are licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE).
