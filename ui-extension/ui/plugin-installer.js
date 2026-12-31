/**
 * RavenVault UI: Guided File System Access API Server Plugin Installer (Layer 2b).
 *
 * Strictly zero-dependency and same-origin: reads `./public-export.json` bundled with the
 * public `cremefriache/RavenVault` install, SHA-256-verifies every installable runtime file
 * in memory before writing a single byte, copies `core/**` + `server-plugin/**` + `LICENSE`
 * (and `package.json` LAST) into `<SillyTavern>/plugins/RavenVault/`, backs up root
 * `config.yaml` to `config.yaml.ravenvault-backup` (never overwriting an existing backup),
 * and flips `enableServerPlugins: false` -> `true` only when safe and unambiguous.
 *
 * Note: The browser File System Access API does not expose `lstat` symlink inspection like
 * Node's `server-plugin/lib/path-guard.mjs`. Writes are restricted to the folder explicitly
 * granted by the user in the browser's native picker.
 */
import { createConfirmBar, setAttr, setDataset, setHiddenFlag, setStatusLineState, toggleClass } from './atoms.js';
import { formatGuidedInstallStatusText } from './drawer-molecules.js';
import { stBridge } from './st-bridge.js';
import { uiState } from './state.js';

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_ENTRIES = 500;
const MAX_PLUGIN_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_PLUGIN_BYTES = 25 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CANONICAL_PLUGIN_FOLDER = 'RavenVault';
const CONFIG_BACKUP_FILENAME = 'config.yaml.ravenvault-backup';
const REQUIRED_RUNTIME_FILES = Object.freeze([
    'package.json',
    'server-plugin/index.mjs',
    'core/embedder-worker.mjs',
    'core/wasm/ravenvault-kestrel-embed.mjs',
    'core/wasm/ravenvault-kestrel-core.wasm',
]);

const activeInstallCleanups = new Map();

export function isGuidedPluginInstallSupported(win = globalThis) {
    return Boolean(
        win
        && typeof win.showDirectoryPicker === 'function'
        && win.isSecureContext === true
        && typeof win.crypto?.subtle?.digest === 'function',
    );
}

export function resolveExtensionAssetUrl(relPath, metaUrl = stBridge.rootMetaUrl) {
    if (typeof relPath !== 'string' || !relPath || relPath.startsWith('/') || relPath.includes('\\')) {
        return null;
    }
    try {
        const base = new URL(String(metaUrl || ''));
        if (base.protocol !== 'http:' && base.protocol !== 'https:') {
            return null;
        }
        const resolved = new URL(`./${relPath}`, base);
        if (resolved.origin !== base.origin) {
            return null;
        }
        return resolved.href;
    } catch {
        return null;
    }
}

export function validateInstallablePluginPath(relPath) {
    if (typeof relPath !== 'string' || !relPath || relPath.length > 240) {
        return false;
    }
    if (
        relPath.startsWith('/')
        || relPath.endsWith('/')
        || relPath.includes('\\')
        || relPath.includes(':')
        || /[\x00-\x1f\x7f]/.test(relPath)
    ) {
        return false;
    }
    const parts = relPath.split('/');
    for (const seg of parts) {
        if (
            !seg
            || seg === '.'
            || seg === '..'
            || seg.startsWith('.')
            || seg.endsWith('.')
            || !SAFE_SEGMENT_RE.test(seg)
            || WINDOWS_RESERVED_NAME_RE.test(seg)
        ) {
            return false;
        }
    }
    if (parts.length === 1) {
        return relPath === 'package.json' || relPath === 'LICENSE';
    }
    const root = parts[0];
    const leaf = parts[parts.length - 1];
    if (root === 'server-plugin') {
        return /\.mjs$/.test(leaf);
    }
    if (root === 'core') {
        return /\.(?:mjs|wasm)$/.test(leaf);
    }
    return false;
}

function validateNoPathCollisions(paths) {
    const seenLower = new Set();
    const dirPrefixes = new Set();
    for (const p of paths) {
        const low = p.toLowerCase();
        if (seenLower.has(low)) {
            throw new Error(`Duplicate or case-colliding plugin file path in manifest: ${p}`);
        }
        seenLower.add(low);
        const parts = p.split('/');
        for (let i = 1; i < parts.length; i += 1) {
            dirPrefixes.add(parts.slice(0, i).join('/').toLowerCase());
        }
    }
    for (const p of paths) {
        if (dirPrefixes.has(p.toLowerCase())) {
            throw new Error(`File/directory path collision in manifest: ${p}`);
        }
    }
}

/**
 * Safely analyzes top-level `enableServerPlugins` in SillyTavern's `config.yaml` (parsed by
 * `yaml@2.8.3`, where duplicate keys or invalid YAML crash startup via `process.exit(1)`).
 * Returns `state: 'enabled' | 'disabled' | 'missing' | 'ambiguous'`.
 */
export function analyzeConfigYamlEnableServerPlugins(rawText) {
    const input = String(rawText ?? '');
    const hasBom = input.startsWith('\uFEFF');
    const bom = hasBom ? '\uFEFF' : '';
    const body = hasBom ? input.slice(1) : input;
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    const lines = body.split(/\r\n|\n/);

    let seenContent = false;
    let docStartCount = 0;
    let inBlockScalar = false;
    let blockScalarIndent = -1;
    let docEnded = false;
    let allowZeroIndentSeq = false;
    const topLevelMatches = [];
    const ambiguous = previewLine => ({ state: 'ambiguous', updatedText: input, previewLine });

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const trimmed = line.trim();

        if (inBlockScalar) {
            if (trimmed === '') continue;
            const leadingSpaces = line.length - line.trimStart().length;
            if (leadingSpaces > blockScalarIndent) continue;
            inBlockScalar = false;
            blockScalarIndent = -1;
        }

        if (trimmed === '' || trimmed.startsWith('#')) continue;

        if (!seenContent && docStartCount === 0 && trimmed.startsWith('%')) {
            return ambiguous('YAML directive detected — set enableServerPlugins: true manually.');
        }
        if (/^---(?:\s|$)/.test(line)) {
            if (docStartCount > 0 || seenContent || docEnded) {
                return ambiguous('Multi-document config.yaml detected — set enableServerPlugins: true manually.');
            }
            docStartCount += 1;
            continue;
        }
        if (/^\.\.\.(?:\s|$)/.test(line)) {
            docEnded = true;
            allowZeroIndentSeq = false;
            continue;
        }
        if (docEnded) {
            return ambiguous('Multi-document config.yaml detected — set enableServerPlugins: true manually.');
        }

        const isTopLevel = !/^[ \t]/.test(line);
        if (!isTopLevel) {
            if (!seenContent) {
                return ambiguous('Unsupported top-level YAML indentation — set enableServerPlugins: true manually.');
            }
            continue;
        }

        // Allow zero-indent sequence items directly under an empty mapping key (`whitelist:\n- 127.0.0.1`).
        if (allowZeroIndentSeq && /^-(?:[ \t]|$)/.test(line)) {
            seenContent = true;
            continue;
        }
        allowZeroIndentSeq = false;

        // Require every top-level entry to be a plain mapping key; rejects anchors (`&a`), tags (`!!str`),
        // explicit keys (`?`), quoted/escaped keys (`"enable\x53erverPlugins"`), aliases (`*a`),
        // flow collections (`{`/`[`), root sequences (`- item`), scalars (`just a string`, `null`, `~`, `---foo`),
        // merge keys (`<<:`), and spaced colons (`enableServerPlugins : false`).
        const keyMatch = line.match(/^([A-Za-z0-9_.-]+):(.*)$/);
        if (!keyMatch || (keyMatch[2] !== '' && !/^[ \t]/.test(keyMatch[2]))) {
            return ambiguous('Unsupported top-level YAML structure — set enableServerPlugins: true manually.');
        }

        seenContent = true;
        const keyName = keyMatch[1];
        const rest = keyMatch[2];
        if (keyName === 'enableServerPlugins') {
            topLevelMatches.push(i);
            continue;
        }
        const restNoComment = rest.replace(/[ \t]+#.*$/, '').trim();
        if (restNoComment === '') {
            allowZeroIndentSeq = true;
        } else if (/^(?:&[^\s]+[ \t]+)?(?:![^\s]+[ \t]+)?[|>][+-]?[0-9]*(?:[ \t]+#.*|[ \t]*)$/.test(rest.trim())) {
            inBlockScalar = true;
            blockScalarIndent = 0;
        }
    }

    if (topLevelMatches.length > 1) {
        return ambiguous('Duplicate enableServerPlugins entries found — update config.yaml manually.');
    }
    if (topLevelMatches.length === 1) {
        const idx = topLevelMatches[0];
        const line = lines[idx];
        const m = line.match(/^(enableServerPlugins:[ \t]*)(true|false)((?:[ \t]+#.*|[ \t]*))$/);
        if (!m) {
            return ambiguous('Non-boolean enableServerPlugins value — set enableServerPlugins: true manually.');
        }
        if (m[2] === 'true') {
            return { state: 'enabled', updatedText: input, previewLine: 'enableServerPlugins: true (already enabled)' };
        }
        const nextLines = [...lines];
        nextLines[idx] = `${m[1]}true${m[3]}`;
        return {
            state: 'disabled',
            updatedText: `${bom}${nextLines.join(eol)}`,
            previewLine: 'enableServerPlugins: false -> true',
        };
    }

    // Never append after an explicit `...` document-end marker (crashes `yaml@2.8.3`).
    if (docEnded) {
        return ambiguous('Explicit YAML document end (...) detected — set enableServerPlugins: true manually.');
    }

    const hasTrailingNewline = body === '' || body.endsWith('\n') || body.endsWith('\r\n');
    const sep = body === '' ? '' : (hasTrailingNewline ? '' : eol);
    return {
        state: 'missing',
        updatedText: `${bom}${body}${sep}enableServerPlugins: true${eol}`,
        previewLine: 'Append enableServerPlugins: true',
    };
}

async function readResponseBytesWithCap(resp, maxBytes, label) {
    if (!resp?.body || typeof resp.body.getReader !== 'function') {
        const clHeader = resp?.headers?.get?.('content-length');
        if (clHeader !== null && clHeader !== undefined && clHeader !== '') {
            const cl = Number(clHeader);
            if (Number.isFinite(cl) && cl > maxBytes) {
                throw new Error(`${label} exceeded size limit (${cl} > ${maxBytes} bytes).`);
            }
        }
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (buf.byteLength > maxBytes) {
            throw new Error(`${label} exceeded size limit (${buf.byteLength} > ${maxBytes} bytes).`);
        }
        return buf;
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new Error(`${label} exceeded size limit (> ${maxBytes} bytes).`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock?.();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

async function sha256Hex(bytes, cryptoImpl = globalThis.crypto) {
    const digest = await cryptoImpl.subtle.digest('SHA-256', bytes);
    const view = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < view.length; i += 1) {
        hex += view[i].toString(16).padStart(2, '0');
    }
    return hex;
}

function assertSafeSameOriginResponse(resp, expectedOrigin, label) {
    if (!resp || !resp.ok) {
        const status = Number(resp?.status || 0);
        if (status === 404 && label === 'public-export.json') {
            const err = new Error('BUNDLE_MISSING');
            err.code = 'BUNDLE_MISSING';
            throw err;
        }
        throw new Error(`Could not read ${label}${status ? ` (HTTP ${status})` : ''}.`);
    }
    if (resp.url) {
        let respOrigin = '';
        try {
            respOrigin = new URL(resp.url).origin;
        } catch {
            throw new Error(`Invalid response origin for ${label}.`);
        }
        if (expectedOrigin && respOrigin !== expectedOrigin) {
            throw new Error(`Blocked cross-origin response for ${label}.`);
        }
    }
    const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xhtml')) {
        if (label === 'public-export.json') {
            const err = new Error('BUNDLE_MISSING');
            err.code = 'BUNDLE_MISSING';
            throw err;
        }
        throw new Error(`Unexpected HTML response while loading ${label}.`);
    }
}

export async function loadAndVerifyPluginBundle({
    metaUrl = stBridge.rootMetaUrl,
    fetchImpl = globalThis.fetch,
    cryptoImpl = globalThis.crypto,
    onProgress = null,
} = {}) {
    if (typeof fetchImpl !== 'function') {
        throw new Error('Fetch API is unavailable in this browser.');
    }
    if (typeof cryptoImpl?.subtle?.digest !== 'function') {
        throw new Error('Web Crypto SHA-256 verification is unavailable in this context.');
    }
    const manifestUrl = resolveExtensionAssetUrl('public-export.json', metaUrl);
    if (!manifestUrl) {
        const err = new Error('BUNDLE_MISSING');
        err.code = 'BUNDLE_MISSING';
        throw err;
    }
    const expectedOrigin = new URL(manifestUrl).origin;
    const reqOpts = { redirect: 'error', cache: 'no-store', credentials: 'same-origin' };

    const manifestResp = await fetchImpl(manifestUrl, reqOpts);
    assertSafeSameOriginResponse(manifestResp, expectedOrigin, 'public-export.json');
    const manifestBytes = await readResponseBytesWithCap(manifestResp, MAX_MANIFEST_BYTES, 'public-export.json');
    const manifestText = new TextDecoder('utf-8').decode(manifestBytes);
    if (/^(?:<!doctype\s+html\b|<html\b)/i.test(manifestText.trim())) {
        const err = new Error('BUNDLE_MISSING');
        err.code = 'BUNDLE_MISSING';
        throw err;
    }

    let manifest;
    try {
        manifest = JSON.parse(manifestText);
    } catch {
        throw new Error('Extension manifest public-export.json is corrupted.');
    }
    if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 1 || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
        throw new Error('Unsupported public-export.json schema.');
    }

    const allKeys = Object.keys(manifest.files);
    if (allKeys.length > MAX_MANIFEST_ENTRIES) {
        throw new Error('Manifest public-export.json exceeds allowed entry cap.');
    }

    const entries = [];
    let expectedTotalBytes = 0;
    for (const relPath of allKeys) {
        if (!validateInstallablePluginPath(relPath)) continue;
        const meta = manifest.files[relPath];
        const rawBytes = meta?.bytes;
        const bytesLen = typeof rawBytes === 'number' ? rawBytes : NaN;
        const shaHex = String(meta?.sha256 ?? '').toLowerCase();
        if (!Number.isSafeInteger(bytesLen) || bytesLen < 0 || bytesLen > MAX_PLUGIN_FILE_BYTES) {
            throw new Error(`Invalid byte size in manifest for ${relPath}.`);
        }
        if (!SHA256_HEX_RE.test(shaHex)) {
            throw new Error(`Invalid SHA-256 checksum in manifest for ${relPath}.`);
        }
        expectedTotalBytes += bytesLen;
        if (expectedTotalBytes > MAX_TOTAL_PLUGIN_BYTES) {
            throw new Error('Plugin bundle exceeds maximum allowed total size.');
        }
        entries.push({ relPath, bytes: bytesLen, sha256: shaHex });
    }

    const entryPaths = entries.map(e => e.relPath);
    validateNoPathCollisions(entryPaths);
    const entrySet = new Set(entryPaths);
    for (const required of REQUIRED_RUNTIME_FILES) {
        if (!entrySet.has(required)) {
            throw new Error(`Manifest is missing required Server Plugin file: ${required}`);
        }
    }

    // Sort deterministically with `package.json` LAST so a partial fresh copy is never loaded by ST.
    entries.sort((a, b) => {
        if (a.relPath === 'package.json') return 1;
        if (b.relPath === 'package.json') return -1;
        return a.relPath < b.relPath ? -1 : (a.relPath > b.relPath ? 1 : 0);
    });

    const verifiedFiles = [];
    for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        onProgress?.(`Verifying plugin files (${i + 1}/${entries.length})...`);
        const assetUrl = resolveExtensionAssetUrl(entry.relPath, metaUrl);
        if (!assetUrl) {
            throw new Error(`Blocked invalid asset URL for ${entry.relPath}.`);
        }
        const resp = await fetchImpl(assetUrl, reqOpts);
        assertSafeSameOriginResponse(resp, expectedOrigin, entry.relPath);
        const bytes = await readResponseBytesWithCap(resp, MAX_PLUGIN_FILE_BYTES, entry.relPath);
        if (bytes.byteLength !== entry.bytes) {
            throw new Error(`Size mismatch verifying ${entry.relPath}.`);
        }
        const actualSha = await sha256Hex(bytes, cryptoImpl);
        if (actualSha !== entry.sha256) {
            throw new Error(`Checksum mismatch verifying ${entry.relPath}.`);
        }
        verifiedFiles.push({ relPath: entry.relPath, bytes });
    }

    return {
        version: String(manifest.version ?? '').trim(),
        fileCount: verifiedFiles.length,
        totalBytes: expectedTotalBytes,
        files: verifiedFiles,
    };
}

async function listDirEntries(dirHandle) {
    const out = [];
    if (typeof dirHandle?.entries === 'function') {
        for await (const [name, handle] of dirHandle.entries()) {
            out.push({ name, kind: handle?.kind ?? '', handle });
        }
    }
    return out;
}

async function getEntryOptional(dirHandle, targetName, kind = '') {
    try {
        if (kind === 'directory') {
            return await dirHandle.getDirectoryHandle(targetName, { create: false });
        }
        if (kind === 'file') {
            return await dirHandle.getFileHandle(targetName, { create: false });
        }
        const entries = await listDirEntries(dirHandle);
        return entries.find(e => e.name === targetName)?.handle ?? null;
    } catch (err) {
        if (err?.name === 'NotFoundError') return null;
        throw err;
    }
}

export async function inspectSillyTavernDirectory(dirHandle) {
    if (!dirHandle) {
        throw new Error('No folder selected.');
    }
    const serverJs = await getEntryOptional(dirHandle, 'server.js', 'file');
    const pluginsJs = await getEntryOptional(dirHandle, 'plugins.js', 'file');
    if (!serverJs || !pluginsJs) {
        return {
            validRoot: false,
            folderName: String(dirHandle.name || 'selected folder'),
            reason: 'That doesn\u2019t look like your SillyTavern root folder (missing server.js or plugins.js).',
        };
    }

    const configHandle = await getEntryOptional(dirHandle, 'config.yaml', 'file');
    let configState = 'missing_file';
    let configRawText;
    let configAnalysis = {
        state: 'missing_file',
        updatedText: '',
        previewLine: 'No root config.yaml found \u2014 if using --global or --configPath, set enableServerPlugins: true in that file.',
    };
    if (configHandle) {
        const file = await configHandle.getFile();
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        configRawText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
        configAnalysis = analyzeConfigYamlEnableServerPlugins(configRawText);
        configState = configAnalysis.state;
    }

    const pluginsDirHandle = await getEntryOptional(dirHandle, 'plugins', 'directory');
    let pluginFolderName = CANONICAL_PLUGIN_FOLDER;
    let pluginState = 'absent';
    let caseCollidingFolders = [];
    let hasLegacyPlugin = false;

    if (pluginsDirHandle) {
        const pluginEntries = await listDirEntries(pluginsDirHandle);
        const matches = pluginEntries.filter(e => e.kind === 'directory' && e.name.toLowerCase() === 'ravenvault');
        caseCollidingFolders = matches.map(e => e.name);
        hasLegacyPlugin = pluginEntries.some(e => e.kind === 'directory' && e.name.toLowerCase() === 'st-vault-rag');

        if (matches.length > 1) {
            pluginState = 'collision';
        } else if (matches.length === 1) {
            pluginFolderName = matches[0].name;
            const existingEntries = await listDirEntries(matches[0].handle);
            const hasGitMarker = existingEntries.some(e => e.name === '.git');
            pluginState = hasGitMarker ? 'git' : 'existing';
        }
    }

    return {
        validRoot: true,
        folderName: String(dirHandle.name || 'SillyTavern'),
        hasConfigFile: Boolean(configHandle),
        configHandle,
        configRawText,
        configState,
        configAnalysis,
        pluginFolderName,
        pluginState,
        caseCollidingFolders,
        hasLegacyPlugin,
    };
}

async function ensureNestedDir(rootHandle, dirParts) {
    let cur = rootHandle;
    for (const part of dirParts) {
        cur = await cur.getDirectoryHandle(part, { create: true });
    }
    return cur;
}

async function writeHandleBytes(fileHandle, data) {
    const writable = await fileHandle.createWritable();
    try {
        await writable.write(data);
        await writable.close();
    } catch (err) {
        try {
            await writable.abort();
        } catch {
            // Ignore abort failures after a stream error.
        }
        throw err;
    }
}

async function pruneStaleFilesInSubdir(pluginDirHandle, subdirName, allowedRelSet) {
    const subHandle = await getEntryOptional(pluginDirHandle, subdirName, 'directory');
    if (!subHandle) return;
    const walk = async (handle, prefix) => {
        const entries = await listDirEntries(handle);
        for (const entry of entries) {
            const rel = `${prefix}/${entry.name}`;
            if (entry.kind === 'file') {
                if (!allowedRelSet.has(rel)) {
                    try {
                        await handle.removeEntry(entry.name);
                    } catch {
                        // Best-effort stale file cleanup only.
                    }
                }
            } else if (entry.kind === 'directory') {
                await walk(entry.handle, rel);
                const remaining = await listDirEntries(entry.handle);
                if (remaining.length === 0) {
                    try {
                        await handle.removeEntry(entry.name);
                    } catch {
                        // Best-effort empty directory cleanup only.
                    }
                }
            }
        }
    };
    await walk(subHandle, subdirName);
}

export async function installServerPluginIntoDirectory(dirHandle, inspection, bundle, { onProgress = null } = {}) {
    if (!inspection?.validRoot) {
        throw new Error('Selected folder is not a valid SillyTavern root.');
    }
    if (inspection.pluginState === 'git') {
        throw new Error(`plugins/${inspection.pluginFolderName} is already a git install \u2014 run "node plugins.js update" instead.`);
    }
    if (inspection.pluginState === 'collision') {
        throw new Error(`Multiple RavenVault folders found in plugins/ (${inspection.caseCollidingFolders.join(', ')}). Remove the duplicate first.`);
    }

    const pluginsDirHandle = await dirHandle.getDirectoryHandle('plugins', { create: true });
    const targetFolder = inspection.pluginFolderName || CANONICAL_PLUGIN_FOLDER;
    const isFreshInstall = inspection.pluginState === 'absent';
    const pluginDirHandle = await pluginsDirHandle.getDirectoryHandle(targetFolder, { create: true });

    try {
        for (let i = 0; i < bundle.files.length; i += 1) {
            const file = bundle.files[i];
            onProgress?.(`Installing plugin files (${i + 1}/${bundle.files.length})...`);
            const parts = file.relPath.split('/');
            const leaf = parts.pop();
            const parentDir = parts.length > 0 ? await ensureNestedDir(pluginDirHandle, parts) : pluginDirHandle;
            const fileHandle = await parentDir.getFileHandle(leaf, { create: true });
            await writeHandleBytes(fileHandle, file.bytes);
        }
    } catch (err) {
        if (isFreshInstall) {
            try {
                await pluginsDirHandle.removeEntry(targetFolder, { recursive: true });
            } catch {
                // Best-effort rollback of a failed fresh folder.
            }
        }
        throw err;
    }

    const allowedRelSet = new Set(bundle.files.map(f => f.relPath));
    if (!isFreshInstall) {
        await pruneStaleFilesInSubdir(pluginDirHandle, 'core', allowedRelSet);
        await pruneStaleFilesInSubdir(pluginDirHandle, 'server-plugin', allowedRelSet);
    }

    let configUpdated = false;
    let backupCreated = false;
    if (
        inspection.hasConfigFile
        && inspection.configHandle
        && (inspection.configState === 'disabled' || inspection.configState === 'missing')
    ) {
        let configWriteAttempted = false;
        try {
            onProgress?.('Verifying config.yaml before backup...');
            const liveConfigHandle = await getEntryOptional(dirHandle, 'config.yaml', 'file');
            if (!liveConfigHandle) {
                throw new Error('config.yaml was removed after you selected the folder. Re-select your SillyTavern folder to review the updated change.');
            }
            const origFile = await liveConfigHandle.getFile();
            const origBytes = new Uint8Array(await origFile.arrayBuffer());
            const latestText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(origBytes);
            if (typeof inspection.configRawText === 'string' && latestText !== inspection.configRawText) {
                throw new Error('config.yaml changed after you selected the folder. Re-select your SillyTavern folder to review the updated change.');
            }
            const latestAnalysis = analyzeConfigYamlEnableServerPlugins(latestText);
            if (latestAnalysis.state !== 'disabled' && latestAnalysis.state !== 'missing') {
                throw new Error('config.yaml changed after you selected the folder and can no longer be updated automatically.');
            }
            onProgress?.('Backing up config.yaml...');
            const existingBackup = await getEntryOptional(dirHandle, CONFIG_BACKUP_FILENAME, 'file');
            if (!existingBackup) {
                const backupHandle = await dirHandle.getFileHandle(CONFIG_BACKUP_FILENAME, { create: true });
                await writeHandleBytes(backupHandle, origBytes);
                backupCreated = true;
            }
            onProgress?.('Enabling server plugins in config.yaml...');
            configWriteAttempted = true;
            await writeHandleBytes(liveConfigHandle, latestAnalysis.updatedText);
            configUpdated = true;
        } catch (err) {
            const note = configWriteAttempted
                ? `Note: plugin files in plugins/${targetFolder} were already copied, and config.yaml may not have been updated.`
                : `Note: plugin files in plugins/${targetFolder} were already copied, and config.yaml was not modified.`;
            const wrapped = new Error(`${err?.message || 'Failed to update config.yaml.'} ${note}`);
            if (err?.name) wrapped.name = err.name;
            if (err?.code) wrapped.code = err.code;
            throw wrapped;
        }
    }

    return {
        ok: true,
        version: bundle.version,
        filesWritten: bundle.files.length,
        pluginFolderName: targetFolder,
        configUpdated,
        configState: inspection.configState,
        backupCreated,
        backupFilename: backupCreated ? CONFIG_BACKUP_FILENAME : '',
        hasLegacyPlugin: Boolean(inspection.hasLegacyPlugin),
    };
}

export function formatGuidedInstallError(err) {
    if (err?.name === 'AbortError') {
        return { cancelled: true, message: '' };
    }
    if (err?.code === 'BUNDLE_MISSING') {
        return {
            cancelled: false,
            message: 'This copy of RavenVault does not include the bundled Server Plugin manifest. Use the manual steps below to install it.',
        };
    }
    if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        return {
            cancelled: false,
            message: 'Folder access was blocked or denied by the browser. Try again or use the manual steps below.',
        };
    }
    const msg = String(err?.message ?? '').replace(/https?:\/\/\S+/gi, '').trim();
    return {
        cancelled: false,
        message: msg || 'Guided setup failed. Use the manual steps below instead.',
    };
}

function buildInstallPlanMessage(inspection) {
    const parts = [
        `Install RavenVault Server Plugin into "${inspection.folderName}/plugins/${inspection.pluginFolderName}"`,
    ];
    if (inspection.pluginState === 'existing') {
        parts[0] = `Update existing "${inspection.folderName}/plugins/${inspection.pluginFolderName}"`;
    }
    if (inspection.configState === 'disabled') {
        parts.push('back up config.yaml to config.yaml.ravenvault-backup and set enableServerPlugins: true');
    } else if (inspection.configState === 'missing') {
        parts.push('back up config.yaml to config.yaml.ravenvault-backup and append enableServerPlugins: true');
    } else if (inspection.configState === 'enabled') {
        parts.push('leave config.yaml unchanged (already enabled)');
    } else if (inspection.configState === 'missing_file') {
        parts.push('no root config.yaml found — enable Server Plugins manually if using --global or --configPath');
    } else if (inspection.configState === 'ambiguous') {
        parts.push('leave config.yaml unchanged — set enableServerPlugins: true manually');
    }
    let summary = `${parts.join('; ')}.`;
    if (inspection.hasLegacyPlugin) {
        summary += ' Old plugins/st-vault-rag detected — remove it manually after restarting.';
    }
    return summary;
}

export function bindWalkthroughGuidedInstaller({
    view,
    mode = 'drawer',
    onInstalled = null,
} = {}) {
    const rootKey = mode === 'modal' ? 'modal' : 'drawer';
    const prevCleanup = activeInstallCleanups.get(rootKey);
    if (typeof prevCleanup === 'function') {
        prevCleanup();
        activeInstallCleanups.delete(rootKey);
    }

    const pickBtn = view?.guidedInstallBtn ?? null;
    const confirmSlot = view?.guidedInstallConfirmEl ?? null;
    const statusEl = view?.statusEl ?? null;
    if (!pickBtn || typeof pickBtn.addEventListener !== 'function') {
        return () => {};
    }

    let disposed = false;
    let busy = false;
    let installed = Boolean(view?.root?.dataset?.installState || view?.root?.getAttribute?.('data-install-state'));
    let pendingConfirm = null;
    const origPickVariant = pickBtn.getAttribute?.('data-variant') || pickBtn.dataset?.variant || 'primary';
    const origPickHadPrimaryClass = Boolean(pickBtn.classList?.contains?.('ravenvault-primary-btn'));

    const setPickVariant = variant => {
        if (installed) return;
        setAttr(pickBtn, 'data-variant', variant);
        setDataset(pickBtn, 'variant', variant);
        if (origPickHadPrimaryClass) {
            toggleClass(pickBtn, 'ravenvault-primary-btn', variant === 'primary');
        }
    };

    const clearConfirm = () => {
        if (pendingConfirm && typeof pendingConfirm.remove === 'function') {
            pendingConfirm.remove();
        }
        pendingConfirm = null;
        if (confirmSlot) {
            if (typeof confirmSlot.replaceChildren === 'function') {
                confirmSlot.replaceChildren();
            } else if (Array.isArray(confirmSlot.children)) {
                confirmSlot.children.length = 0;
            }
            setHiddenFlag(confirmSlot, true);
            confirmSlot.setAttribute?.('hidden', '');
        }
        setPickVariant(origPickVariant);
    };

    const setStatus = (msg, { tone = 'warn', state = 'warning', busyFlag = false } = {}) => {
        setStatusLineState(statusEl, msg, { tone, state, busy: busyFlag, hideWhenEmpty: false });
    };

    const setPickDisabled = flag => {
        if ('disabled' in pickBtn) pickBtn.disabled = Boolean(flag);
        pickBtn.setAttribute?.('aria-busy', flag ? 'true' : 'false');
    };

    const onPickClick = async () => {
        if (disposed || busy || uiState.extensionDisabled) return;
        if (!isGuidedPluginInstallSupported()) {
            setStatus('Guided folder setup requires Chrome, Edge, or Brave on localhost/HTTPS. Use the manual steps below.', {
                tone: 'warn',
                state: 'warning',
            });
            return;
        }
        clearConfirm();
        busy = true;
        setPickDisabled(true);
        let inspection = null;
        let dirHandle = null;
        try {
            try {
                // Must run directly inside the user gesture before any await.
                dirHandle = await globalThis.showDirectoryPicker({
                    id: 'ravenvault-st-root',
                    mode: 'readwrite',
                });
            } catch (err) {
                const formatted = formatGuidedInstallError(err);
                if (!formatted.cancelled && !disposed) {
                    setStatus(formatted.message, { tone: 'warn', state: 'warning' });
                }
                return;
            }
            if (disposed || uiState.extensionDisabled || !dirHandle) return;

            try {
                inspection = await inspectSillyTavernDirectory(dirHandle);
            } catch (err) {
                const formatted = formatGuidedInstallError(err);
                if (!disposed) {
                    setStatus(formatted.message, { tone: 'danger', state: 'error' });
                }
                return;
            }
        } finally {
            busy = false;
            if (!disposed) setPickDisabled(false);
        }
        if (disposed || uiState.extensionDisabled || !inspection) return;

        if (!inspection.validRoot) {
            setStatus(inspection.reason, { tone: 'warn', state: 'warning' });
            return;
        }
        if (inspection.pluginState === 'git') {
            const extra = inspection.configState === 'disabled'
                ? ' Flip enableServerPlugins: true in config.yaml and restart SillyTavern.'
                : ' Run "node plugins.js update" in that folder and restart SillyTavern.';
            setStatus(`Found existing git-managed plugins/${inspection.pluginFolderName}.${extra}`, {
                tone: 'warn',
                state: 'warning',
            });
            return;
        }
        if (inspection.pluginState === 'collision') {
            setStatus(
                `Found multiple RavenVault folders in plugins/ (${inspection.caseCollidingFolders.join(', ')}). Remove the duplicate folder first, then retry.`,
                { tone: 'danger', state: 'error' },
            );
            return;
        }

        const doc = confirmSlot?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
        if (!confirmSlot || !doc || typeof doc.createElement !== 'function') {
            return;
        }

        const confirmId = mode === 'modal' ? 'ravenvault_modal_guided_confirm' : 'ravenvault_guided_confirm';
        const messageId = `${confirmId}_msg`;
        const { root: barRoot, messageEl, actionMap } = createConfirmBar(doc, {
            id: confirmId,
            messageId,
            className: 'ravenvault-inline-confirm-bar',
            tone: inspection.configState === 'ambiguous' || inspection.configState === 'missing_file' ? 'warn' : 'accent',
            actions: [
                {
                    id: `${confirmId}_install_btn`,
                    label: inspection.pluginState === 'existing' ? 'Update Plugin' : 'Install Plugin',
                    variant: 'primary',
                    size: 'sm',
                },
                {
                    id: `${confirmId}_cancel_btn`,
                    label: 'Cancel',
                    variant: 'secondary',
                    size: 'sm',
                },
            ],
        });
        if (!barRoot) return;
        if (messageEl) {
            messageEl.textContent = buildInstallPlanMessage(inspection);
        }
        setHiddenFlag(barRoot, false);
        barRoot.removeAttribute?.('hidden');
        pendingConfirm = barRoot;
        confirmSlot.appendChild?.(barRoot);
        setHiddenFlag(confirmSlot, false);
        confirmSlot.removeAttribute?.('hidden');
        // Keep a single visible primary CTA while the inline confirm bar is open.
        setPickVariant('secondary');

        const cancelBtn = actionMap.get(`${confirmId}_cancel_btn`);
        const installBtn = actionMap.get(`${confirmId}_install_btn`);

        const dismissWithCancel = () => {
            if (busy) return;
            clearConfirm();
            setStatus('Guided setup cancelled. Nothing was changed.', { tone: 'neutral', state: 'neutral' });
            pickBtn.focus?.();
        };

        barRoot.addEventListener?.('keydown', ev => {
            if (ev?.key === 'Escape' && pendingConfirm === barRoot) {
                ev?.preventDefault?.();
                ev?.stopPropagation?.();
                dismissWithCancel();
            }
        });

        cancelBtn?.addEventListener?.('click', dismissWithCancel);

        installBtn?.addEventListener?.('click', async () => {
            if (disposed || busy || uiState.extensionDisabled) return;
            busy = true;
            setPickDisabled(true);
            if (installBtn && 'disabled' in installBtn) installBtn.disabled = true;
            if (cancelBtn && 'disabled' in cancelBtn) cancelBtn.disabled = true;
            installBtn?.setAttribute?.('aria-busy', 'true');
            try {
                // Re-check/request readwrite permission FIRST inside the click gesture before any fetch await.
                try {
                    if (typeof dirHandle.queryPermission === 'function') {
                        let perm = await dirHandle.queryPermission({ mode: 'readwrite' });
                        if (perm !== 'granted' && typeof dirHandle.requestPermission === 'function') {
                            perm = await dirHandle.requestPermission({ mode: 'readwrite' });
                        }
                        if (perm !== 'granted') {
                            throw Object.assign(new Error('Permission denied.'), { name: 'NotAllowedError' });
                        }
                    }
                } catch (err) {
                    if (disposed || uiState.extensionDisabled) return;
                    const formatted = formatGuidedInstallError(err);
                    clearConfirm();
                    setStatus(formatted.message, { tone: 'warn', state: 'warning' });
                    pickBtn.focus?.();
                    return;
                }
                if (disposed || uiState.extensionDisabled) return;

                clearConfirm();
                uiState.guidedInstallInFlight = true;
                setStatus('Checking bundled Server Plugin files...', { tone: 'accent', state: 'neutral', busyFlag: true });
                const bundle = await loadAndVerifyPluginBundle({
                    onProgress: msg => {
                        if (!disposed) setStatus(msg, { tone: 'accent', state: 'neutral', busyFlag: true });
                    },
                });
                if (disposed || uiState.extensionDisabled) return;
                const result = await installServerPluginIntoDirectory(dirHandle, inspection, bundle, {
                    onProgress: msg => {
                        if (!disposed) setStatus(msg, { tone: 'accent', state: 'neutral', busyFlag: true });
                    },
                });
                if (disposed || uiState.extensionDisabled) return;

                installed = true;
                uiState.lastGuidedInstallResult = result;
                view?.showPostInstallState?.(result);
                setStatus(formatGuidedInstallStatusText(result), { tone: 'ready', state: 'success', busyFlag: false });
                const activeEl = doc.activeElement;
                const canMoveFocus = !activeEl
                    || activeEl === doc.body
                    || activeEl === doc.documentElement
                    || Boolean(typeof view?.root?.contains === 'function' && view.root.contains(activeEl));
                if (canMoveFocus) {
                    view?.recheckBtn?.focus?.();
                }
                if (typeof onInstalled === 'function') {
                    onInstalled(result);
                }
            } catch (err) {
                const formatted = formatGuidedInstallError(err);
                if (!formatted.cancelled && !disposed) {
                    setStatus(formatted.message, { tone: 'danger', state: 'error', busyFlag: false });
                }
            } finally {
                uiState.guidedInstallInFlight = false;
                busy = false;
                if (!disposed) setPickDisabled(false);
            }
        });

        cancelBtn?.focus?.();
    };

    pickBtn.addEventListener('click', onPickClick);

    const cleanup = () => {
        if (disposed) return;
        disposed = true;
        clearConfirm();
        if (typeof pickBtn.removeEventListener === 'function') {
            pickBtn.removeEventListener('click', onPickClick);
        }
        if (activeInstallCleanups.get(rootKey) === cleanup) {
            activeInstallCleanups.delete(rootKey);
        }
    };
    activeInstallCleanups.set(rootKey, cleanup);
    return cleanup;
}

export function disposeAllGuidedInstallers() {
    for (const cleanup of [...activeInstallCleanups.values()]) {
        cleanup();
    }
    activeInstallCleanups.clear();
}
