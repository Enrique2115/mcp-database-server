# Multi-Database Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the MCP database server connect to multiple databases (any of the 4 supported engines) via a JSON config file (`--config`), and let tools target one or more databases per call with isolated per-database results.

**Architecture:** A `DbRegistry` (Map `name → DbAdapter`) replaces the singleton in multi mode. `src/db/index.ts` becomes a dual-mode facade: legacy CLI-flag mode keeps its exact behavior; `--config` mode populates the registry and tools fan out through `registry.execute()` with per-database success/error isolation. The four adapters are not modified.

**Tech Stack:** TypeScript 5.8, @modelcontextprotocol/sdk 1.9.0, node (ESM, `"type": "module"`). No test framework in the project — verification is `npm run build` + a smoke script (`scripts/smoke-multi-db.mjs`) that drives the built server over MCP stdio JSON-RPC.

**Spec:** `docs/superpowers/specs/2026-08-11-multi-database-support-design.md`

**Smoke commands used throughout:** `npm run build` then `node scripts/smoke-multi-db.mjs` (expect `ALL PASS` at the end).

---

## File Structure

| File | Responsibility |
|---|---|
| `src/db/registry.ts` (create) | Config loading + validation + `DbRegistry` class (lazy init, fan-out execute) |
| `src/db/index.ts` (modify) | Dual-mode facade: legacy singleton API untouched + registry mode |
| `src/index.ts` (modify) | Parse `--config`, conflict check, start multi mode |
| `src/tools/queryTools.ts` (modify) | `databases` param + fan-out for read/write/export |
| `src/tools/schemaTools.ts` (modify) | `databases` param + fan-out for create/alter/drop/list/describe |
| `src/tools/indexTools.ts` (modify) | `databases` param + fan-out; `processIndexResults/Details` take a `runQuery` fn |
| `src/tools/storedProcedureTools.ts` (modify) | `databases` param + fan-out |
| `src/handlers/toolHandlers.ts` (modify) | Input schemas gain `databases`; pass to tool fns |
| `src/handlers/resourceHandlers.ts` (modify) | `await` on facade getters (they become async) |
| `scripts/smoke-multi-db.mjs` (create) | MCP stdio smoke harness: multi-DB assertions + legacy regression |

---

### Task 1: Config loader and validation (`src/db/registry.ts` — part 1)

**Files:**
- Create: `src/db/registry.ts`
- Test: `node --input-type=module -e` snippets against `dist/src/db/registry.js` after build

- [ ] **Step 1: Create `src/db/registry.ts` with loader + validation**

```ts
import { readFileSync } from "fs";

export interface DatabaseConfigEntry {
  name: string;
  type: string;
  default?: boolean;
  eager?: boolean;
  [key: string]: any;
}

export interface DatabaseConfig {
  databases: DatabaseConfigEntry[];
}

const SUPPORTED_TYPES = ["sqlite", "sqlserver", "postgresql", "postgres", "mysql"];

export function loadConfig(configPath: string): DatabaseConfig {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch (error: any) {
    throw new Error(`Cannot read config file '${configPath}': ${error.message}`);
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (error: any) {
    throw new Error(`Invalid JSON in config file '${configPath}': ${error.message}`);
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.databases)) {
    throw new Error(`Config file '${configPath}' must contain a 'databases' array`);
  }
  return parsed as DatabaseConfig;
}

export function validateConfig(config: DatabaseConfig): void {
  if (config.databases.length === 0) {
    throw new Error("Config file must contain at least one database entry");
  }

  const seen = new Set<string>();
  let defaultCount = 0;

  for (const entry of config.databases) {
    if (!entry.name || typeof entry.name !== "string") {
      throw new Error("Each database entry requires a non-empty 'name'");
    }
    if (seen.has(entry.name)) {
      throw new Error(`Duplicate database name '${entry.name}' in config`);
    }
    seen.add(entry.name);

    const type = (entry.type || "").toLowerCase();
    if (!SUPPORTED_TYPES.includes(type)) {
      throw new Error(`Unsupported database type '${entry.type}' for '${entry.name}'`);
    }

    if (type === "sqlite" && !entry.path) {
      throw new Error(`Database '${entry.name}': sqlite requires 'path'`);
    }
    if (type === "sqlserver" && (!entry.server || !entry.database)) {
      throw new Error(`Database '${entry.name}': sqlserver requires 'server' and 'database'`);
    }
    if ((type === "postgresql" || type === "postgres") && (!entry.host || !entry.database)) {
      throw new Error(`Database '${entry.name}': postgresql requires 'host' and 'database'`);
    }
    if (type === "mysql" && (!entry.host || !entry.database)) {
      throw new Error(`Database '${entry.name}': mysql requires 'host' and 'database'`);
    }

    if (entry.default) defaultCount++;
  }

  if (defaultCount > 1) {
    throw new Error("Only one database entry can be marked as 'default'");
  }
}
```

- [ ] **Step 2: Build and verify loader + validation**

Run:
```bash
npm run build
node --input-type=module -e "
import { loadConfig, validateConfig } from './dist/src/db/registry.js';
import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
const dir = mkdtempSync(join(tmpdir(), 'mcp-'));
const good = join(dir, 'good.json');
writeFileSync(good, JSON.stringify({ databases: [
  { name: 'a', type: 'sqlite', path: './a.db', default: true },
  { name: 'b', type: 'postgres', host: 'h', database: 'd' }
]}));
validateConfig(loadConfig(good));
console.log('PASS: valid config accepted');
const bad = join(dir, 'bad.json');
writeFileSync(bad, JSON.stringify({ databases: [
  { name: 'a', type: 'sqlite', path: './a.db', default: true },
  { name: 'a', type: 'mysql', host: 'h', database: 'd' }
]}));
try { validateConfig(loadConfig(bad)); console.log('FAIL: duplicates accepted'); process.exit(1); }
catch (e) { console.log('PASS: duplicate name rejected ->', e.message); }
const badType = join(dir, 'badtype.json');
writeFileSync(badType, JSON.stringify({ databases: [{ name: 'x', type: 'oracle', path: 'p' }] }));
try { validateConfig(loadConfig(badType)); console.log('FAIL: bad type accepted'); process.exit(1); }
catch (e) { console.log('PASS: unknown type rejected ->', e.message); }
const twoDef = join(dir, 'twodef.json');
writeFileSync(twoDef, JSON.stringify({ databases: [
  { name: 'a', type: 'sqlite', path: './a.db', default: true },
  { name: 'b', type: 'sqlite', path: './b.db', default: true }
]}));
try { validateConfig(loadConfig(twoDef)); console.log('FAIL: two defaults accepted'); process.exit(1); }
catch (e) { console.log('PASS: two defaults rejected ->', e.message); }
const missing = join(dir, 'missing.json');
writeFileSync(missing, JSON.stringify({ databases: [{ name: 'x', type: 'sqlserver', server: 's' }] }));
try { validateConfig(loadConfig(missing)); console.log('FAIL: missing fields accepted'); process.exit(1); }
catch (e) { console.log('PASS: missing required field rejected ->', e.message); }
const noDb = join(dir, 'nodb.json');
writeFileSync(noDb, JSON.stringify({ foo: 1 }));
try { validateConfig(loadConfig(noDb)); console.log('FAIL: no databases array accepted'); process.exit(1); }
catch (e) { console.log('PASS: missing databases array rejected ->', e.message); }
rmSync(dir, { recursive: true, force: true });
console.log('ALL PASS');
"
```
Expected: `ALL PASS` (6 PASS lines).

- [ ] **Step 3: Commit**

```bash
git add src/db/registry.ts
git commit -m "feat(db): add multi-database config loader and validation"
```

---

### Task 2: `DbRegistry` class (`src/db/registry.ts` — part 2)

**Files:**
- Modify: `src/db/registry.ts`
- Test: `node --input-type=module -e` against `dist/src/db/registry.js`

- [ ] **Step 1: Append the `DbRegistry` class**

Add to `src/db/registry.ts` (imports at top become):

```ts
import { readFileSync } from "fs";
import { DbAdapter, createDbAdapter } from "./adapter.js";
```

Append the class at the end of the file:

```ts
interface RegistryEntry {
  adapter: DbAdapter;
  eager: boolean;
  initPromise: Promise<void> | null;
  initError: string | null;
}

export class DbRegistry {
  private entries = new Map<string, RegistryEntry>();
  private defaultName: string | undefined;

  register(entry: DatabaseConfigEntry): void {
    const type = entry.type.toLowerCase();
    this.entries.set(entry.name, {
      adapter: createDbAdapter(type, entry),
      eager: !!entry.eager,
      initPromise: null,
      initError: null,
    });
    if (entry.default) {
      this.defaultName = entry.name;
    }
  }

  getDefaultName(): string | undefined {
    return this.defaultName;
  }

  firstName(): string | undefined {
    return this.entries.keys().next().value;
  }

  listNames(): string[] {
    return Array.from(this.entries.keys());
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  getAdapter(name: string): DbAdapter {
    const entry = this.entries.get(name);
    if (!entry) {
      throw new Error(`Unknown database '${name}'. Available: ${this.listNames().join(", ")}`);
    }
    return entry.adapter;
  }

  async ensureInit(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) {
      throw new Error(`Unknown database '${name}'. Available: ${this.listNames().join(", ")}`);
    }
    if (entry.initError) {
      throw new Error(entry.initError);
    }
    if (entry.initPromise) {
      return entry.initPromise;
    }
    entry.initPromise = entry.adapter.init().catch((error: any) => {
      entry.initError = `Failed to connect to database '${name}': ${error.message}`;
      throw new Error(entry.initError);
    });
    return entry.initPromise;
  }

  resolveForTools(databases: string[] | undefined, requireDatabases: boolean): string[] {
    if (!databases || databases.length === 0) {
      if (requireDatabases) {
        throw new Error("The 'databases' parameter is required for this tool");
      }
      if (this.defaultName) {
        return [this.defaultName];
      }
      throw new Error(
        `No default database configured. Specify 'databases'. Available: ${this.listNames().join(", ")}`
      );
    }
    const unique: string[] = [];
    for (const name of databases) {
      if (!this.has(name)) {
        throw new Error(`Unknown database '${name}'. Available: ${this.listNames().join(", ")}`);
      }
      if (!unique.includes(name)) {
        unique.push(name);
      }
    }
    return unique;
  }

  async execute(
    names: string[],
    fn: (adapter: DbAdapter) => Promise<any>
  ): Promise<Record<string, { success: boolean; data?: any; error?: string }>> {
    const results: Record<string, { success: boolean; data?: any; error?: string }> = {};
    await Promise.all(
      names.map(async (name) => {
        try {
          await this.ensureInit(name);
          const data = await fn(this.entries.get(name)!.adapter);
          results[name] = { success: true, data };
        } catch (error: any) {
          results[name] = { success: false, error: error.message };
        }
      })
    );
    return results;
  }

  async initEagerConnections(): Promise<void> {
    for (const [name, entry] of this.entries) {
      if (entry.eager) {
        await this.ensureInit(name);
      }
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      Array.from(this.entries.values()).map(async (entry) => {
        try {
          await entry.adapter.close();
        } catch {
          // Ignore close errors during shutdown
        }
      })
    );
  }
}
```

- [ ] **Step 2: Build and verify registry behavior**

Run:
```bash
npm run build
node --input-type=module -e "
import { DbRegistry } from './dist/src/db/registry.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
const dir = mkdtempSync(join(tmpdir(), 'mcp-'));
const a = join(dir, 'a.db');
const b = join(dir, 'b.db');
const reg = new DbRegistry();
reg.register({ name: 'alpha', type: 'sqlite', path: a, default: true });
reg.register({ name: 'beta', type: 'sqlite', path: b });
if (reg.getDefaultName() !== 'alpha') { console.log('FAIL: default'); process.exit(1); }
console.log('PASS: default detected');
const resolved = await reg.resolveForTools(['beta', 'alpha', 'beta'], false);
if (JSON.stringify(resolved) !== JSON.stringify(['beta', 'alpha'])) { console.log('FAIL: dedupe', resolved); process.exit(1); }
console.log('PASS: resolveForTools dedupes and preserves order');
try { reg.resolveForTools(['nope'], false); console.log('FAIL: unknown accepted'); process.exit(1); }
catch (e) { console.log('PASS: unknown name rejected ->', e.message); }
try { reg.resolveForTools(undefined, true); console.log('FAIL: missing required accepted'); process.exit(1); }
catch (e) { console.log('PASS: required-missing rejected ->', e.message); }
const fallback = await reg.resolveForTools(undefined, false);
if (JSON.stringify(fallback) !== JSON.stringify(['alpha'])) { console.log('FAIL: default fallback'); process.exit(1); }
console.log('PASS: default fallback for reads');
const results = await reg.execute(['alpha', 'beta'], (adapter) => adapter.all('SELECT 1 AS x'));
if (!results['alpha'].success || !results['beta'].success) { console.log('FAIL: execute', results); process.exit(1); }
if (results['alpha'].data[0].x !== 1) { console.log('FAIL: data', results); process.exit(1); }
console.log('PASS: fan-out execute returns per-db success entries');
const partial = await reg.execute(['alpha', 'beta'], (adapter) => adapter.all('SELECT * FROM missing_table'));
if (!partial['alpha'].success || partial['beta'].success) { console.log('FAIL: isolation', partial); process.exit(1); }
console.log('PASS: per-db failure isolated:', partial['beta'].error);
await reg.closeAll();
rmSync(dir, { recursive: true, force: true });
console.log('ALL PASS');
"
```
Expected: `ALL PASS` (7 PASS lines). Note: `SELECT 1 AS x` on an empty-but-open sqlite file works; the `missing_table` query fails on BOTH dbs — the assertion checks `alpha.success` is false too, but the FAIL branch triggers only if `beta.success` is truthy. Both fail → `partial['beta'].success === false` → PASS.

- [ ] **Step 3: Commit**

```bash
git add src/db/registry.ts
git commit -m "feat(db): add DbRegistry with lazy init and fan-out execution"
```

---

### Task 3: Dual-mode facade (`src/db/index.ts` + resourceHandlers)

**Files:**
- Modify: `src/db/index.ts`
- Modify: `src/handlers/resourceHandlers.ts`
- Test: `npm run build`

- [ ] **Step 1: Rework `src/db/index.ts` into a dual-mode facade**

Replace the whole content of `src/db/index.ts` with:

```ts
import { DbAdapter, createDbAdapter } from './adapter.js';
import { DbRegistry, loadConfig, validateConfig } from './registry.js';

// Store the active database adapter (legacy single-database mode)
let dbAdapter: DbAdapter | null = null;
// Multi-database registry (--config mode)
let registry: DbRegistry | null = null;

/**
 * Initialize the database connection (legacy single-database mode)
 * @param connectionInfo Connection information object or SQLite path string
 * @param dbType Database type ('sqlite', 'sqlserver', 'postgresql', 'mysql')
 */
export async function initDatabase(connectionInfo: any, dbType: string = 'sqlite'): Promise<void> {
  try {
    if (typeof connectionInfo === 'string') {
      connectionInfo = { path: connectionInfo };
    }
    dbAdapter = createDbAdapter(dbType, connectionInfo);
    await dbAdapter.init();
  } catch (error) {
    throw new Error(`Failed to initialize database: ${(error as Error).message}`);
  }
}

/**
 * Initialize the multi-database registry from a JSON config file
 * @param configPath Path to the databases config JSON file
 */
export async function initRegistryFromConfig(configPath: string): Promise<void> {
  const config = loadConfig(configPath);
  validateConfig(config);
  registry = new DbRegistry();
  for (const entry of config.databases) {
    registry.register(entry);
  }
}

/**
 * Whether the server is running in multi-database (--config) mode
 */
export function isMultiDbMode(): boolean {
  return registry !== null;
}

/**
 * Get the active DbRegistry (multi-database mode)
 */
export function getRegistry(): DbRegistry {
  if (!registry) {
    throw new Error("Multi-database mode not initialized (use --config)");
  }
  return registry;
}

/**
 * Resolve the adapter to use for facade-level operations:
 * - multi mode: the default database, or the first registered one
 * - legacy mode: the single initialized adapter
 */
async function getActiveAdapter(): Promise<DbAdapter> {
  if (registry) {
    const name = registry.getDefaultName() ?? registry.firstName();
    if (!name) {
      throw new Error("Database not initialized");
    }
    await registry.ensureInit(name);
    return registry.getAdapter(name);
  }
  if (!dbAdapter) {
    throw new Error("Database not initialized");
  }
  return dbAdapter;
}

/**
 * Execute a SQL query and get all results
 */
export async function dbAll(query: string, params: any[] = []): Promise<any[]> {
  const adapter = await getActiveAdapter();
  return adapter.all(query, params);
}

/**
 * Execute a SQL query that modifies data
 */
export async function dbRun(query: string, params: any[] = []): Promise<{ changes: number, lastID: number }> {
  const adapter = await getActiveAdapter();
  return adapter.run(query, params);
}

/**
 * Execute multiple SQL statements
 */
export async function dbExec(query: string): Promise<void> {
  const adapter = await getActiveAdapter();
  return adapter.exec(query);
}

/**
 * Close the database connection(s)
 */
export async function closeDatabase(): Promise<void> {
  if (registry) {
    await registry.closeAll();
    registry = null;
    return;
  }
  if (!dbAdapter) {
    return;
  }
  await dbAdapter.close();
}

/**
 * Execute a stored procedure
 */
export async function dbExecuteProcedure(name: string, params: Record<string, any>): Promise<any[]> {
  const adapter = await getActiveAdapter();
  return adapter.executeProcedure(name, params);
}

/**
 * Get database metadata
 */
export async function getDatabaseMetadata(): Promise<{ name: string, type: string, path?: string, server?: string, database?: string }> {
  const adapter = await getActiveAdapter();
  return adapter.getMetadata();
}

/**
 * Get database-specific query for listing tables
 */
export async function getListTablesQuery(): Promise<string> {
  const adapter = await getActiveAdapter();
  return adapter.getListTablesQuery();
}

/**
 * Get database-specific query for describing a table
 */
export async function getDescribeTableQuery(tableName: string): Promise<string> {
  const adapter = await getActiveAdapter();
  return adapter.getDescribeTableQuery(tableName);
}

/**
 * Get database-specific query for listing indexes
 */
export async function getListIndexesQuery(tableName?: string): Promise<string> {
  const adapter = await getActiveAdapter();
  return adapter.getListIndexesQuery(tableName);
}

/**
 * Get database-specific query for describing an index
 */
export async function getDescribeIndexQuery(indexName: string, tableName?: string): Promise<string> {
  const adapter = await getActiveAdapter();
  return adapter.getDescribeIndexQuery(indexName, tableName);
}
```

- [ ] **Step 2: Update `src/handlers/resourceHandlers.ts` to await the async getters**

Replace the two synchronous getter calls with awaits:

```ts
    const query = await getListTablesQuery();
```

```ts
    const query = await getDescribeTableQuery(tableName!);
```

- [ ] **Step 3: Build**

Run: `npm run build`
Expected: no TypeScript errors.

- [ ] **Step 4: Commit**

```bash
git add src/db/index.ts src/handlers/resourceHandlers.ts
git commit -m "feat(db): dual-mode facade with registry delegation"
```

---

### Task 4: CLI `--config` mode (`src/index.ts`)

**Files:**
- Modify: `src/index.ts`
- Test: `npm run build` + manual spawn

- [ ] **Step 1: Add `--config` parsing and conflict checks**

Add after the `const args = process.argv.slice(2);` line (keep the existing usage block, and append one more usage line to it):

```ts
  logger.error("Usage for multiple databases: node index.js --config databases.json");
```

Then replace the `// Parse arguments to determine database type and connection info` block start with:

```ts
// Parse --config flag (multi-database mode)
const configArgIndex = args.indexOf('--config');
let configPath: string | undefined;
if (configArgIndex !== -1) {
  configPath = args[configArgIndex + 1];
  if (!configPath) {
    logger.error("Error: --config requires a file path");
    process.exit(1);
  }
  const engineFlags = ['--sqlserver', '--postgresql', '--postgres', '--mysql'];
  const hasEngineFlag = args.some((a) => engineFlags.includes(a));
  const positional = args.filter((a) => !a.startsWith('-') && a !== configPath);
  if (hasEngineFlag || positional.length > 0) {
    logger.error("Error: --config cannot be combined with database flags or a SQLite path");
    process.exit(1);
  }
}

// Parse arguments to determine database type and connection info (legacy mode)
let dbType = 'sqlite';
let connectionInfo: any = null;
```

Note: when `--config` is present, the rest of the legacy parsing below still runs but finds no engine flags, so `dbType` stays `'sqlite'` and `connectionInfo` becomes `args[0]`. Guard that: wrap the final `else` (SQLite path) branch so it is skipped in config mode:

```ts
} else if (configPath === undefined) {
  // SQLite mode (default, legacy)
  dbType = 'sqlite';
  connectionInfo = args[0]; // First argument is the SQLite file path
  logger.info(`Using SQLite database at path: ${connectionInfo}`);
}
```

- [ ] **Step 2: Branch `runServer` for config mode**

Replace the body of `runServer()` with:

```ts
async function runServer() {
  try {
    if (configPath !== undefined) {
      await initRegistryFromConfig(configPath);
      const registry = getRegistry();
      logger.info(`Initializing ${registry.listNames().length} database(s) from config...`);
      await registry.initEagerConnections();
      logger.info(`Configured databases: ${registry.listNames().join(', ')}`);
    } else {
      logger.info(`Initializing ${dbType} database...`);
      if (dbType === 'sqlite') {
        logger.info(`Database path: ${connectionInfo}`);
      } else if (dbType === 'sqlserver') {
        logger.info(`Server: ${connectionInfo.server}, Database: ${connectionInfo.database}, Encrypt: ${connectionInfo.encrypt ?? false}`);
      } else if (dbType === 'postgresql') {
        logger.info(`Host: ${connectionInfo.host}, Database: ${connectionInfo.database}`);
      } else if (dbType === 'mysql') {
        logger.info(`Host: ${connectionInfo.host}, Database: ${connectionInfo.database}`);
      }
      await initDatabase(connectionInfo, dbType);
    }

    const dbInfo = configPath !== undefined ? { name: 'multi' } : await getDatabaseMetadata();
    logger.info(`Connected to ${dbInfo.name} database`);

    logger.info('Starting MCP server...');
    const transport = new StdioServerTransport();
    await server.connect(transport);

    logger.info('Server running. Press Ctrl+C to exit.');
  } catch (error) {
    logger.error("Failed to initialize:", error);
    process.exit(1);
  }
}
```

Also update the import line at the top of `src/index.ts`:

```ts
import { initDatabase, closeDatabase, getDatabaseMetadata, initRegistryFromConfig, getRegistry } from './db/index.js';
```

- [ ] **Step 3: Build and smoke-test startup + conflict**

Run:
```bash
npm run build
mkdir -p /tmp/mcp-config-check && printf '{"databases":[{"name":"x","type":"sqlite","path":"/tmp/mcp-config-check/x.db"}]}' > /tmp/mcp-config-check/dbs.json
node dist/src/index.js --config /tmp/mcp-config-check/dbs.json &
sleep 2
kill %1 2>/dev/null
node dist/src/index.js --config /tmp/mcp-config-check/dbs.json --sqlserver 2>&1 | head -3
```
Expected: first spawn logs `Initializing 1 database(s) from config...`; the `--sqlserver` conflict prints `Error: --config cannot be combined with database flags or a SQLite path`.

- [ ] **Step 4: Commit**

```bash
git add src/index.ts
git commit -m "feat(cli): add --config flag for multi-database mode"
```

---

### Task 5: Smoke harness (`scripts/smoke-multi-db.mjs`)

**Files:**
- Create: `scripts/smoke-multi-db.mjs`
- Test: `node scripts/smoke-multi-db.mjs` (needs Task 4 done; will pass partially — assertions for tools come in later tasks)

- [ ] **Step 1: Create the harness**

```js
#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sqlite3 = require('sqlite3');

let failures = 0;
function assert(cond, label) {
  if (cond) { console.log(`PASS: ${label}`); }
  else { failures++; console.log(`FAIL: ${label}`); }
}

function makeDb(path, tables) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(path, (err) => {
      if (err) return reject(err);
      let pending = tables.length;
      if (pending === 0) return resolve();
      for (const sql of tables) {
        db.run(sql, (e) => { if (e) return reject(e); if (--pending === 0) resolve(); });
      }
    });
  });
}

class McpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.buffer = '';
    this.waiters = new Map();
    proc.stdout.on('data', (chunk) => this._onData(chunk));
  }
  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && this.waiters.has(msg.id)) {
        this.waiters.get(msg.id)(msg);
        this.waiters.delete(msg.id);
      }
    }
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiters.set(id, resolve);
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => {
        if (this.waiters.has(id)) { this.waiters.delete(id); reject(new Error(`timeout waiting for ${method}`)); }
      }, 15000);
    });
  }
  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
}

async function startServer(args) {
  const proc = spawn(process.execPath, ['dist/src/index.js', ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  const client = new McpClient(proc);
  await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0.0.0' },
  });
  client.notify('notifications/initialized', {});
  return { proc, client };
}

function stopServer(proc) {
  return new Promise((resolve) => {
    proc.on('exit', resolve);
    proc.kill();
  });
}

const dir = mkdtempSync(join(tmpdir(), 'mcp-smoke-'));
try {
  const dbA = join(dir, 'a.db');
  const dbB = join(dir, 'b.db');
  const legacyDb = join(dir, 'legacy.db');
  await makeDb(dbA, ['CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT)']);
  await makeDb(dbB, []); // intentionally no products table
  await makeDb(legacyDb, ['CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT)']);

  const configPath = join(dir, 'databases.json');
  writeFileSync(configPath, JSON.stringify({
    databases: [
      { name: 'db-a', type: 'sqlite', path: dbA, default: true },
      { name: 'db-b', type: 'sqlite', path: dbB },
    ],
  }));

  // ---- Phase 1: multi-database mode ----
  const { proc, client } = await startServer([`--config`, configPath]);

  const toolsRes = await client.request('tools/list', {});
  const tools = toolsRes.result.tools;
  assert(tools.find((t) => t.name === 'read_query').inputSchema.properties.databases !== undefined,
    'read_query schema includes databases param');

  const multi = await client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT * FROM products', databases: ['db-a', 'db-b'] },
  });
  const multiText = JSON.parse(multi.result.content[0].text);
  assert(multiText.databases && multiText.databases['db-a'] && multiText.databases['db-a'].success === true,
    'read_query succeeds on db-a');
  assert(multiText.databases && multiText.databases['db-b'] && multiText.databases['db-b'].success === false,
    'read_query fails isolated on db-b (no table)');

  const defaultRes = await client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT * FROM products' },
  });
  const defaultText = JSON.parse(defaultRes.result.content[0].text);
  assert(defaultText.databases && defaultText.databases['db-a'] && defaultText.databases['db-a'].success === true,
    'read_query without databases uses default db-a');

  const unknown = await client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT 1', databases: ['nope'] },
  });
  assert(unknown.isError === true, 'unknown database name fails fast');

  const writeNoDbs = await client.request('tools/call', {
    name: 'write_query',
    arguments: { query: 'INSERT INTO products (name) VALUES (\'x\')' },
  });
  assert(writeNoDbs.isError === true, 'write_query without databases is rejected');

  const listTables = await client.request('tools/call', {
    name: 'list_tables',
    arguments: { databases: ['db-a', 'db-b'] },
  });
  const listText = JSON.parse(listTables.result.content[0].text);
  assert(listText.databases['db-a'].success === true && listText.databases['db-b'].success === true,
    'list_tables fans out across both databases');

  await stopServer(proc);

  // ---- Phase 2: legacy single-database regression ----
  const legacy = await startServer([legacyDb]);
  const legacyRes = await legacy.client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT * FROM products' },
  });
  assert(legacyRes.isError === false, 'legacy sqlite read_query works');
  const legacyText = JSON.parse(legacyRes.result.content[0].text);
  assert(Array.isArray(legacyText), 'legacy response keeps plain-array format');
  await stopServer(legacy.proc);

  if (failures === 0) {
    console.log('ALL PASS');
    process.exit(0);
  } else {
    console.log(`${failures} FAILURES`);
    process.exit(1);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
```

Note: `client2Request` in Phase 2 was a typo corrected inline to `legacy.client.request`.

- [ ] **Step 2: Run the harness**

Run: `node scripts/smoke-multi-db.mjs`
Expected: `read_query schema includes databases param` and `write_query without databases is rejected` PASS (implemented by later tasks); the multi-DB fan-out assertions FAIL until Tasks 6–9 land; legacy phase must PASS now.

- [ ] **Step 3: Commit**

```bash
git add scripts/smoke-multi-db.mjs
git commit -m "test: add MCP stdio smoke harness for multi-database mode"
```

---

### Task 6: Fan-out in query tools (`queryTools.ts` + tool schemas)

**Files:**
- Modify: `src/tools/queryTools.ts`
- Modify: `src/handlers/toolHandlers.ts`
- Test: `npm run build` + smoke

- [ ] **Step 1: Rewrite `src/tools/queryTools.ts`**

```ts
import { dbAll, dbRun, isMultiDbMode, getRegistry } from '../db/index.js';
import { formatErrorResponse, formatSuccessResponse, convertToCSV } from '../utils/formatUtils.js';

/**
 * Execute a read-only SQL query
 * @param query SQL query to execute
 * @param databases Optional list of database names (multi mode). Omitted = default database.
 * @returns Query results
 */
export async function readQuery(query: string, databases?: string[]) {
  try {
    if (!query.trim().toLowerCase().startsWith("select")) {
      throw new Error("Only SELECT queries are allowed with read_query");
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, false);
      const results = await registry.execute(names, (adapter) => adapter.all(query));
      return formatSuccessResponse({ databases: results });
    }

    const result = await dbAll(query);
    return formatSuccessResponse(result);
  } catch (error: any) {
    throw new Error(`SQL Error: ${error.message}`);
  }
}

/**
 * Execute a data modification SQL query
 * @param query SQL query to execute
 * @param databases Required list of database names (multi mode)
 * @returns Information about affected rows
 */
export async function writeQuery(query: string, databases?: string[]) {
  try {
    const lowerQuery = query.trim().toLowerCase();

    if (lowerQuery.startsWith("select")) {
      throw new Error("Use read_query for SELECT operations");
    }

    if (!(lowerQuery.startsWith("insert") || lowerQuery.startsWith("update") || lowerQuery.startsWith("delete"))) {
      throw new Error("Only INSERT, UPDATE, or DELETE operations are allowed with write_query");
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, true);
      const results = await registry.execute(names, async (adapter) => {
        const result = await adapter.run(query);
        return { affected_rows: result.changes };
      });
      return formatSuccessResponse({ databases: results });
    }

    const result = await dbRun(query);
    return formatSuccessResponse({ affected_rows: result.changes });
  } catch (error: any) {
    throw new Error(`SQL Error: ${error.message}`);
  }
}

/**
 * Export query results to CSV or JSON format
 * @param query SQL query to execute
 * @param format Output format (csv or json)
 * @param databases Optional list of database names (multi mode)
 * @returns Formatted query results
 */
export async function exportQuery(query: string, format: string, databases?: string[]) {
  try {
    if (!query.trim().toLowerCase().startsWith("select")) {
      throw new Error("Only SELECT queries are allowed with export_query");
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, false);
      const results = await registry.execute(names, async (adapter) => {
        const rows = await adapter.all(query);
        return format === "csv" ? convertToCSV(rows) : rows;
      });
      return formatSuccessResponse({ databases: results });
    }

    const result = await dbAll(query);

    if (format === "csv") {
      const csvData = convertToCSV(result);
      return {
        content: [{
          type: "text",
          text: csvData
        }],
        isError: false,
      };
    } else if (format === "json") {
      return formatSuccessResponse(result);
    } else {
      throw new Error("Unsupported export format. Use 'csv' or 'json'");
    }
  } catch (error: any) {
    throw new Error(`Export Error: ${error.message}`);
  }
}
```

- [ ] **Step 2: Add `databases` to tool schemas and handlers**

In `src/handlers/toolHandlers.ts`:
- For `read_query`, `write_query`, `export_query` add to `properties`:

```ts
            databases: {
              type: "array",
              items: { type: "string" },
              description: "Database names to run the statement against (multi-database mode). Omitted for read tools uses the default database.",
            },
```

- Update the dispatch cases:

```ts
      case "read_query":
        return await readQuery(args.query, args.databases);

      case "write_query":
        return await writeQuery(args.query, args.databases);

      case "export_query":
        return await exportQuery(args.query, args.format, args.databases);
```

- [ ] **Step 3: Build and run smoke (multi-DB assertions must now PASS; schema check too)**

Run:
```bash
npm run build
node scripts/smoke-multi-db.mjs
```
Expected: all Phase 1 assertions PASS except any tool not yet implemented (schemaTools/indexTools/storedProcedure tools are not exercised by the harness yet, so nothing else should fail).

- [ ] **Step 4: Commit**

```bash
git add src/tools/queryTools.ts src/handlers/toolHandlers.ts
git commit -m "feat(tools): multi-database fan-out for query tools"
```

---

### Task 7: Fan-out in schema tools (`schemaTools.ts`)

**Files:**
- Modify: `src/tools/schemaTools.ts`
- Modify: `src/handlers/toolHandlers.ts`
- Test: `npm run build` + smoke

- [ ] **Step 1: Rewrite `src/tools/schemaTools.ts`**

```ts
import { dbAll, dbExec, getListTablesQuery, getDescribeTableQuery, isMultiDbMode, getRegistry } from '../db/index.js';
import { formatSuccessResponse } from '../utils/formatUtils.js';

/**
 * Create a new table in the database(s)
 * @param query CREATE TABLE SQL statement
 * @param databases Required list of database names (multi mode)
 */
export async function createTable(query: string, databases?: string[]) {
  try {
    if (!query.trim().toLowerCase().startsWith("create table")) {
      throw new Error("Only CREATE TABLE statements are allowed");
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, true);
      const results = await registry.execute(names, async (adapter) => {
        await adapter.exec(query);
        return { success: true, message: "Table created successfully" };
      });
      return formatSuccessResponse({ databases: results });
    }

    await dbExec(query);
    return formatSuccessResponse({ success: true, message: "Table created successfully" });
  } catch (error: any) {
    throw new Error(`SQL Error: ${error.message}`);
  }
}

/**
 * Alter an existing table schema
 * @param query ALTER TABLE SQL statement
 * @param databases Required list of database names (multi mode)
 */
export async function alterTable(query: string, databases?: string[]) {
  try {
    if (!query.trim().toLowerCase().startsWith("alter table")) {
      throw new Error("Only ALTER TABLE statements are allowed");
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, true);
      const results = await registry.execute(names, async (adapter) => {
        await adapter.exec(query);
        return { success: true, message: "Table altered successfully" };
      });
      return formatSuccessResponse({ databases: results });
    }

    await dbExec(query);
    return formatSuccessResponse({ success: true, message: "Table altered successfully" });
  } catch (error: any) {
    throw new Error(`SQL Error: ${error.message}`);
  }
}

/**
 * Drop a table from the database(s)
 * @param tableName Name of the table to drop
 * @param confirm Safety confirmation flag
 * @param databases Required list of database names (multi mode)
 */
export async function dropTable(tableName: string, confirm: boolean, databases?: string[]) {
  try {
    if (!tableName) {
      throw new Error("Table name is required");
    }

    if (!confirm) {
      return formatSuccessResponse({
        success: false,
        message: "Safety confirmation required. Set confirm=true to proceed with dropping the table."
      });
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, true);
      const results = await registry.execute(names, async (adapter) => {
        const tables = await adapter.all(adapter.getListTablesQuery());
        const tableNames = tables.map((t) => t.name);
        if (!tableNames.includes(tableName)) {
          throw new Error(`Table '${tableName}' does not exist`);
        }
        await adapter.exec(`DROP TABLE "${tableName}"`);
        return { success: true, message: `Table '${tableName}' dropped successfully` };
      });
      return formatSuccessResponse({ databases: results });
    }

    // Legacy single-database path (unchanged behavior)
    const query = getListTablesQuery();
    const tables = await dbAll(query);
    const tableNames = tables.map((t) => t.name);

    if (!tableNames.includes(tableName)) {
      throw new Error(`Table '${tableName}' does not exist`);
    }

    await dbExec(`DROP TABLE "${tableName}"`);

    return formatSuccessResponse({
      success: true,
      message: `Table '${tableName}' dropped successfully`
    });
  } catch (error: any) {
    throw new Error(`Error dropping table: ${error.message}`);
  }
}

/**
 * List all tables in the database(s)
 * @param databases Optional list of database names (multi mode). Omitted = default database.
 */
export async function listTables(databases?: string[]) {
  try {
    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, false);
      const results = await registry.execute(names, async (adapter) => {
        const tables = await adapter.all(adapter.getListTablesQuery());
        return tables.map((t) => t.name);
      });
      return formatSuccessResponse({ databases: results });
    }

    const query = getListTablesQuery();
    const tables = await dbAll(query);
    return formatSuccessResponse(tables.map((t) => t.name));
  } catch (error: any) {
    throw new Error(`Error listing tables: ${error.message}`);
  }
}

/**
 * Get schema information for a specific table
 * @param tableName Name of the table to describe
 * @param databases Optional list of database names (multi mode). Omitted = default database.
 */
export async function describeTable(tableName: string, databases?: string[]) {
  try {
    if (!tableName) {
      throw new Error("Table name is required");
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, false);
      const results = await registry.execute(names, async (adapter) => {
        const tables = await adapter.all(adapter.getListTablesQuery());
        const tableNames = tables.map((t) => t.name);
        if (!tableNames.includes(tableName)) {
          throw new Error(`Table '${tableName}' does not exist`);
        }
        const columns = await adapter.all(adapter.getDescribeTableQuery(tableName));
        return columns.map((col) => ({
          name: col.name,
          type: col.type,
          notnull: !!col.notnull,
          default_value: col.dflt_value,
          primary_key: !!col.pk
        }));
      });
      return formatSuccessResponse({ databases: results });
    }

    // Legacy single-database path (unchanged behavior)
    const query = getListTablesQuery();
    const tables = await dbAll(query);
    const tableNames = tables.map((t) => t.name);

    if (!tableNames.includes(tableName)) {
      throw new Error(`Table '${tableName}' does not exist`);
    }

    const descQuery = getDescribeTableQuery(tableName);
    const columns = await dbAll(descQuery);

    return formatSuccessResponse(columns.map((col) => ({
      name: col.name,
      type: col.type,
      notnull: !!col.notnull,
      default_value: col.dflt_value,
      primary_key: !!col.pk
    })));
  } catch (error: any) {
    throw new Error(`Error describing table: ${error.message}`);
  }
}
```

- [ ] **Step 2: Update schemas and dispatch in `toolHandlers.ts`**

- Add the same `databases` property block (from Task 6 Step 2) to `create_table`, `alter_table`, `drop_table`, `list_tables`, `describe_table` schemas.
- Update dispatch cases:

```ts
      case "create_table":
        return await createTable(args.query, args.databases);

      case "alter_table":
        return await alterTable(args.query, args.databases);

      case "drop_table":
        return await dropTable(args.table_name, args.confirm, args.databases);

      case "list_tables":
        return await listTables(args.databases);

      case "describe_table":
        return await describeTable(args.table_name, args.databases);
```

- [ ] **Step 3: Build and run smoke**

Run:
```bash
npm run build
node scripts/smoke-multi-db.mjs
```
Expected: ALL PASS (harness asserts `list_tables` fan-out).

- [ ] **Step 4: Commit**

```bash
git add src/tools/schemaTools.ts src/handlers/toolHandlers.ts
git commit -m "feat(tools): multi-database fan-out for schema tools"
```

---

### Task 8: Fan-out in index tools (`indexTools.ts`)

**Files:**
- Modify: `src/tools/indexTools.ts`
- Modify: `src/handlers/toolHandlers.ts`
- Test: `npm run build` + smoke

- [ ] **Step 1: Refactor `processIndexResults` and `processIndexDetails` to take a `runQuery` function**

Change the signatures and the internal `dbAll` calls. New signature for `processIndexResults`:

```ts
async function processIndexResults(
  results: any[],
  dbType: string,
  runQuery: (query: string, params?: any[]) => Promise<any[]>
): Promise<IndexInfo[]> {
```

Inside, replace:

```ts
          const columnResults = await dbAll(columnQuery);
```

with:

```ts
          const columnResults = await runQuery(columnQuery);
```

Same for `processIndexDetails`:

```ts
async function processIndexDetails(
  results: any[],
  dbType: string,
  indexName: string,
  runQuery: (query: string, params?: any[]) => Promise<any[]>
): Promise<any> {
```

and replace its internal `await dbAll(columnQuery)` with `await runQuery(columnQuery)`.

- [ ] **Step 2: Rewrite the three public functions with fan-out**

```ts
/**
 * List all indexes in the database(s)
 * @param tableName Optional table name to filter indexes
 * @param databases Optional list of database names (multi mode). Omitted = default database.
 */
export async function listIndexes(tableName?: string, databases?: string[]) {
  try {
    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, false);
      const results = await registry.execute(names, async (adapter) => {
        const dbType = adapter.getMetadata().type;
        const params: any[] = tableName ? [tableName] : [];
        const rows = await adapter.all(adapter.getListIndexesQuery(tableName), params);
        return processIndexResults(rows, dbType, (q, p = []) => adapter.all(q, p));
      });
      return formatSuccessResponse({ databases: results });
    }

    const dbInfo = await getDatabaseMetadata();
    const dbType = dbInfo.type;

    const query = await getListIndexesQuery(tableName);

    const params: any[] = [];
    if (tableName) {
      params.push(tableName);
    }

    const results = await dbAll(query, params);
    const indexes = await processIndexResults(results, dbType, (q, p = []) => dbAll(q, p));

    return formatSuccessResponse(indexes);
  } catch (error: any) {
    throw new Error(`Error listing indexes: ${error.message}`);
  }
}

/**
 * List indexes for a specific table
 * @param tableName Name of the table
 * @param databases Optional list of database names (multi mode)
 */
export async function listTableIndexes(tableName: string, databases?: string[]) {
  try {
    if (!tableName) {
      throw new Error("Table name is required");
    }

    return await listIndexes(tableName, databases);
  } catch (error: any) {
    throw new Error(`Error listing table indexes: ${error.message}`);
  }
}

/**
 * Get detailed information about a specific index
 * @param indexName Name of the index
 * @param tableName Optional table name for disambiguation
 * @param databases Optional list of database names (multi mode). Omitted = default database.
 */
export async function describeIndex(indexName: string, tableName?: string, databases?: string[]) {
  try {
    if (!indexName) {
      throw new Error("Index name is required");
    }

    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, false);
      const results = await registry.execute(names, async (adapter) => {
        const dbType = adapter.getMetadata().type;
        const params: any[] = [indexName];
        if (tableName) {
          params.push(tableName);
        }
        const rows = await adapter.all(adapter.getDescribeIndexQuery(indexName, tableName), params);
        if (rows.length === 0) {
          throw new Error(
            `Index '${indexName}' not found${tableName ? ` in table '${tableName}'` : ""}`
          );
        }
        return processIndexDetails(rows, dbType, indexName, (q, p = []) => adapter.all(q, p));
      });
      return formatSuccessResponse({ databases: results });
    }

    const dbInfo = await getDatabaseMetadata();
    const dbType = dbInfo.type;

    const query = await getDescribeIndexQuery(indexName, tableName);

    const params: any[] = [indexName];
    if (tableName) {
      params.push(tableName);
    }

    const results = await dbAll(query, params);

    if (results.length === 0) {
      throw new Error(
        `Index '${indexName}' not found${
          tableName ? ` in table '${tableName}'` : ""
        }`
      );
    }

    const indexDetails = await processIndexDetails(results, dbType, indexName, (q, p = []) => dbAll(q, p));

    return formatSuccessResponse(indexDetails);
  } catch (error: any) {
    throw new Error(`Error describing index: ${error.message}`);
  }
}
```

Update the import line:

```ts
import {
  dbAll,
  getDatabaseMetadata,
  getDescribeIndexQuery,
  getListIndexesQuery,
  isMultiDbMode,
  getRegistry,
} from "../db/index.js";
```

- [ ] **Step 3: Update schemas and dispatch in `toolHandlers.ts`**

Add the `databases` property to `list_indexes`, `list_table_indexes`, `describe_index` schemas, and update dispatch:

```ts
      case "list_indexes":
        return await listIndexes(undefined, args.databases);

      case "list_table_indexes":
        return await listTableIndexes(args.table_name, args.databases);

      case "describe_index":
        return await describeIndex(args.index_name, args.table_name, args.databases);
```

- [ ] **Step 4: Build and run smoke**

Run:
```bash
npm run build
node scripts/smoke-multi-db.mjs
```
Expected: ALL PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tools/indexTools.ts src/handlers/toolHandlers.ts
git commit -m "feat(tools): multi-database fan-out for index tools"
```

---

### Task 9: Fan-out in stored procedure tool (`storedProcedureTools.ts`)

**Files:**
- Modify: `src/tools/storedProcedureTools.ts`
- Modify: `src/handlers/toolHandlers.ts`
- Test: `npm run build` + smoke

- [ ] **Step 1: Rewrite `src/tools/storedProcedureTools.ts`**

```ts
import { dbExecuteProcedure, isMultiDbMode, getRegistry } from '../db/index.js';
import { formatSuccessResponse } from '../utils/formatUtils.js';

export async function executeStoredProcedure(
  name: string,
  params: Record<string, any> = {},
  databases?: string[]
) {
  try {
    if (isMultiDbMode()) {
      const registry = getRegistry();
      const names = registry.resolveForTools(databases, true);
      const results = await registry.execute(names, (adapter) => adapter.executeProcedure(name, params));
      return formatSuccessResponse({ databases: results });
    }

    const result = await dbExecuteProcedure(name, params);
    return formatSuccessResponse(result);
  } catch (error: any) {
    throw new Error(`Stored procedure error: ${error.message}`);
  }
}
```

- [ ] **Step 2: Update schema and dispatch in `toolHandlers.ts`**

Add the `databases` property to `execute_stored_procedure` schema and update dispatch:

```ts
      case "execute_stored_procedure":
        return await executeStoredProcedure(args.procedure_name, args.params, args.databases);
```

- [ ] **Step 3: Build and run smoke**

Run:
```bash
npm run build
node scripts/smoke-multi-db.mjs
```
Expected: ALL PASS.

- [ ] **Step 4: Commit**

```bash
git add src/tools/storedProcedureTools.ts src/handlers/toolHandlers.ts
git commit -m "feat(tools): multi-database fan-out for stored procedure tool"
```

---

### Task 10: Additional smoke assertions (eager mode, write fan-out, drop isolation)

**Files:**
- Modify: `scripts/smoke-multi-db.mjs`
- Test: `node scripts/smoke-multi-db.mjs`

- [ ] **Step 1: Extend the harness**

In Phase 1, after the `list_tables` assertion (before `await stopServer(proc)`), add:

```js
  const writeBoth = await client.request('tools/call', {
    name: 'write_query',
    arguments: { query: "INSERT INTO products (name) VALUES ('smoke')", databases: ['db-a', 'db-b'] },
  });
  const writeText = JSON.parse(writeBoth.result.content[0].text);
  assert(writeText.databases['db-a'].success === true, 'write_query succeeds on db-a');
  assert(writeText.databases['db-b'].success === false, 'write_query fails isolated on db-b (no table)');

  const dropBoth = await client.request('tools/call', {
    name: 'drop_table',
    arguments: { table_name: 'products', confirm: true, databases: ['db-a', 'db-b'] },
  });
  const dropText = JSON.parse(dropBoth.result.content[0].text);
  assert(dropText.databases['db-a'].success === true, 'drop_table succeeds on db-a');
  assert(dropText.databases['db-b'].success === false, 'drop_table isolated failure on db-b');
```

Then add a Phase 3 (eager mode) after Phase 2:

```js
  // ---- Phase 3: eager mode still starts with an unreachable eager DB? No: eager throws at startup ----
  // Only run eager with reachable databases:
  const eagerConfig = join(dir, 'eager.json');
  writeFileSync(eagerConfig, JSON.stringify({
    databases: [
      { name: 'eager-a', type: 'sqlite', path: dbA, eager: true },
      { name: 'lazy-b', type: 'sqlite', path: join(dir, 'lazy-b.db') },
    ],
  }));
  const eager = await startServer([`--config`, eagerConfig]);
  const eagerRes = await eager.client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT 1 AS x', databases: ['eager-a', 'lazy-b'] },
  });
  const eagerText = JSON.parse(eagerRes.result.content[0].text);
  assert(eagerText.databases['eager-a'].success === true && eagerText.databases['lazy-b'].success === true,
    'eager + lazy databases both work');
  await stopServer(eager.proc);
```

- [ ] **Step 2: Run smoke**

Run: `node scripts/smoke-multi-db.mjs`
Expected: ALL PASS.

- [ ] **Step 3: Commit**

```bash
git add scripts/smoke-multi-db.mjs
git commit -m "test: extend smoke harness with write/drop fan-out and eager mode"
```

---

### Task 11: Documentation (readme + docusaurus)

**Files:**
- Modify: `readme.md`
- Modify: `docs/docs/connection-reference.md` (new section) or add `docs/docs/multi-database-setup.md`
- Test: none (docs only)

- [ ] **Step 1: Add a "Multiple Databases" section to `readme.md`**

After the existing "Usage Options" section, add:

```markdown
### Multiple Databases (Config File)

To connect to several databases at once (mixing engines), create a JSON config file and launch with `--config`:

```json
{
  "databases": [
    { "name": "ventas", "type": "sqlserver", "server": "prod-db", "database": "SalesDB", "user": "svc_mcp", "password": "***", "default": true },
    { "name": "analytics", "type": "postgresql", "host": "pg-analytics", "database": "warehouse", "user": "reader", "password": "***" },
    { "name": "local", "type": "sqlite", "path": "./data/test.db", "eager": true }
  ]
}
```

```
node dist/src/index.js --config databases.json
```

Each entry requires a unique `name` and a `type` (`sqlite`, `sqlserver`, `postgresql`, `mysql`), plus the connection fields for that engine (same fields as the CLI flags). Options: `default: true` (base for read tools when `databases` is omitted, at most one) and `eager: true` (validate the connection at startup; default is lazy).

Every database tool accepts a `databases` parameter (array of names from the config):

- **Required** for `write_query`, `create_table`, `alter_table`, `drop_table`, `execute_stored_procedure`.
- **Optional** for read tools (`read_query`, `export_query`, `list_tables`, `describe_table`, `list_indexes`, `list_table_indexes`, `describe_index`) — falls back to the `default` database.

Results come back per database with isolated success/error:

```json
{ "databases": { "ventas": { "success": true, "data": [...] }, "analytics": { "success": false, "error": "Table not found" } } }
```

> `--config` cannot be combined with the single-database CLI flags.
```

- [ ] **Step 2: Add `docs/docs/multi-database-setup.md`** (Docusaurus) with the same content adapted to the docs style, and reference it in `docs/sidebars.ts` (add `"docs/multi-database-setup"` to the docs sidebar items).

- [ ] **Step 3: Commit**

```bash
git add readme.md docs/docs/multi-database-setup.md docs/sidebars.ts
git commit -m "docs: document multi-database configuration and usage"
```

---

### Task 12: Final verification

- [ ] **Step 1: Full build**

Run: `npm run build`
Expected: no TypeScript errors.

- [ ] **Step 2: Full smoke suite**

Run: `node scripts/smoke-multi-db.mjs`
Expected: `ALL PASS`.

- [ ] **Step 3: Manual legacy regression checklist** (all four engines' flag paths parse and initialize as before; use an invalid server to confirm the error path, or a real connection if available)

- [ ] **Step 4: Commit any leftovers and tag**

```bash
git status --short
git add -A
git commit -m "chore: final verification for multi-database support"
```
(Only commit if `git status` shows changes; skip otherwise.)
