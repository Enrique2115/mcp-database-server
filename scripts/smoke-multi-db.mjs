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
  const listText = JSON.parse(listTables.result.content[0].text);
  assert(listText.databases && listText.databases['db-a'] && listText.databases['db-a'].success === true
    && listText.databases['db-b'] && listText.databases['db-b'].success === true,
    'list_tables fans out across both databases');

  await stopServer(proc);

  // ---- Phase 2: legacy single-database regression ----
  const legacy = await startServer([legacyDb]);
  const legacyRes = await legacy.client.request('tools/call', {
    name: 'read_query',
    arguments: { query: 'SELECT * FROM products' },
  });
  assert(legacyRes.result.isError === false, 'legacy sqlite read_query works');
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
