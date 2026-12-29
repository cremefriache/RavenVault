/**
 * Outbound URL & SSRF Network Guard (Node.js default runtime).
 *
 * Uses `node:dns` and `node:net` to block private, loopback, link-local, CGNAT, and
 * IPv4-mapped/translated IPv6 addresses except for explicitly allowlisted local LLM ports.
 *
 * Aliased to `tools/nimo-build/adapters/net-guard.nimo.mjs` during NimoFramework CJS builds
 * so `server.cjs` never emits `require('node:dns')` or `require('node:net')` calls.
 */
import dns from 'node:dns';
import net from 'node:net';

const LOCAL_LLM_PORTS = [5001, 5011, 11434, 1234, 8080, 5000];
const DEFAULT_ALLOWED_COMPILER_ORIGINS = new Set(
    LOCAL_LLM_PORTS.flatMap(port => [
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `http://[::1]:${port}`,
    ]),
);
const DEFAULT_ALLOWED_EMBEDDER_ORIGINS = new Set(
    LOCAL_LLM_PORTS.flatMap(port => [
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `http://[::1]:${port}`,
    ]),
);

export function parseIpv4ToUint32(ip) {
    if (typeof ip !== 'string') return null;
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let out = 0;
    for (const part of parts) {
        // Reject leading zeros (e.g., `012.0.0.1`) to prevent octal-confusion SSRF bypasses.
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const n = Number(part);
        if (n > 255) return null;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}

export function isBlockedIpv4(ip) {
    const n = parseIpv4ToUint32(ip);
    if (n === null) return true;
    const a = (n >>> 24) & 0xff;
    const b = (n >>> 16) & 0xff;
    const c = (n >>> 8) & 0xff;

    if (a === 0) return true; // 0.0.0.0/8 (unspecified / "this network")
    if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
    return false;
}

export function parseIpv6Groups(rawIp) {
    if (typeof rawIp !== 'string') return null;
    const ip = rawIp.split('%')[0].toLowerCase();
    const doubleColonIdx = ip.indexOf('::');
    let leftParts = [];
    let rightParts = [];
    if (doubleColonIdx >= 0) {
        if (ip.indexOf('::', doubleColonIdx + 2) >= 0) return null;
        const leftStr = ip.slice(0, doubleColonIdx);
        const rightStr = ip.slice(doubleColonIdx + 2);
        leftParts = leftStr ? leftStr.split(':') : [];
        rightParts = rightStr ? rightStr.split(':') : [];
    } else {
        leftParts = ip.split(':');
    }

    const expandEmbeddedIpv4 = parts => {
        if (parts.length === 0) return parts;
        const last = parts[parts.length - 1];
        if (!last.includes('.')) return parts;
        const v4 = parseIpv4ToUint32(last);
        if (v4 === null) return null;
        const hi = ((v4 >>> 16) & 0xffff).toString(16);
        const lo = (v4 & 0xffff).toString(16);
        return [...parts.slice(0, -1), hi, lo];
    };

    if (doubleColonIdx >= 0) {
        rightParts = expandEmbeddedIpv4(rightParts);
        if (!rightParts) return null;
        if (leftParts.some(p => p.includes('.'))) return null;
    } else {
        leftParts = expandEmbeddedIpv4(leftParts);
        if (!leftParts) return null;
    }

    const totalExplicit = leftParts.length + rightParts.length;
    if (doubleColonIdx >= 0 ? totalExplicit >= 8 : totalExplicit !== 8) {
        return null;
    }

    const missing = doubleColonIdx >= 0 ? 8 - totalExplicit : 0;
    const allParts = [
        ...leftParts,
        ...Array.from({ length: missing }, () => '0'),
        ...rightParts,
    ];
    const groups = new Uint16Array(8);
    for (let i = 0; i < 8; i++) {
        if (!/^[0-9a-f]{1,4}$/.test(allParts[i])) return null;
        groups[i] = Number.parseInt(allParts[i], 16);
    }
    return groups;
}

function groupsToIpv4String(hi, lo) {
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIpv6(ip) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;

    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // ::/128 (unspecified), ::1/128 (loopback), and deprecated RFC 4291 IPv4-compatible ::/96
    if (allZeroPrefix6) return true;
    // IPv4-mapped ::ffff:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
        return isBlockedIpv4(groupsToIpv4String(g[6], g[7]));
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
        return isBlockedIpv4(groupsToIpv4String(g[6], g[7]));
    }
    // Local-use NAT64 64:ff9b:1::/48 (RFC 8215) is private/non-public
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
    // Well-known NAT64 64:ff9b::/96 (RFC 6052)
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isBlockedIpv4(groupsToIpv4String(g[6], g[7]));
    }
    // Documentation prefix 2001:db8::/32 (RFC 3849)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // 6to4 2002::/16
    if (g[0] === 0x2002) {
        return isBlockedIpv4(groupsToIpv4String(g[1], g[2]));
    }
    // Teredo 2001::/32 (client IPv4 obfuscated in g[6], g[7] ^ 0xffff)
    if (g[0] === 0x2001 && g[1] === 0x0000) {
        return isBlockedIpv4(groupsToIpv4String(g[6] ^ 0xffff, g[7] ^ 0xffff));
    }
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // Deprecated site-local fec0::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
}

export function isBlockedIp(rawIp) {
    if (typeof rawIp !== 'string') return true;
    const ip = rawIp.split('%')[0].trim();
    const version = net.isIP(ip);
    if (version === 4) return isBlockedIpv4(ip);
    if (version === 6) return isBlockedIpv6(ip);
    return true;
}

export function getAllowedCompilerOrigins() {
    const origins = new Set(DEFAULT_ALLOWED_COMPILER_ORIGINS);
    const primary = String(process.env.RAVENVAULT_ALLOWED_COMPILER_ORIGINS ?? '').trim();
    const raw = primary || String(process.env.ST_VAULT_RAG_ALLOWED_COMPILER_ORIGINS ?? '').trim();
    if (!raw) return origins;
    for (const token of raw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
        try {
            const parsed = new URL(token);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                origins.add(parsed.origin);
            }
        } catch {
            // Ignore malformed whitelist entries.
        }
    }
    return origins;
}

export async function validateCompilerApiBaseUrl(req, rawUrl, { isAdminAuthorized } = {}) {
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        const err = new Error('Invalid compiler apiBaseUrl.');
        err.statusCode = 400;
        throw err;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        const err = new Error('Compiler apiBaseUrl must use http: or https:.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.username || parsed.password) {
        const err = new Error('Compiler apiBaseUrl must not contain embedded credentials.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.search || parsed.hash) {
        const err = new Error('Compiler apiBaseUrl must not contain query parameters or hash fragments.');
        err.statusCode = 400;
        throw err;
    }

    const allowedOrigins = getAllowedCompilerOrigins();
    if (allowedOrigins.has(parsed.origin)) {
        return parsed.toString().replace(/\/+$/, '');
    }

    if (typeof isAdminAuthorized === 'function' && !(await isAdminAuthorized(req))) {
        const err = new Error('Admin privileges are required to use custom compiler API endpoints.');
        err.statusCode = 403;
        throw err;
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
    if (
        !host
        || host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || host.endsWith('.internal')
    ) {
        const err = new Error(`Blocked private/local compiler hostname '${host}'.`);
        err.statusCode = 403;
        throw err;
    }

    if (net.isIP(host) !== 0) {
        if (isBlockedIp(host)) {
            const err = new Error(`Blocked private/reserved compiler IP '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
        return parsed.toString().replace(/\/+$/, '');
    }

    let resolvedAddrs;
    try {
        resolvedAddrs = await dns.promises.lookup(host, { all: true });
    } catch {
        const err = new Error(`Unable to resolve compiler API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    if (!Array.isArray(resolvedAddrs) || resolvedAddrs.length === 0) {
        const err = new Error(`Unable to resolve compiler API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    for (const entry of resolvedAddrs) {
        if (isBlockedIp(entry?.address)) {
            const err = new Error(`Blocked private/reserved IP resolved for compiler host '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
    }

    return parsed.toString().replace(/\/+$/, '');
}

export function getAllowedEmbedderOrigins() {
    const origins = new Set(DEFAULT_ALLOWED_EMBEDDER_ORIGINS);
    const primary = String(process.env.RAVENVAULT_ALLOWED_EMBEDDER_ORIGINS ?? '').trim();
    const raw = primary || String(process.env.ST_VAULT_RAG_ALLOWED_EMBEDDER_ORIGINS ?? '').trim();
    if (!raw) return origins;
    for (const token of raw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
        try {
            const parsed = new URL(token);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                origins.add(parsed.origin);
            }
        } catch {
            // Ignore malformed whitelist entries.
        }
    }
    return origins;
}

export async function validateEmbedderApiBaseUrl(req, rawUrl, { isAdminAuthorized } = {}) {
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!trimmed) {
        const err = new Error('embedderApiUrl is required when embedderMode is openai.');
        err.statusCode = 400;
        throw err;
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        const err = new Error('Invalid embedderApiUrl.');
        err.statusCode = 400;
        throw err;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        const err = new Error('embedderApiUrl must use http: or https:.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.username || parsed.password) {
        const err = new Error('embedderApiUrl must not contain embedded credentials.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.search || parsed.hash) {
        const err = new Error('embedderApiUrl must not contain query parameters or hash fragments.');
        err.statusCode = 400;
        throw err;
    }

    const allowedOrigins = getAllowedEmbedderOrigins();
    if (allowedOrigins.has(parsed.origin)) {
        return parsed.toString().replace(/\/+$/, '');
    }

    if (typeof isAdminAuthorized === 'function' && !(await isAdminAuthorized(req))) {
        const err = new Error('Admin privileges are required to use custom embedder API endpoints.');
        err.statusCode = 403;
        throw err;
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
    if (
        !host
        || host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || host.endsWith('.internal')
    ) {
        const err = new Error(`Blocked private/local embedder hostname '${host}'.`);
        err.statusCode = 403;
        throw err;
    }

    if (net.isIP(host) !== 0) {
        if (isBlockedIp(host)) {
            const err = new Error(`Blocked private/reserved embedder IP '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
        return parsed.toString().replace(/\/+$/, '');
    }

    let resolvedAddrs;
    try {
        resolvedAddrs = await dns.promises.lookup(host, { all: true });
    } catch {
        const err = new Error(`Unable to resolve embedder API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    if (!Array.isArray(resolvedAddrs) || resolvedAddrs.length === 0) {
        const err = new Error(`Unable to resolve embedder API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    for (const entry of resolvedAddrs) {
        if (isBlockedIp(entry?.address)) {
            const err = new Error(`Blocked private/reserved IP resolved for embedder host '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
    }

    return parsed.toString().replace(/\/+$/, '');
}
