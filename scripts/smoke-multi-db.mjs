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

function makeDb(path, tables, indexNames = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(path, (err) => {
      if (err) return reject(err);
      let pending = tables.length;
      let failed = false;
      if (pending === 0) return db.close(() => resolve());
      db.serialize(() => {
        for (const sql of tables) {
          db.run(sql, (e) => {
            if (failed) return;
            if (e) {
              failed = true;
              db.close(() => reject(e));
              return;
            }
            if (--pending === 0) verifyIndexes();
          });
        }
        function verifyIndexes() {
          let remaining = indexNames.length;
          if (remaining === 0) return db.close(() => resolve());
          for (const name of indexNames) {
            db.get("SELECT name FROM sqlite_master WHERE type='index' AND name = ?", [name], (err, row) => {
              if (failed) return;
              if (err) {
                failed = true;
                return db.close(() => reject(err));
              }
              assert(!!row, `index fixture ${name} created on ${path}`);
              if (--remaining === 0) db.close(() => resolve());
            });
          }
        }
      });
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
      const timer = setTimeout(() => {
        if (this.waiters.has(id)) { this.waiters.delete(id); reject(new Error(`timeout waiting for ${method}`)); }
      }, 15000);
      timer.unref();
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
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.on('exit', resolve);
    proc.kill();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rmTree(dir) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(250);
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

const dir = mkdtempSync(join(tmpdir(), 'mcp-smoke-'));
try {
  const dbA = join(dir, 'a.db');
  const dbB = join(dir, 'b.db');
  const legacyDb = join(dir, 'legacy.db');
  await makeDb(dbA, [
    'CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT)',
    'CREATE INDEX idx_products_name ON products (name)',
  ], ['idx_products_name']);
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
  const multiText = multi.result && multi.result.content && multi.result.content[0]
    ? JSON.parse(multi.result.content[0].text)
    : {};
  assert(multiText.databases && multiText.databases['db-a'] && multiText.databases['db-a'].success === true,
    'read_query succeeds on db-a');
  assert(multiText.databases && multiText.databases['db-b'] && multiText.databases['db-b'].success === false,
    'read_query fails isolated on db-b (no table)');

  const defaultRes = await client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT * FROM products' },
  });
  const defaultText = defaultRes.result && defaultRes.result.content && defaultRes.result.content[0]
    ? JSON.parse(defaultRes.result.content[0].text)
    : {};
  assert(defaultText.databases && defaultText.databases['db-a'] && defaultText.databases['db-a'].success === true,
    'read_query without databases uses default db-a');

  const unknown = await client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT 1', databases: ['nope'] },
  });
  assert(unknown.result.isError === true, 'unknown database name fails fast');

  const writeNoDbs = await client.request('tools/call', {
    name: 'write_query',
    arguments: { query: 'INSERT INTO products (name) VALUES (\'x\')' },
  });
  assert(writeNoDbs.result.isError === true, 'write_query without databases is rejected');

  const listTables = await client.request('tools/call', {
    name: 'list_tables',
    arguments: { databases: ['db-a', 'db-b'] },
  });
  const listText = listTables.result && listTables.result.content && listTables.result.content[0]
    ? JSON.parse(listTables.result.content[0].text)
    : {};
  assert(listText.databases && listText.databases['db-a'] && listText.databases['db-a'].success === true
    && listText.databases['db-b'] && listText.databases['db-b'].success === true,
    'list_tables fans out across both databases');

  const writeBoth = await client.request('tools/call', {
    name: 'write_query',
    arguments: { query: "INSERT INTO products (name) VALUES ('smoke')", databases: ['db-a', 'db-b'] },
  });
  const writeText = writeBoth.result && writeBoth.result.content && writeBoth.result.content[0]
    ? JSON.parse(writeBoth.result.content[0].text)
    : {};
  assert(writeText.databases && writeText.databases['db-a'] && writeText.databases['db-a'].success === true,
    'write_query succeeds on db-a');
  assert(writeText.databases && writeText.databases['db-b'] && writeText.databases['db-b'].success === false,
    'write_query fails isolated on db-b (no table)');

  const idxList = await client.request('tools/call', {
    name: 'list_indexes',
    arguments: { databases: ['db-a', 'db-b'] },
  });
  const idxListText = idxList.result && idxList.result.content && idxList.result.content[0]
    ? JSON.parse(idxList.result.content[0].text)
    : {};
  assert(idxListText.databases && idxListText.databases['db-a'] && idxListText.databases['db-a'].success === true,
    'list_indexes succeeds on db-a');
  assert(idxListText.databases && idxListText.databases['db-b'] && idxListText.databases['db-b'].success === true
    && idxListText.databases['db-b'].data && idxListText.databases['db-b'].data.length === 0,
    'list_indexes returns empty on db-b (no tables)');

  const idxTable = await client.request('tools/call', {
    name: 'list_table_indexes',
    arguments: { table_name: 'products', databases: ['db-a', 'db-b'] },
  });
  const idxTableText = idxTable.result && idxTable.result.content && idxTable.result.content[0]
    ? JSON.parse(idxTable.result.content[0].text)
    : {};
  assert(idxTableText.databases && idxTableText.databases['db-a'] && idxTableText.databases['db-a'].success === true,
    'list_table_indexes succeeds on db-a');
  assert(idxTableText.databases && idxTableText.databases['db-b'] && idxTableText.databases['db-b'].success === true
    && idxTableText.databases['db-b'].data && idxTableText.databases['db-b'].data.length === 0,
    'list_table_indexes returns empty on db-b (products missing)');

  const idxDesc = await client.request('tools/call', {
    name: 'describe_index',
    arguments: { index_name: 'idx_products_name', table_name: 'products', databases: ['db-a', 'db-b'] },
  });
  const idxDescText = idxDesc.result && idxDesc.result.content && idxDesc.result.content[0]
    ? JSON.parse(idxDesc.result.content[0].text)
    : {};
  assert(idxDescText.databases && idxDescText.databases['db-a'] && idxDescText.databases['db-a'].success === true,
    'describe_index succeeds on db-a');
  assert(idxDescText.databases && idxDescText.databases['db-b'] && idxDescText.databases['db-b'].success === false,
    'describe_index isolated failure on db-b');

  const dropBoth = await client.request('tools/call', {
    name: 'drop_table',
    arguments: { table_name: 'products', confirm: true, databases: ['db-a', 'db-b'] },
  });
  const dropText = dropBoth.result && dropBoth.result.content && dropBoth.result.content[0]
    ? JSON.parse(dropBoth.result.content[0].text)
    : {};
  assert(dropText.databases && dropText.databases['db-a'] && dropText.databases['db-a'].success === true,
    'drop_table succeeds on db-a');
  assert(dropText.databases && dropText.databases['db-b'] && dropText.databases['db-b'].success === false,
    'drop_table isolated failure on db-b');

  await stopServer(proc);

  // ---- Phase 2: legacy single-database regression ----
  const legacy = await startServer([legacyDb]);
  const legacyRes = await legacy.client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT * FROM products' },
  });
  assert(legacyRes.result.isError === false, 'legacy sqlite read_query works');
  const legacyText = legacyRes.result && legacyRes.result.content && legacyRes.result.content[0]
    ? JSON.parse(legacyRes.result.content[0].text)
    : {};
  assert(Array.isArray(legacyText), 'legacy response keeps plain-array format');
  await stopServer(legacy.proc);

  // ---- Phase 3: eager mode ----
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
  const eagerText = eagerRes.result && eagerRes.result.content && eagerRes.result.content[0]
    ? JSON.parse(eagerRes.result.content[0].text)
    : {};
  assert(eagerText.databases && eagerText.databases['eager-a'] && eagerText.databases['eager-a'].success === true
    && eagerText.databases['lazy-b'] && eagerText.databases['lazy-b'].success === true,
    'eager + lazy databases both work');
  await stopServer(eager.proc);

  if (failures === 0) {
    console.log('ALL PASS');
    process.exitCode = 0;
  } else {
    console.log(`${failures} FAILURES`);
    process.exitCode = 1;
  }
} finally {
  await rmTree(dir);
}
