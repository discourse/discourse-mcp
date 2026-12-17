import { z } from "zod";
import { jsonError, jsonResponse, withRateLimit } from "../../util/json_response.js";
import { defineTool } from "../definition.js";
import { readAnnotations, upstreamError } from "./common/helpers.js";

const MAX_BYTES = 25 * 1024 * 1024;

const schema = z.object({
  upload: z
    .string()
    .regex(/^upload:\/\/[a-zA-Z0-9]+(\.[a-zA-Z0-9._-]+)?$/)
    .describe("The upload:// link from a post's raw content, e.g. upload://abc123.png"),
});

export const readUploadTool = defineTool({
  name: "discourse_read_upload",
  title: "Read Upload",
  description: "View an image or read an attachment, audio, or video from a post, using the upload:// link in its raw content. Limited to 25 MB.",
  schema,
  availability: "always",
  toolsets: ["topics", "uploads"],
  annotations: readAnnotations(),
  handler: async ({ upload }, _extra, ctx) => {
    try {
      const { base, client } = ctx.siteState.ensureSelectedSite();
      const path = `/uploads/short-url/${upload.slice("upload://".length)}`;
      const { data, mimeType } = await withRateLimit(`discourse-api:${base}`, () => client.getBinary(path), 200);
      if (data.length > MAX_BYTES) return jsonError("Upload is larger than 25 MB", { bytes: data.length });

      if (/^text\/|\b(json|xml|yaml)$/.test(mimeType)) {
        const text = data.toString("utf8");
        return jsonResponse({ upload, mime_type: mimeType, text: text.slice(0, ctx.maxReadLength), truncated: text.length > ctx.maxReadLength });
      }

      const blob = data.toString("base64");
      if (/^image\/(png|jpeg|gif|webp)$/.test(mimeType)) return { content: [{ type: "image", data: blob, mimeType }] };
      if (mimeType.startsWith("audio/")) return { content: [{ type: "audio", data: blob, mimeType }] };
      return { content: [{ type: "resource", resource: { uri: `${base}${path}`, mimeType, blob } }] };
    } catch (error) {
      return upstreamError(`Failed to read ${upload}`, error);
    }
  },
});
