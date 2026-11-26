import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  StdioMcpClient,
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
import { demoMcpServerSource } from "../examples/07/demo-server.ts";

const context = () => ({ signal: new AbortController().signal });
const server = (mode = "normal", pidFile?: string) => ({
  command: process.execPath,
  args: ["--input-type=module", "-e", demoMcpServerSource, mode, ...(pidFile ? [pidFile] : [])],
});
async function connect(t: TestContext, mode = "normal") {
  const client = await StdioMcpClient.connect(server(mode));
  t.after(() => client.close());
  return client;
}
async function dead(pid: number): Promise<void> {
  for (let count = 0; count < 100; count++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await delay(20);
  }
  assert.fail(`MCP 子进程 ${pid} 没有退出`);
}

test("真实 stdio 握手、分页、工具选择，关闭幂等且子进程退出", async (t) => {
  const client = await connect(t);
  const pid = client.pid!;
  assert.ok(pid > 0);
  const tools = await loadMcpTools(client, ["remote_add"]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["remote_add"],
  );
  assert.equal(await tools[0]!.call({ a: 19, b: 23 }, context()), "42");
  const first = client.close();
  assert.equal(client.close(), first);
  await first;
  await dead(pid);
  await assert.rejects(client.listTools({}), /已关闭/);
});

test("两种 Agent 通过实际子进程调用工具，错误恢复与轨迹均保留", async (t) => {
  const client = await connect(t);
  const tools = await loadMcpTools(client, ["remote_add"]);
  const result = await new ToolCallingAgent({
    tools,
    model: new ScriptedModel([
      toolReply("remote_add", { a: 13, b: 1 }),
      (messages) => {
        assert.match(messages.at(-1)!.content, /业务错误/);
        return toolReply("remote_add", { a: 19, b: 23 });
      },
      (messages) =>
        toolReply("final_answer", { answer: Number(JSON.parse(messages.at(-1)!.content)) }),
    ]),
  }).run("recover");
  assert.equal(result.output, 42);
  assert.equal(result.summary.errorCount, 1);
  const trace = result.steps.flatMap((step) =>
    step.kind === "action" ? (step.toolExecutions ?? []) : [],
  );
  assert.ok(trace.some((call) => call.name === "remote_add" && call.output === "42"));
  const code = await new CodeAgent({
    tools,
    model: new ScriptedModel([
      textReply("```javascript\nstate.answer = Number(tools.remote_add({a:19,b:23}));\n```"),
      textReply("```javascript\nfinal_answer(state.answer);\n```"),
    ]),
  }).run("code");
  assert.equal(code.status, "success");
  assert.equal(code.output, 42);
});

test("真实远端业务失败、JSON-RPC 错误与坏结果可以区分", async (t) => {
  const normal = await connect(t);
  const [business] = await loadMcpTools(normal, ["remote_add"]);
  await assert.rejects(
    business!.call({ a: 13, b: 1 }, context()),
    (error: Error) => error instanceof ToolError && error.cause instanceof McpRemoteToolError,
  );
  for (const mode of ["rpc_error", "bad_result"]) {
    const client = await connect(t, mode);
    const [tool] = await loadMcpTools(client, ["remote_add"]);
    await assert.rejects(
      tool!.call({ a: 1, b: 2 }, context()),
      (error: Error) => error instanceof ToolError && error.cause instanceof McpProtocolError,
    );
  }
});

test("取消和请求超时发送取消通知，之后同一连接仍可调用", async (t) => {
  const client = await connect(t, "hang_call");
  await loadMcpTools(client, ["remote_add", "remote_echo"]);
  const controller = new AbortController();
  const reason = new Error("stop call");
  const pending = client.callTool(
    { name: "remote_add", arguments: { a: 1, b: 2 } },
    { signal: controller.signal },
  );
  setImmediate(() => controller.abort(reason));
  await assert.rejects(pending, (error) => error === reason);
  await assert.rejects(
    client.callTool({ name: "remote_add", arguments: { a: 1, b: 2 } }, { timeoutMs: 30 }),
    { name: "TimeoutError" },
  );
  const [echo] = await loadMcpTools(client, ["remote_echo"]);
  assert.equal(await echo!.call({ text: "cancellations" }, context()), "2");
});

test("关闭连接使进行中请求失败，服务退出后拒绝新请求", async (t) => {
  const hanging = await connect(t, "hang_call");
  const pending = hanging.callTool({ name: "remote_add", arguments: { a: 1, b: 2 } });
  const rejected = assert.rejects(pending, McpProtocolError);
  await hanging.close();
  await rejected;
  const exiting = await connect(t);
  await assert.rejects(
    exiting.callTool({ name: "remote_echo", arguments: { text: "exit" } }),
    McpProtocolError,
  );
  await assert.rejects(exiting.listTools({}), McpProtocolError);
});

test("迟到响应不会覆盖取消结果，也不污染后续调用", async (t) => {
  const client = await connect(t, "slow_call");
  const pending = client.callTool(
    { name: "remote_add", arguments: { a: 19, b: 23 } },
    { timeoutMs: 20 },
  );
  await assert.rejects(pending, { name: "TimeoutError" });
  await delay(120);
  const [echo] = await loadMcpTools(client, ["remote_echo"]);
  assert.equal(await echo!.call({ text: "after late reply" }, context()), "after late reply");
});

test("启动失败、未声明 tools、握手超时与预取消均清理或避免启动", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "smolagent-mcp-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    StdioMcpClient.connect({ command: join(directory, "missing") }),
    McpProtocolError,
  );
  for (const mode of ["no_tools", "hang_init"]) {
    const pidFile = join(directory, mode);
    await assert.rejects(StdioMcpClient.connect(server(mode, pidFile), { timeoutMs: 1000 }));
    await dead(Number(await readFile(pidFile, "utf8")));
  }
  const signal = AbortSignal.abort(new Error("already stopped"));
  const marker = join(directory, "never-started");
  await assert.rejects(
    StdioMcpClient.connect(server("normal", marker), { signal }),
    /already stopped/,
  );
  await assert.rejects(access(marker));
  await assert.rejects(StdioMcpClient.connect({ command: " " }), TypeError);
  await assert.rejects(
    StdioMcpClient.connect({ command: process.execPath, requestTimeoutMs: 0 }),
    RangeError,
  );
});

test("握手进行中取消仍清理已启动的子进程并保留取消原因", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "smolagent-mcp-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pidFile = join(directory, "pid");
  const controller = new AbortController();
  const reason = new Error("cancel startup");
  const pending = StdioMcpClient.connect(server("hang_init", pidFile), {
    signal: controller.signal,
  });
  const rejected = assert.rejects(pending, (error) => error === reason);
  let pid: number | undefined;
  for (let i = 0; i < 100; i++) {
    try {
      pid = Number(await readFile(pidFile, "utf8"));
      break;
    } catch {
      await delay(20);
    }
  }
  controller.abort(reason);
  await rejected;
  assert.ok(pid);
  await dead(pid);
});

test("stdio 关闭对不响应 EOF 与 SIGTERM 的直接子进程升级终止", { timeout: 12_000 }, async (t) => {
  if (process.platform === "win32") return t.skip("POSIX 信号语义");
  const client = await connect(t, "stubborn");
  const pid = client.pid!;
  await client.close();
  await dead(pid);
});
