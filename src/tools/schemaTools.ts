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
    const query = await getListTablesQuery();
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

    const query = await getListTablesQuery();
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
    const query = await getListTablesQuery();
    const tables = await dbAll(query);
    const tableNames = tables.map((t) => t.name);

    if (!tableNames.includes(tableName)) {
      throw new Error(`Table '${tableName}' does not exist`);
    }

    const descQuery = await getDescribeTableQuery(tableName);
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