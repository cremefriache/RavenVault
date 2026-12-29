/**
 * Zero-Dependency Pure-JS Multi-Format Vault Export Engine (`v2` RavenVault).
 *
 * Compatible with BOTH Node.js `v22.5+` AND NimoFramework v1 browser Service Workers
 * (uses zero `node:zlib` and zero filesystem calls):
 *   1. `zip`      : Pure-JS ZIP Store (method 0 + IEEE 802.3 CRC-32 + UTF-8 flag bit 11)
 *                   preserving nested paths, YAML frontmatter, and `[[wikilinks]]` byte-for-byte.
 *   2. `lorebook` : Deterministic reverse SillyTavern World Info `.json` (via `lorebook-converter.mjs`)
 *                   with fail-closed `visibility: secret` exclusion by default.
 *   3. `markdown` : Single combined `.md` World Handbook with generated Table of Contents,
 *                   fence-aware heading normalization, and fail-closed secret/disabled filtering.
 */
import path from 'node:path';
import {
    convertMarkdownNotesToLorebook,
    extractFirstH1OutsideFences,
    isNoteSecretFailClosed,
} from './lorebook-converter.mjs';
import { inspectMarkdownNote } from './markdown-parser.mjs';

const DEFAULT_ZIP_MTIME_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const ZIP_UTF8_FLAG = 0x0800; // General purpose bit 11: UTF-8 filename & comment encoding
const ZIP_METHOD_STORE = 0;
const ZIP_VERSION_EXTRACT = 20; // PKZIP 2.0
const ZIP_VERSION_MADE_BY_UNIX = (3 << 8) | 20; // UNIX + 2.0
const ZIP_UNIX_REGULAR_FILE_ATTRS = ((0o100644) << 16) >>> 0;
const ZIP_MAX_ENTRIES = 0xFFFF;
const ZIP_MAX_UINT32 = 0xFFFFFFFF;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC32_TABLE[i] = c >>> 0;
}

function badExportError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function compareCodePoints(a, b) {
    return a < b ? -1 : (a > b ? 1 : 0);
}

/**
 * Computes standard IEEE 802.3 CRC-32 (reflected polynomial `0xEDB88320`).
 * Test vector: `crc32(Buffer.from('123456789')) === 0xCBF43926`.
 *
 * @param {Uint8Array | Buffer | string} input
 * @returns {number} Unsigned 32-bit CRC-32 checksum
 */
export function crc32(input) {
    const bytes = typeof input === 'string'
        ? Buffer.from(input, 'utf8')
        : (input instanceof Uint8Array ? input : Buffer.from(input ?? ''));
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
        crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function encodeDosDateTimeUtc(mtimeMs) {
    const parsedMs = Number(mtimeMs);
    let d = (Number.isFinite(parsedMs) && parsedMs > 0)
        ? new Date(parsedMs)
        : new Date(DEFAULT_ZIP_MTIME_MS);
    if (Number.isNaN(d.getTime())) {
        d = new Date(DEFAULT_ZIP_MTIME_MS);
    }
    const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const hours = d.getUTCHours();
    const minutes = d.getUTCMinutes();
    const seconds = d.getUTCSeconds();

    const dosTime = ((hours & 0x1F) << 11) | ((minutes & 0x3F) << 5) | ((seconds >> 1) & 0x1F);
    const dosDate = (((year - 1980) & 0x7F) << 9) | ((month & 0x0F) << 5) | (day & 0x1F);
    return { dosTime, dosDate };
}

function normalizeZipEntryPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw badExportError('ZIP entry path must be a non-empty string.');
    }
    if (CONTROL_CHARS_RE.test(rawPath)) {
        throw badExportError('ZIP entry path contains control characters.');
    }
    const slashes = rawPath.replace(/\\/g, '/');
    if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) {
        throw badExportError(`ZIP entry path must be relative: '${rawPath}'.`);
    }
    const segments = slashes.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
        throw badExportError(`Unsafe ZIP entry path segment in '${rawPath}'.`);
    }
    return segments.join('/');
}

function toUint8Bytes(data) {
    if (data === undefined || data === null) return new Uint8Array(0);
    if (typeof data === 'string') return Buffer.from(data, 'utf8');
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    throw badExportError('ZIP entry data must be a Buffer, Uint8Array, or UTF-8 string.');
}

/**
 * Pure-JS zero-dependency ZIP archive builder using Store (method 0), IEEE CRC-32,
 * and UTF-8 filename flag (bit 11). Deterministically sorts entries by POSIX path.
 *
 * @param {Array<{ name: string, data: Buffer | Uint8Array | string, mtimeMs?: number }>} entries
 * @param {{ defaultMtimeMs?: number }} [options]
 * @returns {Buffer}
 */
export function buildZipArchive(entries, { defaultMtimeMs = DEFAULT_ZIP_MTIME_MS } = {}) {
    if (!Array.isArray(entries)) {
        throw badExportError('ZIP entries must be an array.');
    }
    if (entries.length > ZIP_MAX_ENTRIES) {
        throw badExportError(`ZIP archive exceeds maximum entry limit (${ZIP_MAX_ENTRIES}).`, 413);
    }

    const prepared = [];
    const seenNames = new Set();
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') {
            throw badExportError('Each ZIP entry must be an object with { name, data }.');
        }
        const name = normalizeZipEntryPath(entry.name);
        if (seenNames.has(name)) {
            throw badExportError(`Duplicate ZIP entry path: '${name}'.`);
        }
        seenNames.add(name);

        const nameBytes = Buffer.from(name, 'utf8');
        if (nameBytes.length > 0xFFFF) {
            throw badExportError(`ZIP entry path exceeds 65535 UTF-8 bytes: '${name}'.`);
        }
        const dataBytes = toUint8Bytes(entry.data);
        if (dataBytes.length > ZIP_MAX_UINT32) {
            throw badExportError(`ZIP entry exceeds ZIP32 4 GiB limit: '${name}'.`, 413);
        }
        const { dosTime, dosDate } = encodeDosDateTimeUtc(entry.mtimeMs ?? defaultMtimeMs);
        prepared.push({
            name,
            nameBytes,
            dataBytes,
            crc: crc32(dataBytes),
            dosTime,
            dosDate,
            localHeaderOffset: 0,
        });
    }

    prepared.sort((a, b) => compareCodePoints(a.name, b.name));

    let totalLocalSize = 0;
    let totalCentralSize = 0;
    for (const item of prepared) {
        item.localHeaderOffset = totalLocalSize;
        totalLocalSize += 30 + item.nameBytes.length + item.dataBytes.length;
        totalCentralSize += 46 + item.nameBytes.length;
    }

    const totalSize = totalLocalSize + totalCentralSize + 22;
    if (totalLocalSize > ZIP_MAX_UINT32 || totalCentralSize > ZIP_MAX_UINT32 || totalSize > ZIP_MAX_UINT32) {
        throw badExportError('ZIP archive exceeds ZIP32 size limit.', 413);
    }

    const out = Buffer.alloc(totalSize);
    let offset = 0;

    // 1. Local File Headers + Stored File Payloads
    for (const item of prepared) {
        out.writeUInt32LE(0x04034B50, offset); offset += 4; // Local file header signature
        out.writeUInt16LE(ZIP_VERSION_EXTRACT, offset); offset += 2;
        out.writeUInt16LE(ZIP_UTF8_FLAG, offset); offset += 2;
        out.writeUInt16LE(ZIP_METHOD_STORE, offset); offset += 2;
        out.writeUInt16LE(item.dosTime, offset); offset += 2;
        out.writeUInt16LE(item.dosDate, offset); offset += 2;
        out.writeUInt32LE(item.crc, offset); offset += 4;
        out.writeUInt32LE(item.dataBytes.length, offset); offset += 4; // Compressed size
        out.writeUInt32LE(item.dataBytes.length, offset); offset += 4; // Uncompressed size
        out.writeUInt16LE(item.nameBytes.length, offset); offset += 2;
        out.writeUInt16LE(0, offset); offset += 2; // Extra field length
        item.nameBytes.copy(out, offset); offset += item.nameBytes.length;
        if (item.dataBytes.length > 0) {
            Buffer.from(item.dataBytes.buffer, item.dataBytes.byteOffset, item.dataBytes.byteLength).copy(out, offset);
            offset += item.dataBytes.length;
        }
    }

    const centralDirOffset = offset;

    // 2. Central Directory File Headers
    for (const item of prepared) {
        out.writeUInt32LE(0x02014B50, offset); offset += 4; // Central file header signature
        out.writeUInt16LE(ZIP_VERSION_MADE_BY_UNIX, offset); offset += 2;
        out.writeUInt16LE(ZIP_VERSION_EXTRACT, offset); offset += 2;
        out.writeUInt16LE(ZIP_UTF8_FLAG, offset); offset += 2;
        out.writeUInt16LE(ZIP_METHOD_STORE, offset); offset += 2;
        out.writeUInt16LE(item.dosTime, offset); offset += 2;
        out.writeUInt16LE(item.dosDate, offset); offset += 2;
        out.writeUInt32LE(item.crc, offset); offset += 4;
        out.writeUInt32LE(item.dataBytes.length, offset); offset += 4;
        out.writeUInt32LE(item.dataBytes.length, offset); offset += 4;
        out.writeUInt16LE(item.nameBytes.length, offset); offset += 2;
        out.writeUInt16LE(0, offset); offset += 2; // Extra field length
        out.writeUInt16LE(0, offset); offset += 2; // File comment length
        out.writeUInt16LE(0, offset); offset += 2; // Disk number start
        out.writeUInt16LE(0, offset); offset += 2; // Internal file attributes
        out.writeUInt32LE(ZIP_UNIX_REGULAR_FILE_ATTRS, offset); offset += 4; // External file attributes
        out.writeUInt32LE(item.localHeaderOffset, offset); offset += 4;
        item.nameBytes.copy(out, offset); offset += item.nameBytes.length;
    }

    const centralDirSize = offset - centralDirOffset;

    // 3. End of Central Directory Record (EOCD)
    out.writeUInt32LE(0x06054B50, offset); offset += 4; // EOCD signature
    out.writeUInt16LE(0, offset); offset += 2; // Disk number
    out.writeUInt16LE(0, offset); offset += 2; // Start disk
    out.writeUInt16LE(prepared.length, offset); offset += 2; // Entries on this disk
    out.writeUInt16LE(prepared.length, offset); offset += 2; // Total entries
    out.writeUInt32LE(centralDirSize, offset); offset += 4;
    out.writeUInt32LE(centralDirOffset, offset); offset += 4;
    out.writeUInt16LE(0, offset); offset += 2; // Comment length

    return out;
}

/**
 * Exports vault `.md` notes as a lossless Markdown Vault `.zip` archive (Store method 0).
 * Preserves relative POSIX paths, YAML frontmatter, and `[[wikilinks]]` byte-for-byte.
 * Defaults to `includeSecrets = true` because Markdown frontmatter preserves `visibility: secret`
 * and `known_by` metadata losslessly; pass `includeSecrets: false` to strip secret notes.
 */
export function exportVaultAsZip(
    notes,
    {
        includeSecrets = true,
        includeDisabled = true,
        candidateHostDirs = [],
    } = {},
) {
    if (!Array.isArray(notes)) {
        throw badExportError('notes must be an array.');
    }

    const sorted = notes
        .map(note => {
            if (!note || typeof note !== 'object') {
                throw badExportError('Each note entry must be an object.');
            }
            const relPath = normalizeZipEntryPath(note.relPath);
            const rawBytes = note.rawBytes !== undefined
                ? toUint8Bytes(note.rawBytes)
                : Buffer.from(String(note.content ?? ''), 'utf8');
            const utf8Content = typeof note.content === 'string'
                ? note.content
                : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString('utf8');
            return {
                relPath,
                rawBytes,
                content: utf8Content,
                disabled: Boolean(note.disabled),
                mtimeMs: note.mtimeMs,
            };
        })
        .sort((a, b) => compareCodePoints(a.relPath, b.relPath));

    const zipEntries = [];
    let secretCount = 0;
    let skippedSecretCount = 0;
    let skippedDisabledCount = 0;

    for (const note of sorted) {
        const inspected = inspectMarkdownNote({
            relPath: note.relPath,
            content: note.content,
            candidateHostDirs,
        });
        const isSecret = isNoteSecretFailClosed(inspected);
        if (isSecret) {
            secretCount += 1;
            if (!includeSecrets) {
                skippedSecretCount += 1;
                continue;
            }
        }
        const isDisabled = inspected.properties.rag === false || note.disabled;
        if (isDisabled && !includeDisabled) {
            skippedDisabledCount += 1;
            continue;
        }
        zipEntries.push({
            name: note.relPath,
            data: note.rawBytes,
            mtimeMs: note.mtimeMs,
        });
    }

    const zipBytes = buildZipArchive(zipEntries);
    return {
        zipBytes,
        exportedCount: zipEntries.length,
        skippedSecretCount,
        secretCount,
        skippedDisabledCount,
    };
}

/**
 * Exports vault notes as a SillyTavern World Info (Lorebook) `.json` payload.
 * Excludes `visibility: secret` notes by default (`includeSecrets = false`).
 */
export function exportVaultAsLorebook(
    notes,
    {
        includeSecrets = false,
        includeDisabled = true,
        candidateHostDirs = [],
    } = {},
) {
    const result = convertMarkdownNotesToLorebook(notes, {
        includeSecrets,
        includeDisabled,
        candidateHostDirs,
    });
    return {
        ...result,
        jsonText: `${JSON.stringify(result.lorebook, null, 2)}\n`,
    };
}

function slugifyTocAnchor(rawTitle) {
    const clean = String(rawTitle ?? '')
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
    return clean || 'section';
}

function normalizeHandbookBody(rawBody, noteTitle) {
    const lines = String(rawBody ?? '').replace(/\r\n/g, '\n').trim().split('\n');
    if (lines.length === 1 && lines[0] === '') return '';

    const normalizedTitle = String(noteTitle ?? '').trim().toLowerCase();
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    let strippedLeadingH1 = false;
    const out = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!inFence) {
            const fenceOpen = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
            if (fenceOpen && !(fenceOpen[1][0] === '`' && fenceOpen[2].includes('`'))) {
                inFence = true;
                fenceChar = fenceOpen[1][0];
                fenceLen = fenceOpen[1].length;
                out.push(line);
                continue;
            }
            const headingMatch = line.match(/^(#{1,6})(\s+)(.*)$/);
            if (headingMatch) {
                const hashes = headingMatch[1];
                const text = headingMatch[3].trim();
                if (!strippedLeadingH1 && out.every(l => !l.trim()) && hashes.length === 1 && text.toLowerCase() === normalizedTitle) {
                    strippedLeadingH1 = true;
                    continue;
                }
                const nextLevel = Math.min(6, Math.max(3, hashes.length + 1));
                out.push(`${'#'.repeat(nextLevel)} ${text}`);
                continue;
            }
            out.push(line);
        } else {
            out.push(line);
            const fenceClose = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
            if (fenceClose && fenceClose[1][0] === fenceChar && fenceClose[1].length >= fenceLen) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
        }
    }

    return out.join('\n').trim();
}

function cleanSingleLineMeta(val) {
    return String(val ?? '')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Exports vault notes as a single combined Markdown Handbook with a generated Table of Contents.
 * Excludes `visibility: secret` notes and disabled notes by default (`includeSecrets = false`,
 * `includeDisabled = false`).
 */
export function exportVaultAsMarkdown(
    notes,
    {
        vaultId = 'vault',
        includeSecrets = false,
        includeDisabled = false,
        candidateHostDirs = [],
    } = {},
) {
    if (!Array.isArray(notes)) {
        throw badExportError('notes must be an array.');
    }

    const sorted = notes
        .map((note, idx) => {
            if (!note || typeof note !== 'object') {
                throw badExportError(`notes[${idx}] must be an object.`);
            }
            if (note.relPath !== undefined && note.relPath !== null && typeof note.relPath !== 'string') {
                throw badExportError(`notes[${idx}].relPath must be a string when provided.`);
            }
            if (note.content !== undefined && note.content !== null && typeof note.content !== 'string') {
                throw badExportError(`notes[${idx}].content must be a string when provided.`);
            }
            const relPath = String(note.relPath ?? `note-${idx}.md`)
                .replace(/\\/g, '/')
                .replace(/^\/+/, '')
                .trim() || `note-${idx}.md`;
            return {
                relPath,
                content: String(note.content ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'),
                disabled: Boolean(note.disabled),
                pinned: note.pinned === true,
                unpinned: note.unpinned === true,
            };
        })
        .sort((a, b) => compareCodePoints(a.relPath, b.relPath));

    let secretCount = 0;
    let skippedSecretCount = 0;
    let skippedDisabledCount = 0;
    const included = [];
    const anchorCounts = new Map();

    for (const note of sorted) {
        const inspected = inspectMarkdownNote({
            relPath: note.relPath,
            content: note.content,
            candidateHostDirs,
        });
        const isSecret = isNoteSecretFailClosed(inspected);
        if (isSecret) {
            secretCount += 1;
            if (!includeSecrets) {
                skippedSecretCount += 1;
                continue;
            }
        }
        const isDisabled = inspected.properties.rag === false || note.disabled;
        if (isDisabled && !includeDisabled) {
            skippedDisabledCount += 1;
            continue;
        }

        const fileStem = path.posix.basename(note.relPath, path.posix.extname(note.relPath)) || 'Untitled';
        const title = cleanSingleLineMeta(
            inspected.properties.title || extractFirstH1OutsideFences(inspected.body) || fileStem,
        ) || fileStem;
        const entityType = cleanSingleLineMeta(inspected.properties.type || 'note').toLowerCase() || 'note';
        const aliases = (inspected.properties.aliases || []).map(cleanSingleLineMeta).filter(Boolean);
        const tags = (inspected.properties.tags || []).map(cleanSingleLineMeta).filter(Boolean);
        const summary = cleanSingleLineMeta(inspected.properties.summary);
        const yamlConstant = inspected.properties.constant === true;
        const isPinned = note.pinned ? true : (note.unpinned ? false : yamlConstant);

        const baseAnchor = slugifyTocAnchor(title);
        const prevCount = anchorCounts.get(baseAnchor) ?? 0;
        anchorCounts.set(baseAnchor, prevCount + 1);
        const anchor = prevCount === 0 ? baseAnchor : `${baseAnchor}-${prevCount + 1}`;

        included.push({
            relPath: note.relPath,
            title,
            anchor,
            entityType,
            aliases,
            tags,
            summary,
            isSecret,
            isDisabled,
            isPinned,
            body: normalizeHandbookBody(inspected.body, title),
        });
    }

    const safeVaultHeading = cleanSingleLineMeta(vaultId) || 'Vault';
    const lines = [
        `# ${safeVaultHeading} — World Handbook`,
        '',
        `> Exported from RavenVault · ${included.length} ${included.length === 1 ? 'note' : 'notes'}`,
        '',
    ];

    if (included.length === 0) {
        lines.push('_No notes included in this export._', '');
        return {
            markdown: `${lines.join('\n')}`,
            exportedCount: 0,
            skippedSecretCount,
            secretCount,
            skippedDisabledCount,
        };
    }

    lines.push('## Table of Contents', '');
    for (const item of included) {
        const typeSuffix = item.entityType && item.entityType !== 'note' ? ` *(${item.entityType})*` : '';
        const tocTitle = item.title.replace(/[\[\]]/g, '\\$&');
        lines.push(`- [${tocTitle}](#${item.anchor})${typeSuffix}`);
    }
    lines.push('');

    for (const item of included) {
        lines.push('---', '', `## ${item.title}`, '');
        const metaParts = [`Source: \`${item.relPath}\``];
        if (item.entityType && item.entityType !== 'note') metaParts.push(`Type: ${item.entityType}`);
        if (item.aliases.length > 0) metaParts.push(`Aliases: ${item.aliases.join(', ')}`);
        if (item.tags.length > 0) metaParts.push(`Tags: ${item.tags.join(', ')}`);
        if (item.isPinned) metaParts.push('Always Active');
        if (item.isSecret) metaParts.push('Secret');
        if (item.isDisabled) metaParts.push('Disabled');
        lines.push(`*${metaParts.join(' · ')}*`, '');

        if (item.summary) {
            lines.push(`> ${item.summary}`, '');
        }
        if (item.body) {
            lines.push(item.body, '');
        }
    }

    return {
        markdown: `${lines.join('\n').trimEnd()}\n`,
        exportedCount: included.length,
        skippedSecretCount,
        secretCount,
        skippedDisabledCount,
    };
}
