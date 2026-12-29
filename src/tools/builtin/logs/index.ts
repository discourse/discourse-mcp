import type { ToolDefinition } from "../../definition.js";
import { listLogsTool } from "./list_logs.js";
import { getLogTool } from "./get_log.js";

export { listLogsTool, getLogTool };
export const logTools = [listLogsTool, getLogTool] as const satisfies readonly ToolDefinition[];
