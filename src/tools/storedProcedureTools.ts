import { dbExecuteProcedure } from '../db/index.js';
import { formatSuccessResponse } from '../utils/formatUtils.js';

export async function executeStoredProcedure(name: string, params: Record<string, any> = {}) {
  try {
    const result = await dbExecuteProcedure(name, params);
    return formatSuccessResponse(result);
  } catch (error: any) {
    throw new Error(`Stored procedure error: ${error.message}`);
  }
}
