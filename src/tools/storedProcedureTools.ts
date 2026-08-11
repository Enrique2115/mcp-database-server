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