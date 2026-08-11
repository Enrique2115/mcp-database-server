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
