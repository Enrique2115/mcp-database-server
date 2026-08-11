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
