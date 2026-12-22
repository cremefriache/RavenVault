/**
 * Standalone integrity & manifest check shipped in `cremefriache/RavenVault` (`npm run check`).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function walkWorkspaceFiles(dir, prefix = '') {
    const out = [];
    for (const item of await readdir(dir, { withFileTypes: true })) {
        if (!prefix && (item.name === '.git' || item.name === 'node_modules')) continue;
        const rel = prefix ? `${prefix}/${item.name}` : item.name;
        const abs = path.join(dir, item.name);
        const st = await lstat(abs);
        assert(!st.isSymbolicLink(), `Unexpected symlink: ${rel}`);
        if (item.isDirectory()) {
            out.push(...await walkWorkspaceFiles(abs, rel));
        } else {
            out.push(rel);
        }
    }
    return out.sort();
}

const inventory = JSON.parse(await readFile(path.join(ROOT, 'public-export.json'), 'utf8'));
assert.equal(inventory.schemaVersion, 1);

const actualFiles = await walkWorkspaceFiles(ROOT);
const expectedFiles = Object.keys(inventory.files).concat('public-export.json').sort();
assert.deepEqual(actualFiles, expectedFiles, 'Workspace files differ from public-export.json inventory.');

for (const [rel, meta] of Object.entries(inventory.files)) {
    const bytes = await readFile(path.join(ROOT, rel));
    assert.equal(bytes.length, meta.bytes, `Byte size mismatch in ${rel}`);
    assert.equal(sha(bytes), meta.sha256, `SHA-256 mismatch in ${rel}`);
}

const manifest = JSON.parse(await readFile(path.join(ROOT, 'manifest.json'), 'utf8'));
assert.equal(manifest.display_name, 'RavenVault');
assert.equal(manifest.version, inventory.version);
assert.equal(sha(await readFile(path.join(ROOT, manifest.js))), inventory.runtimeSha256);

console.log(JSON.stringify({
    ok: true,
    version: inventory.version,
    files: actualFiles.length,
    runtimeSha256: inventory.runtimeSha256,
}, null, 2));
