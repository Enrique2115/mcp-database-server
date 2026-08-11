# Design: Multi-Database Support with JSON Configuration

**Date**: 2026-08-11
**Status**: Approved
**Scope**: `@executeautomation/database-server`

## Problem

The MCP server currently supports exactly **one database per server instance**,
configured via CLI flags (`--sqlserver`, `--postgresql`, `--mysql`) or a
positional SQLite path. Users who need to query multiple databases (possibly of
different engines) must run N server instances and switch MCP client configs —
there is no way to execute a statement across several databases in one call.

## Goals

- Support **multiple databases simultaneously**, mixing any of the 4 supported
  engines (SQLite, SQL Server, PostgreSQL, MySQL).
- Allow a single tool call to target **multiple databases** (`databases: string[]`)
  and fan the statement out to all of them.
- Provide a **practical, fast configuration** via a JSON config file passed with
  `--config`.
- **Zero breaking change** for existing users: the current CLI flag mode keeps
  identical behavior and response formats (dual mode).

## Non-Goals

- MCP resource exposure for databases (discovery) — future evolution, the
  registry design supports it later.
- New database engines.
- Connection pooling configuration.
- Dynamic (runtime) database registration through tools.

## 1. Configuration File (`databases.json`)

```json
{
  "databases": [
    {
      "name": "ventas",
      "type": "sqlserver",
      "server": "prod-db",
      "database": "SalesDB",
      "user": "svc_mcp",
      "password": "***",
      "encrypt": false,
      "default": true
    },
    {
      "name": "analytics",
      "type": "postgresql",
      "host": "pg-analytics",
      "database": "warehouse",
      "user": "reader",
      "password": "***",
      "port": 5432
    },
    { "name": "local", "type": "sqlite", "path": "./data/test.db", "eager": true }
  ]
}
```

Rules:

- `name` — required, unique across the file. Used as the value in the tool
  parameter `databases`.
- `type` — required, one of `sqlite | sqlserver | postgresql | mysql`
  (case-insensitive, `postgres` accepted as alias of `postgresql`).
- `default` — optional boolean, at most one entry may be `true`. Used when a
  read tool omits `databases`.
- `eager` — optional boolean, default `false`. When `true`, the connection is
  validated at startup. When `false`, connection is lazy (on first use) and the
  server starts even if the database is unreachable.
- Engine-specific fields are exactly those the CLI flags accept today
  (`server`, `database`, `user`, `password`, `port`, `encrypt`, `tdsVersion`,
  `instanceName`, `connectionTimeout`, `host`, `ssl`, `awsIamAuth`,
  `awsRegion`, `path`).

## 2. `DbRegistry` (new `src/db/registry.ts`)

Replaces the module-level singleton in `src/db/index.ts` in multi mode:

- `class DbRegistry` holding `Map<string, DbAdapter>`.
- API: `register(entry)`, `get(name)`, `resolve(names: string[])`,
  `all()`, `initAll()` (eager), `closeAll()`, `hasDefault()`,
  `getDefaultName()`.
- Adapter instances are created at registration time via the existing
  `createDbAdapter(type, connectionInfo)` factory — **the four adapters are not
  modified**.
- Lazy connection: `init()` runs on first use and the outcome (success or
  failure) is cached for the process lifetime; a failed connection is surfaced
  in that database's result entry on every call until the server restarts.
- Validation at startup (fail-fast, `exit(1)`): unknown `type`, duplicate
  `name`, more than one `default`, missing required fields (engine-specific,
  mirroring current CLI validation).

`src/db/index.ts` becomes a **dual-mode facade**:

- Legacy single mode: existing `initDatabase`, `dbAll`, `dbRun`, `dbExec`,
  `dbExecuteProcedure`, `getDatabaseMetadata`, `getListTablesQuery`, etc.
  remain untouched and behave exactly as today.
- Multi mode: `initRegistryFromConfig(configPath)` plus fan-out helpers
  (e.g. `dbAllOn(names, query, params)`) that resolve adapters and execute in
  parallel with per-database isolation.

## 3. Tool Changes

Every database tool gains an optional parameter `databases: string[]` in its
input schema.

| Tool | `databases` required? |
|---|---|
| `write_query`, `create_table`, `alter_table`, `drop_table`, `execute_stored_procedure` | **Yes** (error if omitted) |
| `read_query`, `export_query`, `list_tables`, `describe_table`, `list_indexes`, `list_table_indexes`, `describe_index` | No — omitted falls back to the `default` database; if none configured, error listing available names |

Semantics:

- Resolution errors fail fast **before** executing anything: unknown database
  name → error listing available names; `databases: []` → treated as omitted
  (default semantics).
- Duplicate names in the parameter are deduplicated.
- Fan-out executes in parallel (`Promise.all`); failures are isolated per
  database.
- Multi-mode response shape:

```json
{
  "databases": {
    "ventas":   { "success": true,  "data": [ ... ] },
    "analytics": { "success": false, "error": "Table not found" }
  }
}
```

- Legacy mode (no `--config`): response formats are **identical** to today.
  The branch lives in the fan-out helper, not in each tool.
- `append_insight` / `list_insights` are untouched (not database tools).
- `export_query` CSV/JSON conversion applies per database result.

## 4. CLI Dual Mode

- `node dist/src/index.js --config databases.json` → multi mode.
- No `--config` → current flag parsing and behavior unchanged.
- `--config` combined with engine flags (`--sqlserver`, `--postgresql`,
  `--mysql`) or a positional path → clear conflict error, `exit(1)`.
- Config path resolution is relative to the current working directory.

## 5. Error Handling

| Case | Behavior |
|---|---|
| Unknown `databases` name | Fail fast before execution; error lists available names |
| Connection failure on first use | Isolated: that DB returns `{ success: false, error }`; others continue |
| Query failure in one DB | Isolated per-DB entry |
| Invalid config file / validation | Exit at startup with clear message |
| `databases` omitted on write/DDL tools | Error: "databases parameter is required for this tool" |
| `databases` omitted on read tools, no default configured | Error listing available databases |

## 6. Testing

The project has no test framework (no `test` script in `package.json`).
Verification plan:

1. `npm run build` (TypeScript strict compile).
2. Smoke script with two temporary SQLite databases:
   - `read_query` across both → per-DB map with data.
   - `write_query` without `databases` → error.
   - Table missing in one DB → partial success (`success: false` in one entry).
   - Unknown DB name → fail-fast error.
3. Legacy regression: positional SQLite path and each engine flag path behave
   as before (manual verification against current behavior).
4. Config validation cases: duplicate names, unknown type, two defaults,
   missing required fields → startup errors.

## 7. Documentation

- `readme.md`: new `--config` usage section with a full example.
- Docusaurus docs (`docs/docs/`): multi-database guide + config reference.

## 8. Compatibility & Migration

- Existing users: no change required; flags mode is untouched.
- Response format differs **only** in multi mode (map shape), which is new
  behavior — no existing client depends on it.
