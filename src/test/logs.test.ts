import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SiteState } from "../site/state.js";
import { getLogTool, listLogsTool, logTools } from "../tools/builtin/logs/index.js";
import { registerToolDefinitions } from "../tools/definition.js";
import { Logger } from "../util/logger.js";

const site = "https://forum.example.com/community";
const row = { key: "a1", message: "Failed job", severity: 3, count: 7, timestamp: 1700000000100, first_timestamp: 1700000000000 };
const list = listLogsTool.name;
const get = getLogTool.name;

function nextCursor(result: Awaited<ReturnType<Client["callTool"]>>) {
  const data = result.structuredContent;
  assert.ok(data && typeof data === "object" && "next_cursor" in data && typeof data.next_cursor === "string");
  return data.next_cursor;
}

async function harness(t: TestContext, ...responses: Response[]) {
  const logger = new Logger("silent");
  const siteState = new SiteState({
    logger,
    timeoutMs: 5000,
    defaultAuth: { type: "none" },
    authOverrides: [
      { site, api_key: "test-key", api_username: "admin" },
      { site: "https://other.example.com", api_key: "other-key", api_username: "admin" },
    ],
  });
  const server = new McpServer({ name: "logs-test", version: "1" });
  const client = new Client({ name: "logs-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerToolDefinitions(logTools, { server, siteState, logger, maxReadLength: 1000 }, {
    allowWrites: false, toolsMode: "discourse_api_only", toolsets: ["logs"],
  });
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    requests.push(new Request(input, init));
    const response = responses.shift();
    assert.ok(response, "Unexpected Logster request");
    return response;
  });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  siteState.selectSite(site);

  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  return { call, siteState, requests };
}

test("Logster search sends credentials in headers and returns the matching message in a group", async (t) => {
  const group = {
    group: true, severity: -1, regex: "private", count: 11, row_id: row.key,
    messages: [{ ...row, key: "b2", message: "private" }, row],
  };
  const last = { ...row, key: "c3", message: "x".repeat(401), env: { params: "private" }, backtrace: "private" };
  const { call, requests } = await harness(t, Response.json({
    messages: [{ ...row, key: "d4" }, group, last], total: 45, search: "private",
  }));
  const result = await call(list, { search: "foo & bar", severities: ["error", "fatal"], before: "ef", limit: 2 });
  assert.ok(!result.isError);
  const [request] = requests;
  assert.equal(request.method, "POST");
  assert.equal(request.url, site + "/logs/messages.json");
  assert.equal(request.headers.get("Api-Key"), "test-key");
  assert.equal(request.headers.get("Api-Username"), "admin");
  assert.equal(request.headers.get("X-Requested-With"), "XMLHttpRequest");
  assert.deepEqual(Object.fromEntries(await request.formData()), {
    regex_search: "false", search: "foo & bar", filter: "3_4", before: "ef",
  });
  const { count, ...fields } = row;
  const expected = {
    next_cursor: nextCursor(result),
    total_unfiltered: 45,
    logs: [
      { ...fields, search_count: count, key: "c3", message: "x".repeat(400), severity: "error", message_truncated: true },
      { ...fields, search_count: count, severity: "error", message_truncated: false, group_count: 11 },
    ],
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("Logster accepts an empty search and returns the first message after a given key", async (t) => {
  const { call, requests } = await harness(
    t,
    Response.json({ messages: [], total: 2 }),
    Response.json({ messages: [row, { ...row, key: "b2" }], total: 2 }),
  );
  assert.deepEqual((await call(list)).structuredContent, { logs: [], total_unfiltered: 2 });
  assert.deepEqual(Object.fromEntries(await requests[0].formData()), { regex_search: "false" });
  const result = await call(list, { after: "00", limit: 1 });
  assert.equal((await requests[1].formData()).get("after"), "00");
  assert.deepEqual(result.structuredContent, {
    next_cursor: nextCursor(result),
    total_unfiltered: 2, logs: [{ ...row, severity: "error", message_truncated: false }],
  });
});

test("discourse_get_log limits environment fields and truncates long backtraces", async (t) => {
  const env = { REQUEST_METHOD: "POST", time: row.timestamp, application_version: "abc1234" };
  const backtrace = "app/job.rb:42\n".repeat(100);
  const { call, requests } = await harness(t, Response.json({
    ...row, backtrace,
    env: [{ ...env, params: { password: "private" }, HTTP_COOKIE: "private" }, { REQUEST_URI: "private" }],
  }));
  const result = await call(get, { key: row.key });
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url, site + "/logs/show/a1.json");
  assert.equal(requests[0].headers.get("Api-Key"), "test-key");
  assert.deepEqual(result.structuredContent, {
    ...row, severity: "error", environment: [env],
    message_truncated: false,
    backtrace: backtrace.slice(0, 1000),
    backtrace_truncated: true,
  });
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
});

test("The log tools reject invalid arguments and missing credentials before sending a request", async (t) => {
  const { call, requests, siteState } = await harness(t);
  for (const args of [{ limit: 0 }, { limit: 51 }, { severities: ["bad"] }, { before: "a", after: "b" }, { before: "../" }]) {
    assert.equal((await call(list, args)).isError, true);
  }
  assert.equal((await call(get, { key: "../clear" })).isError, true);
  siteState.selectSite("https://anonymous.example.com");
  assert.equal((await call(list)).isError, true);
  assert.equal((await call(get, { key: row.key })).isError, true);
  assert.equal(requests.length, 0);
});

test("The log tools omit response data on key mismatches, malformed responses and access errors", async (t) => {
  const { call, requests } = await harness(
    t,
    Response.json({ ...row, message: "private", key: "b2" }),
    Response.json({ messages: [{ ...row, severity: "private" }], total: 1 }),
    Response.json({ error: "private" }, { status: 403 }),
    new Response("private", { status: 404 }),
  );
  for (const name of [get, list, list, get]) {
    const result = await call(name, name === get ? { key: row.key } : {});
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.equal(requests.length, 4);
});

test("Both tools preserve Logster text within the length limit", async (t) => {
  const message = "ActionController::InvalidAuthenticityToken: Session expired\r\nGET /topics?page=2";
  const backtrace = "app/session.rb:42\r\napp/request.rb:10";
  const entry = { ...row, message, backtrace };
  const { call } = await harness(
    t,
    Response.json({ messages: [entry], total: 1 }),
    Response.json(entry),
  );
  const summary = { ...row, message, severity: "error", message_truncated: false };
  assert.deepEqual((await call(list)).structuredContent, { logs: [summary], total_unfiltered: 1 });
  assert.deepEqual((await call(get, { key: row.key })).structuredContent, {
    ...summary, backtrace, backtrace_truncated: false, environment: [],
  });
});

test("discourse_get_log applies the length limit to each field separately", async (t) => {
  const message = "x".repeat(1001);
  const backtrace = "app/job.rb:42";
  const { call } = await harness(t, Response.json({ ...row, message, backtrace }));
  assert.deepEqual((await call(get, { key: row.key })).structuredContent, {
    ...row, severity: "error", environment: [],
    message: message.slice(0, 1000), message_truncated: true,
    backtrace, backtrace_truncated: false,
  });
});

test("discourse_get_log keeps valid fields when other fields in the same sample are invalid", async (t) => {
  const env = [
    { time: row.timestamp, REQUEST_METHOD: "GET", application_version: "unknown", params: "private" },
    { time: "invalid", REQUEST_METHOD: "invalid", application_version: "abc1234" },
    { application_version: "unknown" },
    null,
  ];
  const { call } = await harness(t, Response.json({ ...row, env }));
  const result = await call(get, { key: row.key });
  assert.deepEqual(result.structuredContent, {
    ...row, severity: "error", message_truncated: false, backtrace: null, backtrace_truncated: false,
    environment: [{ time: row.timestamp, REQUEST_METHOD: "GET" }, { application_version: "abc1234" }],
  });
});

test("A text search returns search_count and the message details return count", async (t) => {
  const { call } = await harness(
    t,
    Response.json({ messages: [{ ...row, count: 1 }], total: 1 }),
    Response.json({ ...row, env: null }),
  );
  const { count, ...fields } = row;
  const result = await call(list, { search: "matching request" });
  assert.deepEqual(result.structuredContent, {
    logs: [{ ...fields, search_count: 1, severity: "error", message_truncated: false }],
    total_unfiltered: 1,
  });
  const detail = await call(get, { key: row.key });
  assert.deepEqual(detail.structuredContent, {
    ...fields, count, severity: "error", message_truncated: false, backtrace: null,
    backtrace_truncated: false, environment: [],
  });
});

test("Each cursor tracks only the groups returned so far", async (t) => {
  const grouped = (id: string) => ({
    group: true, regex: "/private-" + id + "/", count: 2, row_id: id, messages: [{ ...row, key: id }],
  });
  const { call, requests } = await harness(
    t,
    Response.json({ messages: [grouped("b2"), grouped("c3")], total: 5 }),
    Response.json({ messages: [row, grouped("b2")], total: 5 }),
    Response.json({ messages: [row], total: 5 }),
  );
  const first = await call(list, { limit: 1, severities: ["error"], search: "timeout" });
  assert.doesNotMatch(JSON.stringify(first), /private/);
  const second = await call(list, { cursor: nextCursor(first) });
  assert.doesNotMatch(JSON.stringify(second), /private/);
  const form = await requests[1].formData();
  assert.equal(form.get("before"), "c3");
  assert.equal(form.get("filter"), "3");
  assert.equal(form.get("search"), "timeout");
  assert.deepEqual(form.getAll("known_groups[]"), ["/private-c3/"]);
  const third = await call(list, { cursor: nextCursor(second) });
  assert.ok(!third.isError);
  const next = await requests[2].formData();
  assert.equal(next.get("before"), "b2");
  assert.deepEqual(next.getAll("known_groups[]"), ["/private-c3/", "/private-b2/"]);
});

test("discourse_list_logs rejects cursors with new filters or a different site", async (t) => {
  const { call, siteState, requests } = await harness(t, Response.json({ messages: [row], total: 1 }));
  const cursor = nextCursor(await call(list, { limit: 1 }));
  assert.equal((await call(list, { cursor, search: "different" })).isError, true);
  siteState.selectSite("https://other.example.com");
  assert.equal((await call(list, { cursor })).isError, true);
  assert.equal(requests.length, 1);
});

for (const direction of ["before", "after"] as const) {
  test(`Logster resumes ${direction} the last key in search order and lists the newest message first`, async (t) => {
    const messages = [row, { ...row, key: "b2" }, { ...row, key: "c3" }];
    const remaining = direction === "after" ? messages[2] : messages[0];
    const { call, requests } = await harness(
      t,
      Response.json({ messages, total: 3 }),
      Response.json({ messages: [remaining], total: 3 }),
    );
    const first = await call(list, { [direction]: "00", limit: 2 });
    const expected = (key: string) => ({ ...row, key, severity: "error", message_truncated: false });
    const cursor = nextCursor(first);
    assert.deepEqual(first.structuredContent, {
      logs: (direction === "after" ? ["b2", "a1"] : ["c3", "b2"]).map(expected),
      total_unfiltered: 3,
      next_cursor: cursor,
    });

    const second = await call(list, { cursor });
    assert.deepEqual(Object.fromEntries(await requests[1].formData()), {
      regex_search: "false", [direction]: "b2",
    });
    assert.deepEqual(second.structuredContent, { logs: [expected(remaining.key)], total_unfiltered: 3 });
  });
}

test("The 101st cursor replaces the oldest cursor", async (t) => {
  const pages = Array.from({ length: 101 }, () => Response.json({ messages: [row], total: 1 }));
  const { call, requests } = await harness(t, ...pages, Response.json({ messages: [], total: 1 }));
  const ids = [];
  for (let i = 0; i < 101; i++) ids.push(nextCursor(await call(list, { limit: 1 })));
  assert.equal((await call(list, { cursor: ids[0] })).isError, true);
  assert.equal(requests.length, 101);
  assert.deepEqual((await call(list, { cursor: ids[1] })).structuredContent, { logs: [], total_unfiltered: 1 });
});

test("The log tools preserve the HTTP status and omit the error body", async (t) => {
  const { call } = await harness(t, new Response("private", { status: 403 }));
  const result = await call(list);
  assert.ok(Array.isArray(result.content) && result.content[0].type === "text");
  assert.equal(JSON.parse(result.content[0].text).status, 403);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("Each result requires exactly one of count and search_count", () => {
  const schema = listLogsTool.outputSchema;
  assert.ok(schema);
  const { count, ...fields } = row;
  const valid = (counts: Record<string, number>) => schema.safeParse({
    logs: [{ ...fields, severity: "error", message_truncated: false, ...counts }],
    total_unfiltered: 1,
  }).success;
  assert.ok(valid({ count }));
  assert.ok(valid({ search_count: 1 }));
  assert.equal(valid({}), false);
  assert.equal(valid({ count, search_count: 1 }), false);
});
