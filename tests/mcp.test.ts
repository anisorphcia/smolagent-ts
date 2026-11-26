import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  loadMcpTools,
  McpProtocolError,
  McpRemoteToolError,
  ToolError,
  ToolCallingAgent,
  CodeAgent,
  ScriptedModel,
  toolReply,
  textReply,
} from "../src/index.ts";
import type { McpToolClient, JsonObject } from "../src/index.ts";

const context = () => ({ signal: new AbortController().signal });
const schema = {
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
};
const entry = (name = "remote_echo", inputSchema: unknown = schema) => ({ name, inputSchema });
function fake(result: unknown = { content: [{ type: "text", text: "observed" }] }) {
  const calls: { name: string; arguments: JsonObject }[] = [];
  const client: McpToolClient = {
    async listTools() {
      return { tools: [entry()] };
    },
    async callTool(params) {
      calls.push(params);
      return result;
    },
  };
  return { calls, client };
}

test("分页发现按显式选择顺序返回，未知的未选 Schema 不影响选中工具", async () => {
  const pages: unknown[] = [];
  const { client, calls } = fake();
  client.listTools = async (params) => {
    pages.push(params);
    return params.cursor
      ? { tools: [entry("second")] }
      : { tools: [entry("ignored", { anyOf: [] }), entry("first")], nextCursor: "next" };
  };
  const tools = await loadMcpTools(client, ["second", "first"]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["second", "first"],
  );
  assert.deepEqual(pages, [{}, { cursor: "next" }]);
  assert.equal(await tools[0]!.call({ value: "input" }, context()), "observed");
  assert.deepEqual(calls, [{ name: "second", arguments: { value: "input" } }]);
});

test("拒绝无效选择、缺失工具、重复名称、坏列表与重复游标", async () => {
  const { client } = fake();
  for (const names of [[], ["final_answer"], ["bad-name"], ["remote_echo", "remote_echo"]]) {
    await assert.rejects(loadMcpTools(client, names), TypeError);
  }
  await assert.rejects(loadMcpTools(client, ["missing"]), /没有提供工具/);
  for (const raw of [
    {},
    { tools: [entry(), entry()] },
    { tools: [entry()], nextCursor: "" },
    { tools: [entry("")] },
  ]) {
    client.listTools = async () => raw;
    await assert.rejects(loadMcpTools(client, ["remote_echo"]), McpProtocolError);
  }
  client.listTools = async () => ({ tools: [], nextCursor: "same" });
  await assert.rejects(loadMcpTools(client, ["remote_echo"]), /分页游标/);
});

test("工具发现有页数与工具数量上限", async () => {
  const { client } = fake();
  let count = 0;
  client.listTools = async () => ({ tools: [], nextCursor: String(++count) });
  await assert.rejects(loadMcpTools(client, ["remote_echo"]), /64 页/);
  assert.equal(count, 64);
  client.listTools = async () => ({
    tools: Array.from({ length: 1001 }, (_, i) => entry(`tool_${i}`)),
  });
  await assert.rejects(loadMcpTools(client, ["remote_echo"]), /1000/);
});

test("转换嵌套 Schema，保留 JSON Schema 默认额外参数语义，错误参数不发给服务端", async () => {
  const { client, calls } = fake();
  client.listTools = async () => ({
    tools: [
      entry("remote_echo", {
        type: "object",
        properties: {
          data: {
            type: "array",
            items: {
              type: "object",
              properties: {
                flag: { type: "boolean" },
                n: { type: "integer" },
                label: { type: "string", enum: ["ok"] },
              },
              required: ["n"],
              additionalProperties: false,
            },
          },
        },
        required: ["data"],
      }),
    ],
  });
  const [tool] = await loadMcpTools(client, ["remote_echo"]);
  await tool!.call(
    { data: [{ n: 1, flag: false, label: "ok" }], extra: { retained: true } },
    context(),
  );
  assert.equal(calls.length, 1);
  for (const input of [
    { data: [{ n: 1.5 }] },
    { data: [{ n: 1, bad: 2 }] },
    { data: [{ n: 1, label: "bad" }] },
    { data: [{}] },
  ]) {
    await assert.rejects(tool!.call(input, context()), ToolError);
  }
  assert.equal(calls.length, 1);
});

test("不静默忽略远端 Schema 约束或结构化输出声明", async () => {
  const { client } = fake();
  for (const inputSchema of [
    { type: "object", properties: { n: { type: "number", minimum: 1 } } },
    { type: "object", additionalProperties: {} },
    { type: "object", required: ["unknown"] },
    { type: "object", properties: { x: { type: "string", enum: [1] } } },
    { type: "object", properties: { x: { $ref: "#/$defs/X" } } },
    { type: "object", properties: null },
    { type: "object", required: null },
    { type: "object", properties: { x: { type: "array", items: null } } },
    { type: "array" },
  ]) {
    client.listTools = async () => ({ tools: [entry("remote_echo", inputSchema)] });
    await assert.rejects(
      loadMcpTools(client, ["remote_echo"]),
      (error: Error) => error instanceof McpProtocolError && error.cause instanceof TypeError,
    );
  }
  client.listTools = async () => ({ tools: [{ ...entry(), outputSchema: { type: "object" } }] });
  await assert.rejects(loadMcpTools(client, ["remote_echo"]), /outputSchema/);
});

test("文本块合并为空或多行字符串，业务错误与坏结果保持不同原因", async () => {
  for (const [raw, expected] of [
    [{ content: [] }, ""],
    [
      {
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
      "a\nb",
    ],
  ] as const) {
    const [tool] = await loadMcpTools(fake(raw).client, ["remote_echo"]);
    assert.equal(await tool!.call({ value: "x" }, context()), expected);
  }
  const [business] = await loadMcpTools(
    fake({ isError: true, content: [{ type: "text", text: "out of stock" }] }).client,
    ["remote_echo"],
  );
  await assert.rejects(
    business!.call({ value: "x" }, context()),
    (error: Error) =>
      error instanceof ToolError &&
      error.cause instanceof McpRemoteToolError &&
      error.message.includes("out of stock"),
  );
  for (const raw of [
    {},
    { content: [], isError: "true" },
    { content: [], structuredContent: {} },
    { content: [{ type: "image", data: "x" }] },
    { content: [{ type: "text", text: "x".repeat(65_537) }] },
  ]) {
    const [tool] = await loadMcpTools(fake(raw).client, ["remote_echo"]);
    await assert.rejects(
      tool!.call({ value: "x" }, context()),
      (error: Error) => error instanceof ToolError && error.cause instanceof McpProtocolError,
    );
  }
});

test("发现取消、预取消、超时及时结束，不合作的客户端迟到回复不被提交", async (t: TestContext) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const controller = new AbortController();
  const reason = new Error("cancel discovery");
  const { client } = fake();
  let calls = 0;
  client.listTools = async () => {
    calls++;
    return new Promise(() => {});
  };
  controller.abort(reason);
  await assert.rejects(
    loadMcpTools(client, ["remote_echo"], { signal: controller.signal }),
    (error) => error === reason,
  );
  assert.equal(calls, 0);
  await assert.rejects(loadMcpTools(client, ["remote_echo"], { timeoutMs: 20 }), {
    name: "TimeoutError",
  });
  const slow = fake();
  let resolve: (value: unknown) => void = () => {};
  slow.client.callTool = () =>
    new Promise((done) => {
      resolve = done;
    });
  const [tool] = await loadMcpTools(slow.client, ["remote_echo"]);
  const active = new AbortController();
  const pending = tool!.call({ value: "x" }, { signal: active.signal });
  active.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  resolve({ content: [{ type: "text", text: "late" }] });
});

test("工具不继承发现的生命周期，可复用且遵守 Agent 预算", async () => {
  const { client, calls } = fake({ content: [{ type: "text", text: "42" }] });
  const discovery = new AbortController();
  const tools = await loadMcpTools(client, ["remote_echo"], { signal: discovery.signal });
  discovery.abort();
  const result = await new ToolCallingAgent({
    tools,
    maxToolCalls: 1,
    model: new ScriptedModel([
      toolReply("remote_echo", { value: "first" }),
      toolReply("remote_echo", { value: "second" }),
    ]),
  }).run("bounded");
  assert.equal(result.status, "budget_exceeded");
  assert.equal(calls.length, 1);
  const code = await new CodeAgent({
    tools,
    model: new ScriptedModel([
      textReply('```javascript\nfinal_answer(Number(tools.remote_echo({value:"third"})));\n```'),
    ]),
  }).run("reuse");
  assert.equal(code.output, 42);
  assert.equal(calls.length, 2);
});
