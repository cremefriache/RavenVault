/**
 * SillyTavern `1.20.1` Server Plugin: `ravenvault` (`/api/plugins/ravenvault/*`).
 *
 * Zero static bare npm imports (safe when symlinked or copied into `<ST>/plugins/ravenvault`).
 * Thin entrypoint preserving `{ PLUGIN_VERSION, PLUGIN_CAPABILITIES, info, init, exit }` and
 * `export default { info, init, exit }` over a module-level singleton runtime context.
 */
import { createPluginContext, PLUGIN_CAPABILITIES } from './context.mjs';
import { createEpisodicService } from './lib/episodic-service.mjs';
import { createVaultService } from './lib/vault-service.mjs';
import { registerCompilerImportRoutes } from './routes/compiler-import.mjs';
import { registerEpisodicConsolidateRoutes } from './routes/episodic-consolidate.mjs';
import { registerEpisodicExtractRoutes } from './routes/episodic-extract.mjs';
import { registerEpisodicLedgerRoutes } from './routes/episodic-ledger.mjs';
import { registerNoteRoutes } from './routes/notes.mjs';
import { registerQueryAgentRoutes } from './routes/query-agent.mjs';
import { registerStatusVaultRoutes } from './routes/status-vaults.mjs';

export const PLUGIN_VERSION = '2.0.0';

export { PLUGIN_CAPABILITIES };

export const info = {
    id: 'ravenvault',
    name: 'RavenVault',
    description: 'RavenVault — Passive 4-Signal Hybrid RAG (Gazetteer + SQLite FTS5 BM25 + Kestrel local WASM embeddings + 1-Hop Wikilinks)',
};

const ctx = createPluginContext({ pluginVersion: PLUGIN_VERSION, pluginInfo: info });
const services = {
    vault: createVaultService(ctx),
    episodic: createEpisodicService(ctx),
};
const registeredRouters = new WeakSet();

export async function init(router) {
    await ctx.prepareForInit();
    if (router && typeof router === 'object' && registeredRouters.has(router)) {
        return;
    }
    registerStatusVaultRoutes(router, ctx, services);
    registerNoteRoutes(router, ctx, services);
    registerQueryAgentRoutes(router, ctx, services);
    registerCompilerImportRoutes(router, ctx, services);
    registerEpisodicLedgerRoutes(router, ctx, services);
    registerEpisodicExtractRoutes(router, ctx, services);
    registerEpisodicConsolidateRoutes(router, ctx, services);
    if (router && typeof router === 'object') {
        registeredRouters.add(router);
    }
}

export async function exit() {
    await ctx.disposeAll();
}

export default { info, init, exit };
