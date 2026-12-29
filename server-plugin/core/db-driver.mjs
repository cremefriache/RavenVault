/**
 * Native Node.js `node:sqlite` Database Driver (default runtime).
 *
 * Aliased to `tools/nimo-build/adapters/db-driver.nimo.mjs` during NimoFramework CJS builds
 * so `server.cjs` never emits a `require('node:sqlite')` call.
 */
import { DatabaseSync } from 'node:sqlite';

export const isEphemeralDbDriver = false;

/**
 * Opens a synchronous SQLite handle compatible with `node:sqlite`'s `DatabaseSync`.
 * @param {string} dbPath
 * @param {object} [options]
 * @returns {Promise<DatabaseSync>}
 */
export async function openDatabase(dbPath, options = undefined) {
    return options !== undefined ? new DatabaseSync(dbPath, options) : new DatabaseSync(dbPath);
}
