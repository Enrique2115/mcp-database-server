---
id: multi-database-setup
title: Multiple Databases (Config File)
---

# Multiple Databases (Config File)

This guide explains how to connect to several databases at once (mixing engines) using a JSON config file.

## Configuration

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

Each entry requires a unique `name` and a `type` (`sqlite`, `sqlserver`, `postgresql`/`postgres`, `mysql`), plus the connection fields for that engine (same fields as the CLI flags). Options: `default: true` (base for read tools when `databases` is omitted, at most one) and `eager: true` (validate the connection at startup; default is lazy). If no entry has `default: true`, read tools that omit `databases` will return an error asking you to specify the databases explicitly.

## Databases Parameter

Every database tool accepts a `databases` parameter (array of names from the config):

- **Required** for `write_query`, `create_table`, `alter_table`, `drop_table`, `execute_stored_procedure`.
- **Optional** for read tools (`read_query`, `export_query`, `list_tables`, `describe_table`, `list_indexes`, `list_table_indexes`, `describe_index`) — falls back to the `default` database.

## Results

Results come back per database with isolated success/error:

```json
{ "databases": { "ventas": { "success": true, "data": [...] }, "analytics": { "success": false, "error": "Table not found" } } }
```

> `--config` cannot be combined with the single-database CLI flags.
