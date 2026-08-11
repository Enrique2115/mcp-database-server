import { readFileSync } from "fs";
import { DbAdapter, createDbAdapter } from "./adapter.js";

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
