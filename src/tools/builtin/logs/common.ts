import { z } from "zod";
import { HttpError } from "../../../http/client.js";
import { jsonError } from "../../../util/json_response.js";
import { readAnnotations } from "../common/helpers.js";

export const readOnly = {
  availability: "always",
  toolsets: ["logs"],
  annotations: readAnnotations(),
} as const;

export const headers = { "X-Requested-With": "XMLHttpRequest" };
export const key = z.string().regex(/^[0-9a-f]{1,64}$/);
export const levels = ["debug", "info", "warn", "error", "fatal", "unknown"] as const;
export const timestamp = z.number().int().nonnegative();
export const message = z.object({
  key,
  message: z.string(),
  severity: z.number().int().min(0).max(levels.length - 1),
  count: z.number().int().positive(),
  timestamp,
  first_timestamp: timestamp.nullish(),
});

export const summary = message.omit({ count: true }).extend({
  severity: z.enum(levels),
  message_truncated: z.boolean(),
});

export function summarize(row: z.infer<typeof message>, limit = 400) {
  return {
    key: row.key,
    severity: levels[row.severity],
    timestamp: row.timestamp,
    first_timestamp: row.first_timestamp,
    message: row.message.slice(0, limit),
    message_truncated: row.message.length > limit,
  };
}

export function logError(error: unknown) {
  if (error instanceof HttpError) {
    return jsonError("Logster request failed. Check admin access, the logs:messages scope and the requested key.", { status: error.status });
  }
  return jsonError(error instanceof z.ZodError ? "Invalid Logster response." : "Logster request failed.");
}
