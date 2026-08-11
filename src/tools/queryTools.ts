import { dbAll, dbRun, isMultiDbMode, getRegistry } from '../db/index.js';
import { formatSuccessResponse, convertToCSV } from '../utils/formatUtils.js';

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
      if (format !== "csv" && format !== "json") {
        throw new Error("Unsupported export format. Use 'csv' or 'json'");
      }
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