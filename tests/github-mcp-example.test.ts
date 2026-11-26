import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { inspectGitHubRepository } from "../examples/07/github-repository.ts";
import type { McpToolClient, JsonObject } from "../src/index.ts";

// 这是离线契约替身，不是连接 GitHub 后采集的数据。
const definition = {
  name: "search_repositories",
  description: "Search repositories",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string" },
      perPage: { type: "number", minimum: 1, maximum: 100 },
    },
    required: ["query"],
  },
};
const target = { owner: "huggingface", repo: "smolagents" };
function fixture() {
  const calls: { name: string; arguments: JsonObject }[] = [];
  const output: string[] = [];
  const client: McpToolClient = {
    async listTools(params) {
      return params.cursor
        ? { tools: [definition] }
        : { tools: [{ name: "other", inputSchema: { type: "object" } }], nextCursor: "second" };
    },
    async callTool(params) {
      calls.push(params);
      return { content: [{ type: "text", text: '{"total_count":0,"items":[]}' }] };
    },
  };
  return { client, calls, output, write: (text: string) => output.push(text) };
}

test("GitHub 客户端示例分页列出工具，原样保留 Schema，并只调用一次指定仓库查询", async () => {
  const { client, calls, write, output } = fixture();
  await inspectGitHubRepository(client, target, write);
  assert.deepEqual(calls, [
    {
      name: "search_repositories",
      arguments: { query: "repo:huggingface/smolagents", perPage: 1, minimal_output: true },
    },
  ]);
  assert.ok(output.includes("  other") && output.includes("  search_repositories"));
  assert.ok(output.some((text) => text.includes('"minimum": 1')));
  assert.ok(output.some((text) => text.includes("total_count"))); // 零命中按服务结果展示，不能伪造成找到仓库。
});

test("缺失工具、重复游标、坏列表或 Schema 不会触发 GitHub 工具调用", async () => {
  for (const raw of [
    { tools: [] },
    { tools: [], nextCursor: "same" },
    {},
    { tools: [{ name: "search_repositories" }] },
  ]) {
    const { client, calls, write } = fixture();
    client.listTools = async () => raw;
    await assert.rejects(inspectGitHubRepository(client, target, write));
    assert.equal(calls.length, 0);
  }
});

test("拒绝将 URL 或任意搜索表达式当作 owner/repo", async () => {
  const { client, calls, write } = fixture();
  for (const invalid of [
    { owner: "repo:other/x", repo: "x" },
    { owner: "huggingface", repo: "https://github.com/x/y" },
  ]) {
    await assert.rejects(inspectGitHubRepository(client, invalid, write), /owner\/repo/);
  }
  assert.equal(calls.length, 0);
});

test("原始响应保留结构化结果；远端业务错误被展示并报告失败", async () => {
  const { client, write, output } = fixture();
  client.callTool = async () => ({ content: [], structuredContent: { total_count: 0, items: [] } });
  await inspectGitHubRepository(client, target, write);
  assert.ok(output.some((text) => text.includes("structuredContent")));
  client.callTool = async () => ({
    isError: true,
    content: [{ type: "text", text: "Bad credentials" }],
  });
  await assert.rejects(inspectGitHubRepository(client, target, write), /执行失败/);
  assert.ok(output.some((text) => text.includes("Bad credentials")));
});

test("示例向发现和调用转发取消信号；没有 Token 的 CLI 不启动服务", async () => {
  const { client, write } = fixture();
  const signal = new AbortController().signal;
  client.listTools = async (_params, options) => {
    assert.equal(options?.signal, signal);
    return { tools: [definition] };
  };
  client.callTool = async (_params, options) => {
    assert.equal(options?.signal, signal);
    return { content: [] };
  };
  await inspectGitHubRepository(client, target, write, { signal });
  const env = { ...process.env };
  delete env.GITHUB_PERSONAL_ACCESS_TOKEN;
  env.GITHUB_MCP_SERVER_BIN = "must-not-be-started";
  const child = spawnSync(process.execPath, ["examples/07-github-mcp.ts"], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /请先在 .env 中配置 GITHUB_PERSONAL_ACCESS_TOKEN/);
  assert.ok(!child.stdout.includes("连接本地"));
});
