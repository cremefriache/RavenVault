# Contributing to RavenVault

Thanks for your interest in contributing to **RavenVault**!

## Reporting Issues

Please include your **SillyTavern version**, **Node.js version**, **browser/device**, **RavenVault version** (UI Extension & Server Plugin), and a concise reproduction when reporting an issue. Use synthetic notes and chat data when possible, and remove private chat content, personal vault notes, credentials/API keys, and local network addresses from screenshots or logs before sharing.

## Development Model & Private Dev Repo Access

The public install tree (`RavenVault`) is maintained by a controlled export process from the canonical private development repository (`RavenVault-dev`). Maintainers carry accepted changes into the development tree and regenerate a matching verified publication.

If you want to collaborate on larger features or run the full isolated SillyTavern Playwright and benchmark suites, open an issue on this repository or reach out on [Discord](https://discord.gg/AhXhWaRKfM) to request access to the private development repository.

## Requirements & Running Checks Locally

- **Node.js `v22.5+`** (uses Node's built-in `node:sqlite`)
- **SillyTavern `1.20.0+`** (for manual integration testing)

```sh
npm run check   # Verify public export manifest & file integrity
npm test        # Run standalone parser, SQLite FTS5, multi-vault RRF, Lorebook, Server Plugin & MCP tests
```

## Pull Request Guidelines

1. Include the problem, resulting behavior, and relevant local validation (`npm run check` and `npm test`).
2. Keep changes focused, small, and backwards-compatible with existing Markdown vaults (including Obsidian vaults) and SillyTavern settings—preserving RavenVault's passive/read-only defaults and `visibility: secret` / `known_by` privacy guarantees.
3. Never add bare npm runtime dependencies to `core/`, `server-plugin/`, or root browser scripts—RavenVault runs dependency-free on Node `v22.5+` and SillyTavern `1.20.0+`.
4. All contributions are licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE).

## Support & Community

Please report integration issues here or join the [Discord](https://discord.gg/AhXhWaRKfM) for support, beta testing, and contributor coordination.
