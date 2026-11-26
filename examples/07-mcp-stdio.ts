import assert from "node:assert/strict";
import {
  StdioMcpClient,
  loadMcpTools,
  ToolCallingAgent,
  CodeAgent,
  ScriptedModel,
  toolReply,
  textReply,
} from "../src/index.ts";
import { demoMcpServerSource } from "./07/demo-server.ts";

// 启动真实本地子进程，不联网、不调用真实 LLM。示例服务提供两个工具，仅选择加法。
const client = await StdioMcpClient.connect({
  command: process.execPath,
  args: ["--input-type=module", "-e", demoMcpServerSource],
});
try {
  const tools = await loadMcpTools(client, ["remote_add"]);
  const toolAgent = new ToolCallingAgent({
    tools,
    model: new ScriptedModel([
      toolReply("remote_add", { a: 19, b: 23 }),
      (messages) => {
        const last = messages.at(-1);
        if (last?.role !== "tool") throw new Error("缺少远端工具观察");
        // MCP text 作为 JSON 字符串进入 tool 消息，先解码，再转数值。
        return toolReply("final_answer", {
          answer: Number(JSON.parse(last.content)),
        });
      },
    ]),
  });
  const codeAgent = new CodeAgent({
    tools,
    model: new ScriptedModel([
      textReply(
        "```javascript\nstate.sum = Number(tools.remote_add({a:19,b:23}));\nconsole.log(state.sum);\n```",
      ),
      textReply("```javascript\nfinal_answer(state.sum);\n```"),
    ]),
  });
  for (const [name, agent] of [
    ["ToolCallingAgent", toolAgent],
    ["CodeAgent", codeAgent],
  ] as const) {
    const result = await agent.run("通过 MCP 远端工具计算 19 + 23");
    assert.equal(result.status, "success");
    assert.equal(result.output, 42);
    console.log(name, result.status, result.output);
  }
} finally {
  await client.close();
}
