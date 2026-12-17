import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { Logger } from "../util/logger.js";
import { SiteState } from "../site/state.js";
import { readUploadTool } from "../tools/builtin/read_upload.js";

const data = Buffer.from([0, 1, 2, 255]);

async function read(upload: string, responder: (url: string) => Response) {
  const logger = new Logger("silent");
  const siteState = new SiteState({ logger, timeoutMs: 5_000, defaultAuth: { type: "user_api_key", key: "secret" } });
  siteState.selectSite("https://example.com/forum");
  const calls: Array<{ url: string; key?: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), key: (init?.headers as Record<string, string>)["User-Api-Key"] });
    return responder(String(input));
  }) as typeof fetch;
  try {
    const ctx = { server: {} as any, siteState, logger, maxReadLength: 5 };
    const result = await readUploadTool.handler({ upload }, {} as any, ctx, {} as any) as any;
    return { result, calls };
  } finally { globalThis.fetch = original; }
}

const file = (body: BodyInit, type: string) => () => new Response(body, { headers: { "Content-Type": type } });

test("read upload returns each file type as the matching content", async () => {
  const blob = data.toString("base64");
  const uri = "https://example.com/forum/uploads/short-url/abc";
  const expected = {
    "image/png": { type: "image", data: blob, mimeType: "image/png" },
    "audio/mpeg": { type: "audio", data: blob, mimeType: "audio/mpeg" },
    "video/mp4": { type: "resource", resource: { uri, mimeType: "video/mp4", blob } },
  };
  for (const [type, content] of Object.entries(expected)) {
    const { result } = await read("upload://abc", file(data, type));
    assert.deepEqual(result.content, [content]);
  }

  const { result } = await read("upload://abc.csv", file("one,two", "text/csv; charset=utf-8"));
  assert.deepEqual(JSON.parse(result.content[0].text), { upload: "upload://abc.csv", mime_type: "text/csv", text: "one,t", truncated: true });
});

test("read upload does not send credentials to another origin", async () => {
  const { result, calls } = await read("upload://abc.png", (url) =>
    url.startsWith("https://example.com/")
      ? new Response(null, { status: 302, headers: { Location: "https://cdn.example.net/abc.png" } })
      : file(data, "image/png")());
  assert.equal(result.content[0].type, "image");
  assert.deepEqual(calls, [
    { url: "https://example.com/forum/uploads/short-url/abc.png", key: "secret" },
    { url: "https://cdn.example.net/abc.png", key: undefined },
  ]);
});

test("read upload reports failures and only accepts upload links", async () => {
  const { result } = await read("upload://abc.png", () => new Response("", { status: 404 }));
  assert.equal(result.isError, true);
  for (const upload of ["https://evil.example/a.png", "upload://../admin.json"]) {
    assert.equal(readUploadTool.schema.safeParse({ upload }).success, false);
  }
});

test("read upload publishes a pattern that accepts mixed-case links", () => {
  const { properties } = z.toJSONSchema(readUploadTool.schema) as any;
  assert.match("upload://os7WLQN6xK5wHVCz4kGxYtaVsUg.PNG", new RegExp(properties.upload.pattern));
});
