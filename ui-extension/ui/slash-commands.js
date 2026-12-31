/**
 * RavenVault UI: SillyTavern slash command registry (/vault-prompt, /vault-search, /vault-toggle, /vault-episodic, /vault-consolidate, etc.) (Layer 6b).
 */
import {
    extractAgentSceneKnowerContext,
    formatVaultNeighborsPrompt,
    formatVaultReadPagePrompt,
    syncAgentFunctionTools,
} from './agent-tools.js';
import { setMasterEnabled } from './drawer-controller.js';
import {
    refreshScopeControls,
    refreshVaultDropdown,
    resetPausedDrawerEpisodicStatusIfCurrentChat,
    setDrawerEpisodicStatus,
    setDrawerStatusStrip,
    syncConsolidationBusyUi,
    updatePreviewUi,
} from './drawer-sync.js';
import { refreshEpisodicStatusReadout, runMemorySleepConsolidation } from './episodic-controller.js';
import { fetchVaultRagQuery } from './rag-interceptor.js';
import {
    extractChatLineageAndPresence,
    formatPluginHttpError,
    getActiveCharacterAvatar,
    getChatVaultOverride,
    getCurrentEpisodicChatKey,
    getEmbedderPayload,
    getMemorySleepPausedWarning,
    getOptionalCustomMaxPrimarySections,
    getSettings,
    getTargetWriteVaultId,
    hasActiveChatLineage,
    isRavenVaultActiveForContext,
    isRavenVaultDisabledForContext,
    resolveActiveTiers,
    setChatVaultOverride,
} from './settings-tiers.js';
import { getStContext, stBridge } from './st-bridge.js';
import {
    clearConsolidateAbortSignal,
    notifyToast,
    startConsolidateAbortSignal,
    uiState,
} from './state.js';
import {
    ALLOWED_CONSOLIDATION_MODES,
    ALLOWED_NEIGHBOR_DIRECTIONS,
    ALLOWED_RETURN_MODES,
    ALLOWED_SELECT_SCOPES,
    formatInjectedPromptWithTemplate,
    formatMemorySleepCompletion,
    hasModifiedConsolidationPages,
    isAbortError,
    PLUGIN_BASE,
    SAFE_VAULT_ID_RE,
} from './text-utils.js';

export function getSlashCommandTypes() {
    const ctx = stBridge.getContext();
    const argTypes = ctx?.ARGUMENT_TYPE ?? {
        STRING: 'string',
        NUMBER: 'number',
        RANGE: 'range',
        BOOLEAN: 'bool',
    };
    const makeNamedArg = props => {
        if (typeof ctx?.SlashCommandNamedArgument?.fromProps === 'function') {
            return ctx.SlashCommandNamedArgument.fromProps(props);
        }
        return {
            enumList: [],
            typeList: [argTypes.STRING],
            isRequired: false,
            acceptsMultiple: false,
            defaultValue: null,
            ...props,
        };
    };
    const makeUnnamedArg = props => {
        if (typeof ctx?.SlashCommandArgument?.fromProps === 'function') {
            return ctx.SlashCommandArgument.fromProps(props);
        }
        return {
            enumList: [],
            typeList: [argTypes.STRING],
            isRequired: false,
            acceptsMultiple: false,
            defaultValue: null,
            ...props,
        };
    };
    return { argTypes, makeNamedArg, makeUnnamedArg };
}

export function registerSlashCommands() {
    const { argTypes, makeNamedArg, makeUnnamedArg } = getSlashCommandTypes();

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-prompt',
        aliases: ['vault-rag-prompt'],
        helpString: 'Fetch the passive RavenVault (Hybrid RAG) prompt for the current active chat.',
        returns: 'compiled reference lore block (or empty string if gated out)',
        namedArgumentList: [
            makeNamedArg({
                name: 'scope',
                description: 'Optional vault tier scope filter (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
        ],
        callback: async (namedArgs) => {
            try {
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const chat = (stBridge.getContext()?.chat ?? []).filter(m => !m.is_system);
                const res = await fetchVaultRagQuery(chat, { scope: scopeRaw });
                const currentSettings = getSettings();
                const formatted = formatInjectedPromptWithTemplate(
                    res?.injectedPrompt,
                    currentSettings.promptTemplate,
                    stBridge.getContext()?.substituteParams,
                );
                updatePreviewUi(res, formatted);
                return formatted;
            } catch (err) {
                console.error('[RavenVault] /vault-prompt error:', err);
                return '';
            }
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-search',
        aliases: ['vault-query'],
        helpString: 'Search RavenVault notes for a query string and return prompt text, JSON hits, or file paths.',
        returns: 'formatted prompt text, JSON array of hits, or newline-joined note paths',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Explicit vaultId to search instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'scope',
                description: 'Active vault scope filter when vault= is omitted (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
            makeNamedArg({
                name: 'budget',
                description: 'Max token budget for returned lore.',
                typeList: [argTypes.NUMBER],
            }),
            makeNamedArg({
                name: 'return',
                description: 'Output format: prompt, json, or paths.',
                typeList: [argTypes.STRING],
                defaultValue: 'prompt',
                enumList: ['prompt', 'json', 'paths'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Query text to search in the vault.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const rawReturn = String(namedArgs?.return ?? 'prompt').trim().toLowerCase() || 'prompt';
            const returnMode = ALLOWED_RETURN_MODES.has(rawReturn) ? rawReturn : 'prompt';
            const emptyResult = () => (returnMode === 'json' ? '[]' : '');

            try {
                const queryStr = (Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '')).trim();
                if (!queryStr) {
                    return emptyResult();
                }

                const settings = getSettings();
                const context = stBridge.getContext();
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const parsedBudget = Number(namedArgs?.budget);
                const tokenBudget = Number.isFinite(parsedBudget) && parsedBudget > 0
                    ? Math.min(2500, Math.max(1, Math.floor(parsedBudget)))
                    : settings.tokenBudget;

                let requestBody;
                if (hasExplicitVault) {
                    requestBody = {
                        vaultId: explicitVault,
                        externalPath: '',
                        ...getEmbedderPayload(settings),
                        queryText: queryStr,
                        latestTurnText: queryStr,
                        priorContextText: '',
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        tokenBudget,
                        ...(getOptionalCustomMaxPrimarySections(settings) !== undefined
                            ? { maxPrimarySections: getOptionalCustomMaxPrimarySections(settings) }
                            : {}),
                        expandHops: settings.expandHops ? 1 : 0,
                    };
                } else {
                    let tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0 && uiState.hasFetchedVaultList && uiState.cachedVaultList.length === 0 && uiState.serverPluginAvailable) {
                        await refreshVaultDropdown({ preserveStatus: true });
                        tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    }
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? settings.externalPath : '',
                        ...getEmbedderPayload(settings),
                        queryText: queryStr,
                        latestTurnText: queryStr,
                        priorContextText: '',
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        tokenBudget,
                        ...(getOptionalCustomMaxPrimarySections(settings) !== undefined
                            ? { maxPrimarySections: getOptionalCustomMaxPrimarySections(settings) }
                            : {}),
                        expandHops: settings.expandHops ? 1 : 0,
                    };
                }

                const resp = await fetch(`${PLUGIN_BASE}/query`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: JSON.stringify(requestBody),
                });
                if (!resp.ok) {
                    throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                }
                const res = await resp.json();
                const hits = Array.isArray(res?.hits) ? res.hits : [];

                if (returnMode === 'json') {
                    return JSON.stringify(hits);
                }
                if (returnMode === 'paths') {
                    const uniquePaths = [...new Set(hits.map(h => h?.relPath).filter(Boolean))];
                    return uniquePaths.join('\n');
                }
                return formatInjectedPromptWithTemplate(
                    res?.injectedPrompt,
                    settings.promptTemplate,
                    context?.substituteParams,
                );
            } catch (err) {
                console.error('[RavenVault] /vault-search error:', err);
                return emptyResult();
            }
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-sync',
        aliases: ['vault-ingest'],
        helpString: 'Sync active Markdown Vault(s) (or a specific vault) and re-index changed Markdown notes.',
        returns: 'JSON summary of sync results',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Specific vaultId to sync instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'force',
                description: 'Force full re-index regardless of file timestamps.',
                typeList: [argTypes.BOOLEAN],
                defaultValue: 'false',
                enumList: ['true', 'false'],
            }),
        ],
        callback: async (namedArgs) => {
            try {
                const settings = getSettings();
                const context = stBridge.getContext();
                const embedPayload = getEmbedderPayload(settings);
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const forceStr = String(namedArgs?.force ?? 'false').trim().toLowerCase();
                const force = forceStr === 'true' || forceStr === '1' || forceStr === 'yes' || forceStr === 'on';

                let targets;
                if (hasExplicitVault) {
                    targets = [{ vaultId: explicitVault, externalPath: '' }];
                } else {
                    const tiers = resolveActiveTiers(context);
                    if (tiers.length > 0) {
                        targets = tiers.map(t => ({
                            vaultId: t.vaultId,
                            externalPath: t.externalPath ?? '',
                        }));
                    } else {
                        targets = [{
                            vaultId: getTargetWriteVaultId(context),
                            externalPath: settings.externalPath || '',
                        }];
                    }
                }

                const results = [];
                for (const target of targets) {
                    const resp = await fetch(`${PLUGIN_BASE}/sync`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: target.vaultId,
                            externalPath: target.externalPath,
                            force,
                            ...embedPayload,
                        }),
                    });
                    if (!resp.ok) {
                        const errText = await resp.text().catch(() => '');
                        throw new Error(`HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
                    }
                    const data = await resp.json();
                    if (!data?.ok) {
                        throw new Error(data?.error || 'Sync failed');
                    }
                    results.push({
                        vaultId: data.vaultId ?? target.vaultId,
                        sync: data.sync ?? null,
                    });
                }

                await refreshVaultDropdown({ preserveStatus: results.length > 0 });
                if (results.length > 0) {
                    const syncSummary = (results.length === 1 && results[0].sync)
                        ? `Synced '${results[0].vaultId}': ${results[0].sync.pageCount} pages, ${results[0].sync.sectionCount} sections, ${results[0].sync.linkCount} links (${results[0].sync.syncMs}ms)`
                        : `Synced ${results.length} vault(s): ${results.map(r => r.vaultId).join(', ')}`;
                    if (uiState.serverPluginOutdated && uiState.serverPluginOutdatedMessage) {
                        setDrawerStatusStrip(`${syncSummary} \u00B7 ${uiState.serverPluginOutdatedMessage}`, 'warning');
                    } else {
                        setDrawerStatusStrip(syncSummary, 'success');
                    }
                }

                return JSON.stringify({
                    ok: true,
                    vaultId: results[0]?.vaultId ?? '',
                    vaultIds: results.map(r => r.vaultId),
                    sync: results[0]?.sync ?? null,
                    results,
                });
            } catch (err) {
                console.error('[RavenVault] /vault-sync error:', err);
                setDrawerStatusStrip(`Sync failed: ${err.message}`, 'error');
                return JSON.stringify({
                    ok: false,
                    error: err.message,
                    vaultId: '',
                    vaultIds: [],
                    sync: null,
                    results: [],
                });
            }
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-state',
        helpString: 'Get or set whether RavenVault is enabled (true, false, on, off, toggle).',
        returns: 'true or false',
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Optional state (true, false, on, off, toggle). Omit to read current state.',
                typeList: [argTypes.STRING],
                isRequired: false,
                enumList: ['true', 'false', 'on', 'off', 'toggle'],
            }),
        ],
        callback: async (_namedArgs, unnamedArgs) => {
            const settings = getSettings();
            const raw = (Array.isArray(unnamedArgs)
                ? String(unnamedArgs[0] ?? '')
                : String(unnamedArgs ?? '')).trim().toLowerCase();

            if (!raw) {
                return settings.enabled ? 'true' : 'false';
            }

            let nextEnabled;
            if (raw === 'true' || raw === 'on' || raw === '1' || raw === 'yes' || raw === 'enable' || raw === 'enabled') {
                nextEnabled = true;
            } else if (raw === 'false' || raw === 'off' || raw === '0' || raw === 'no' || raw === 'disable' || raw === 'disabled') {
                nextEnabled = false;
            } else if (raw === 'toggle') {
                nextEnabled = !settings.enabled;
            } else {
                const msg = `Invalid /vault-state value '${raw}'. Expected true, false, on, off, or toggle.`;
                console.warn('[RavenVault]', msg);
                notifyToast('warning', msg);
                return settings.enabled ? 'true' : 'false';
            }

            setMasterEnabled(nextEnabled);
            return nextEnabled ? 'true' : 'false';
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-select',
        helpString: 'Get or set the active Vault ID binding for a scope (global, character, group, chat).',
        returns: 'active bound vault ID (or comma-joined IDs / none)',
        namedArgumentList: [
            makeNamedArg({
                name: 'scope',
                description: 'Binding scope (global, character, group, chat).',
                typeList: [argTypes.STRING],
                isRequired: false,
                enumList: ['global', 'character', 'group', 'chat'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Vault ID to bind, or "none" to clear. Omit to read current binding.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const settings = getSettings();
            const context = stBridge.getContext();
            const rawScope = String(namedArgs?.scope ?? '').trim().toLowerCase();
            const rawVault = (Array.isArray(unnamedArgs)
                ? String(unnamedArgs[0] ?? '')
                : String(unnamedArgs ?? '')).trim();

            const getScopeVault = scopeName => {
                if (scopeName === 'global') {
                    return String(settings.globalVaultId ?? '').trim() || 'none';
                }
                if (scopeName === 'character') {
                    const avatar = getActiveCharacterAvatar(context);
                    return avatar ? (String(settings.characterVaults?.[avatar] ?? '').trim() || 'none') : 'none';
                }
                if (scopeName === 'group') {
                    const gid = context?.groupId ? String(context.groupId) : '';
                    return gid ? (String(settings.groupVaults?.[gid] ?? '').trim() || 'none') : 'none';
                }
                if (scopeName === 'chat') {
                    return context?.chatMetadata
                        ? (getChatVaultOverride(context) || 'none')
                        : 'none';
                }
                return 'none';
            };

            if (rawScope && !ALLOWED_SELECT_SCOPES.has(rawScope)) {
                const msg = `Invalid /vault-select scope '${rawScope}'. Expected global, character, group, or chat.`;
                console.warn('[RavenVault]', msg);
                notifyToast('warning', msg);
                return 'none';
            }

            if (!rawVault) {
                if (rawScope) {
                    return getScopeVault(rawScope);
                }
                const tiers = resolveActiveTiers(context);
                return tiers.length > 0 ? tiers.map(t => t.vaultId).join(',') : 'none';
            }

            if (rawVault !== 'none' && !SAFE_VAULT_ID_RE.test(rawVault)) {
                const msg = `Invalid vaultId '${rawVault}'. Use 1-64 alphanumeric, underscore, or hyphen characters (or 'none').`;
                console.warn('[RavenVault]', msg);
                notifyToast('warning', msg);
                return rawScope ? getScopeVault(rawScope) : 'none';
            }

            let targetScope = rawScope;
            if (!targetScope) {
                if (context?.groupId) {
                    targetScope = 'group';
                } else if (getActiveCharacterAvatar(context)) {
                    targetScope = 'character';
                } else {
                    targetScope = 'global';
                }
            }

            if (targetScope === 'character') {
                const avatar = getActiveCharacterAvatar(context);
                if (!avatar) {
                    const msg = 'Cannot bind character vault: no active 1-on-1 character selected.';
                    console.warn('[RavenVault]', msg);
                    notifyToast('warning', msg);
                    return 'none';
                }
                if (rawVault === 'none') {
                    delete settings.characterVaults[avatar];
                } else {
                    settings.characterVaults[avatar] = rawVault;
                }
                stBridge.saveSettingsDebounced();
            } else if (targetScope === 'group') {
                if (!context?.groupId) {
                    const msg = 'Cannot bind group vault: no active group chat.';
                    console.warn('[RavenVault]', msg);
                    notifyToast('warning', msg);
                    return 'none';
                }
                const gid = String(context.groupId);
                if (rawVault === 'none') {
                    delete settings.groupVaults[gid];
                } else {
                    settings.groupVaults[gid] = rawVault;
                }
                stBridge.saveSettingsDebounced();
            } else if (targetScope === 'chat') {
                if (!context?.chatMetadata) {
                    const msg = 'Cannot bind chat vault: no active chat metadata.';
                    console.warn('[RavenVault]', msg);
                    notifyToast('warning', msg);
                    return 'none';
                }
                setChatVaultOverride(context, rawVault);
                if (typeof context.saveMetadata === 'function') {
                    await context.saveMetadata();
                }
            } else {
                settings.globalVaultId = rawVault;
                settings.vaultId = rawVault;
                stBridge.saveSettingsDebounced();
            }

            if (rawVault !== 'none' && uiState.hasFetchedVaultList && !uiState.cachedVaultList.includes(rawVault) && uiState.serverPluginAvailable) {
                await refreshVaultDropdown({ preserveStatus: true });
            }
            refreshScopeControls(context);
            return getScopeVault(targetScope);
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-read',
        helpString: 'Read a RavenVault page (or one section heading) by title, alias, path, or [[wikilink]].',
        returns: 'formatted page Markdown or JSON result (or empty string if not found)',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Explicit vaultId to read from instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'scope',
                description: 'Active vault scope filter when vault= is omitted (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
            makeNamedArg({
                name: 'heading',
                description: 'Optional section heading filter.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'budget',
                description: 'Max token budget for returned page sections (80-2500).',
                typeList: [argTypes.NUMBER],
            }),
            makeNamedArg({
                name: 'return',
                description: 'Output format: prompt or json.',
                typeList: [argTypes.STRING],
                defaultValue: 'prompt',
                enumList: ['prompt', 'json'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Page title, alias, relative path, or [[wikilink]] to read.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const rawReturn = String(namedArgs?.return ?? 'prompt').trim().toLowerCase() || 'prompt';
            const returnMode = rawReturn === 'json' ? 'json' : 'prompt';
            const emptyResult = () => (returnMode === 'json' ? JSON.stringify({ ok: true, found: false }) : '');

            try {
                const target = (Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '')).trim();
                if (!target) {
                    return emptyResult();
                }

                const settings = getSettings();
                const context = getStContext();
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const heading = String(namedArgs?.heading ?? '').trim();
                const parsedBudget = Number(namedArgs?.budget);
                const tokenBudget = Number.isFinite(parsedBudget) && parsedBudget > 0
                    ? Math.min(2500, Math.max(80, Math.floor(parsedBudget)))
                    : undefined;

                let requestBody;
                if (hasExplicitVault) {
                    requestBody = {
                        vaultId: explicitVault,
                        externalPath: '',
                        target,
                        ...(heading ? { heading } : {}),
                        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                } else {
                    let tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0 && uiState.hasFetchedVaultList && uiState.cachedVaultList.length === 0 && uiState.serverPluginAvailable) {
                        await refreshVaultDropdown({ preserveStatus: true });
                        tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    }
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? settings.externalPath : '',
                        target,
                        ...(heading ? { heading } : {}),
                        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                }

                if (uiState.hasCompletedStatusCheck && !uiState.serverPluginAvailable) {
                    const missingMsg = formatPluginHttpError(404, '', { endpoint: '/status', pluginConnected: false });
                    notifyToast('warning', missingMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: missingMsg })
                        : '';
                }
                if (uiState.hasCompletedStatusCheck && uiState.serverPluginAvailable && !uiState.serverPluginCapabilities.agentTools) {
                    const outdatedMsg = uiState.serverPluginOutdatedMessage
                        || "Server Plugin update needed for /vault-read. Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
                    notifyToast('warning', outdatedMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: outdatedMsg })
                        : '';
                }

                const resp = await fetch(`${PLUGIN_BASE}/agent/read-page`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: JSON.stringify(requestBody),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    if (resp.status === 404) {
                        const msg = formatPluginHttpError(resp.status, rawText, {
                            endpoint: '/agent/read-page',
                            pluginConnected: uiState.serverPluginAvailable,
                        });
                        if (uiState.serverPluginAvailable) {
                            uiState.serverPluginCapabilities.agentTools = false;
                            syncAgentFunctionTools();
                            void refreshVaultDropdown();
                        }
                        notifyToast('warning', msg);
                        return returnMode === 'json'
                            ? JSON.stringify({ ok: false, found: false, error: msg })
                            : '';
                    }
                    throw new Error(`HTTP ${resp.status}: ${rawText}`);
                }
                const res = await resp.json();
                if (returnMode === 'json') {
                    return JSON.stringify(res);
                }
                if (!res?.found) {
                    return '';
                }
                return formatVaultReadPagePrompt(res);
            } catch (err) {
                console.error('[RavenVault] /vault-read error:', err);
                return emptyResult();
            }
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-neighbors',
        helpString: 'Inspect outgoing [[wikilinks]] and incoming backlinks for a RavenVault page.',
        returns: 'formatted graph neighbors summary or JSON result (or empty string if not found)',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Explicit vaultId to inspect instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'scope',
                description: 'Active vault scope filter when vault= is omitted (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
            makeNamedArg({
                name: 'direction',
                description: 'Link direction filter: both, outgoing, or backlinks.',
                typeList: [argTypes.STRING],
                defaultValue: 'both',
                enumList: ['both', 'outgoing', 'backlinks'],
            }),
            makeNamedArg({
                name: 'relation',
                description: 'Optional relationship predicate filter.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'limit',
                description: 'Max number of links returned per direction (1-100).',
                typeList: [argTypes.NUMBER],
            }),
            makeNamedArg({
                name: 'return',
                description: 'Output format: prompt or json.',
                typeList: [argTypes.STRING],
                defaultValue: 'prompt',
                enumList: ['prompt', 'json'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Page title, alias, relative path, or [[wikilink]] to inspect.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const rawReturn = String(namedArgs?.return ?? 'prompt').trim().toLowerCase() || 'prompt';
            const returnMode = rawReturn === 'json' ? 'json' : 'prompt';
            const emptyResult = () => (returnMode === 'json' ? JSON.stringify({ ok: true, found: false }) : '');

            try {
                const target = (Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '')).trim();
                if (!target) {
                    return emptyResult();
                }

                const settings = getSettings();
                const context = getStContext();
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const dirRaw = String(namedArgs?.direction ?? 'both').trim().toLowerCase() || 'both';
                const normalizedDir = dirRaw === 'incoming' ? 'backlinks' : dirRaw;
                const direction = ALLOWED_NEIGHBOR_DIRECTIONS.has(normalizedDir) ? normalizedDir : 'both';
                const relationType = String(namedArgs?.relation ?? '').trim();
                const parsedLimit = Number(namedArgs?.limit);
                const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
                    ? Math.min(100, Math.max(1, Math.floor(parsedLimit)))
                    : undefined;

                let requestBody;
                if (hasExplicitVault) {
                    requestBody = {
                        vaultId: explicitVault,
                        externalPath: '',
                        target,
                        direction,
                        ...(relationType ? { relationType } : {}),
                        ...(limit !== undefined ? { limit } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                } else {
                    let tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0 && uiState.hasFetchedVaultList && uiState.cachedVaultList.length === 0 && uiState.serverPluginAvailable) {
                        await refreshVaultDropdown({ preserveStatus: true });
                        tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    }
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? settings.externalPath : '',
                        target,
                        direction,
                        ...(relationType ? { relationType } : {}),
                        ...(limit !== undefined ? { limit } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                }

                if (uiState.hasCompletedStatusCheck && !uiState.serverPluginAvailable) {
                    const missingMsg = formatPluginHttpError(404, '', { endpoint: '/status', pluginConnected: false });
                    notifyToast('warning', missingMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: missingMsg })
                        : '';
                }
                if (uiState.hasCompletedStatusCheck && uiState.serverPluginAvailable && !uiState.serverPluginCapabilities.agentTools) {
                    const outdatedMsg = uiState.serverPluginOutdatedMessage
                        || "Server Plugin update needed for /vault-neighbors. Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
                    notifyToast('warning', outdatedMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: outdatedMsg })
                        : '';
                }

                const resp = await fetch(`${PLUGIN_BASE}/agent/neighbors`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: JSON.stringify(requestBody),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    if (resp.status === 404) {
                        const msg = formatPluginHttpError(resp.status, rawText, {
                            endpoint: '/agent/neighbors',
                            pluginConnected: uiState.serverPluginAvailable,
                        });
                        if (uiState.serverPluginAvailable) {
                            uiState.serverPluginCapabilities.agentTools = false;
                            syncAgentFunctionTools();
                            void refreshVaultDropdown();
                        }
                        notifyToast('warning', msg);
                        return returnMode === 'json'
                            ? JSON.stringify({ ok: false, found: false, error: msg })
                            : '';
                    }
                    throw new Error(`HTTP ${resp.status}: ${rawText}`);
                }
                const res = await resp.json();
                if (returnMode === 'json') {
                    return JSON.stringify(res);
                }
                if (!res?.found) {
                    return '';
                }
                return formatVaultNeighborsPrompt(res);
            } catch (err) {
                console.error('[RavenVault] /vault-neighbors error:', err);
                return emptyResult();
            }
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-episodic-status',
        helpString: 'Return JSON statistics for the current chat branch episodic memory ledger.',
        returns: 'JSON summary of active facts, open threads, superseded edges, and story arcs',
        callback: async () => {
            const settings = getSettings();
            try {
                const context = getStContext();
                if (isRavenVaultDisabledForContext(context, settings)) {
                    return JSON.stringify({
                        ok: false,
                        enabled: Boolean(settings.enableEpisodicMemory),
                        disabledForCharacter: true,
                        error: 'RavenVault is turned off for this character.',
                    });
                }
                const lineage = extractChatLineageAndPresence(context);
                if (!hasActiveChatLineage(lineage)) {
                    return JSON.stringify({
                        ok: false,
                        enabled: Boolean(settings.enableEpisodicMemory),
                        error: 'No active chat open.',
                    });
                }
                const resp = await fetch(`${PLUGIN_BASE}/episodic/inspect`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: JSON.stringify({
                        scopeKey: lineage.scopeKey,
                        mainChat: lineage.mainChat,
                        chatId: lineage.chatId,
                        chatIntegrity: lineage.chatIntegrity,
                        chatName: lineage.chatName,
                        headMesId: lineage.headMesId,
                        activeSwipes: lineage.activeSwipes,
                        currentTick: lineage.currentTick,
                        includeCausalChains: false,
                    }),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, rawText, {
                        endpoint: '/episodic/inspect',
                        pluginConnected: uiState.serverPluginAvailable,
                    }));
                }
                const data = await resp.json();
                return JSON.stringify({
                    ok: Boolean(data?.ok ?? true),
                    enabled: Boolean(settings.enableEpisodicMemory),
                    branchId: data?.branchId ?? '',
                    stats: data?.stats ?? null,
                    activeEdgeCount: Array.isArray(data?.activeEdges) ? data.activeEdges.length : 0,
                    supersededEdgeCount: Array.isArray(data?.supersededEdges) ? data.supersededEdges.length : 0,
                    storyArcCount: Array.isArray(data?.storyArcs) ? data.storyArcs.length : 0,
                });
            } catch (err) {
                console.error('[RavenVault] /vault-episodic-status error:', err);
                return JSON.stringify({
                    ok: false,
                    enabled: Boolean(settings.enableEpisodicMemory),
                    error: err?.message || 'Unknown error',
                });
            }
        },
    }));

    stBridge.SlashCommandParser.addCommandObject(stBridge.SlashCommand.fromProps({
        name: 'vault-consolidate',
        helpString: 'Run Memory Sleep to prune contradictions in the active chat\'s episodic ledger (Markdown vaults remain read-only).',
        returns: 'JSON summary of pruned contradictions in the active chat ledger',
        namedArgumentList: [
            makeNamedArg({
                name: 'dryrun',
                description: 'Preview contradiction pruning without mutating the chat ledger (true or false).',
                typeList: [argTypes.BOOLEAN],
                defaultValue: 'false',
                enumList: ['true', 'false'],
            }),
            makeNamedArg({
                name: 'mode',
                description: 'Memory Sleep mode: deterministic (no AI calls) or llm (AI contradiction audit).',
                typeList: [argTypes.STRING],
                enumList: ['deterministic', 'llm'],
            }),
            makeNamedArg({
                name: 'vault',
                description: 'Reserved compatibility flag (v2.0 Memory Sleep operates strictly on the per-chat ledger and never modifies Markdown vaults).',
                typeList: [argTypes.STRING],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Optional positional arguments (e.g. dryrun, true, false, deterministic, llm).',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            try {
                const settings = getSettings();
                const parseBool = (val) => {
                    const s = String(val ?? '').trim().toLowerCase();
                    if (s === 'true' || s === '1' || s === 'yes' || s === 'on' || s === 'dryrun' || s === 'dry-run' || s === 'dry_run') return true;
                    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
                    return null;
                };

                let dryRun = parseBool(namedArgs?.dryrun);
                let mode = String(namedArgs?.mode ?? '').trim().toLowerCase();
                if (!ALLOWED_CONSOLIDATION_MODES.has(mode)) {
                    mode = '';
                }

                const rawPositional = Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '');
                const tokens = rawPositional.trim().split(/\s+/).filter(Boolean);
                for (const token of tokens) {
                    const lower = token.toLowerCase();
                    if (lower.startsWith('dryrun=') || lower.startsWith('dry-run=') || lower.startsWith('dry_run=')) {
                        const parsed = parseBool(lower.split('=').slice(1).join('='));
                        if (parsed !== null) dryRun = parsed;
                        continue;
                    }
                    if (lower.startsWith('mode=')) {
                        const candidate = lower.split('=').slice(1).join('=').trim();
                        if (ALLOWED_CONSOLIDATION_MODES.has(candidate)) mode = candidate;
                        continue;
                    }
                    if (!mode && ALLOWED_CONSOLIDATION_MODES.has(lower)) {
                        mode = lower;
                        continue;
                    }
                    if (dryRun === null) {
                        const parsed = parseBool(lower);
                        if (parsed !== null) dryRun = parsed;
                    }
                }

                const effectiveDryRun = dryRun === true;
                const effectiveMode = ALLOWED_CONSOLIDATION_MODES.has(mode)
                    ? mode
                    : settings.episodicConsolidationMode;
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const targetVaultId = (explicitVault && explicitVault !== 'none')
                    ? explicitVault
                    : null;

                if (uiState.isConsolidationRunning) {
                    return JSON.stringify({
                        ok: false,
                        error: 'Memory Sleep is already running.',
                    });
                }

                const entryWarn = getMemorySleepPausedWarning(settings);
                if (entryWarn) {
                    setDrawerEpisodicStatus(entryWarn, 'warning');
                    notifyToast('warning', entryWarn);
                    return JSON.stringify({
                        ok: false,
                        skipped: true,
                        error: entryWarn,
                    });
                }

                const expectedChatKey = getCurrentEpisodicChatKey();
                const isStillTargetChat = () => {
                    const s = getSettings();
                    return Boolean(
                        !uiState.extensionDisabled
                        && isRavenVaultActiveForContext(getStContext(), s)
                        && s.enableEpisodicMemory
                        && (!expectedChatKey || getCurrentEpisodicChatKey() === expectedChatKey),
                    );
                };
                const signal = startConsolidateAbortSignal();
                uiState.isConsolidationRunning = true;
                uiState.episodicStatusRequestSeq += 1;
                syncConsolidationBusyUi(true, effectiveDryRun ? 'Previewing Memory Sleep...' : 'Running Memory Sleep...');
                try {
                    const data = await runMemorySleepConsolidation({
                        mode: effectiveMode,
                        dryRun: effectiveDryRun,
                        vaultId: targetVaultId,
                        onProgress: (msg) => {
                            if (isStillTargetChat()) syncConsolidationBusyUi(true, msg);
                        },
                        setStatus: (msg, state) => {
                            if (isStillTargetChat()) setDrawerEpisodicStatus(msg, state);
                        },
                        signal,
                    });

                    const sameChatNow = isStillTargetChat();
                    if (!sameChatNow) {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    }
                    if (!data || data.ok === false || data.skipped) {
                        return JSON.stringify(data || { ok: false, error: 'Memory Sleep cancelled.' });
                    }
                    const { message: doneMsg, tone: doneTone } = formatMemorySleepCompletion(data, {
                        dryRun: effectiveDryRun,
                    });
                    if (sameChatNow) {
                        setDrawerEpisodicStatus(doneMsg, doneTone);
                        void refreshEpisodicStatusReadout(getStContext(), {
                            skipPendingBatchRecovery: true,
                            preserveStatusText: doneMsg,
                            preserveStatusState: doneTone,
                        });
                    }
                    const updatedFiles = Array.isArray(data?.updatedFiles)
                        ? data.updatedFiles
                        : (Array.isArray(data?.consolidatedPages) ? data.consolidatedPages : []);
                    if (!effectiveDryRun && hasModifiedConsolidationPages(data)) {
                        if (sameChatNow && typeof uiState.activeModalConsolidationSync === 'function') {
                            await uiState.activeModalConsolidationSync({ updatedFiles });
                        } else {
                            await refreshVaultDropdown();
                        }
                    }
                    if (sameChatNow && typeof uiState.activeModalEpisodicRefresh === 'function') {
                        void uiState.activeModalEpisodicRefresh();
                    }
                    return JSON.stringify(data);
                } catch (err) {
                    const sameChatNow = isStillTargetChat();
                    if (!sameChatNow) {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    } else if (isAbortError(err)) {
                        uiState.episodicStatusRequestSeq += 1;
                        const cancelMsg = String(err?.message || '').includes('timeline changed')
                            ? 'Memory Sleep cancelled: chat timeline changed.'
                            : 'Memory Sleep cancelled.';
                        setDrawerEpisodicStatus(cancelMsg, 'warning');
                    } else {
                        uiState.episodicStatusRequestSeq += 1;
                        setDrawerEpisodicStatus(`Memory Sleep failed: ${err?.message || 'Unknown error'}`, 'error');
                    }
                    throw err;
                } finally {
                    clearConsolidateAbortSignal(signal);
                    uiState.isConsolidationRunning = false;
                    syncConsolidationBusyUi(false);
                }
            } catch (err) {
                console.error('[RavenVault] /vault-consolidate error:', err);
                return JSON.stringify({
                    ok: false,
                    error: err?.message || 'Unknown error',
                });
            }
        },
    }));
}
