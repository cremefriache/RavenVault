/**
 * Host `yaml` Engine Resolver (Node.js default runtime).
 *
 * Dynamically resolves `yaml` from SillyTavern's `node_modules` via `node:module` `createRequire`
 * when available, falling back to the strict 0-dependency YAML engine in `core/markdown-parser.mjs`.
 *
 * Aliased to `tools/nimo-build/adapters/yaml-engine.nimo.mjs` during NimoFramework CJS builds
 * so `server.cjs` never emits a `require('node:module')` call.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

let cachedYamlEngine = undefined;

export function resolveHostYamlEngine({
    candidateHostDirs = [],
    fallbackParse,
    fallbackStringify,
} = {}) {
    const extraDirs = Array.isArray(candidateHostDirs) ? candidateHostDirs.filter(Boolean) : [];
    if (cachedYamlEngine !== undefined) {
        if (!cachedYamlEngine.isFallback || extraDirs.length === 0) {
            return cachedYamlEngine;
        }
    }

    const roots = [
        process.cwd(),
        ...extraDirs,
        process.env.SILLYTAVERN_DIR || '',
    ];

    for (const root of roots) {
        const pkgPath = path.join(root, 'package.json');
        if (!existsSync(pkgPath)) continue;
        try {
            const req = createRequire(pkgPath);
            const YAML = req('yaml');
            if (typeof YAML?.parse === 'function' && typeof YAML?.stringify === 'function') {
                cachedYamlEngine = {
                    parse: text => YAML.parse(text),
                    stringify: obj => YAML.stringify(obj),
                    isFallback: false,
                };
                return cachedYamlEngine;
            }
        } catch {
            // Try next candidate root.
        }
    }

    cachedYamlEngine = {
        parse: fallbackParse,
        stringify: fallbackStringify,
        isFallback: true,
    };
    return cachedYamlEngine;
}
