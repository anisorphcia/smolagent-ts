import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createReadTextFileTool,
  createSearchTextFilesTool,
  ToolCallingAgent,
  CodeAgent,
  ScriptedModel,
  toolReply,
  textReply,
} from "../src/index.ts";
import type { ChatMessage, SearchTextFilesResult, TextFileResult } from "../src/index.ts";

// 只创建并读取示例自己的临时资料；无需网络或 API Key。
const rootDir = await mkdtemp(join(tmpdir(), "smolagent-docs-demo-"));
function observation(messages: readonly ChatMessage[]): unknown {
  const last = messages.at(-1);
  if (last?.role !== "tool") throw new Error("预期得到工具观察");
  return JSON.parse(last.content);
}
try {
  await writeFile(join(rootDir, "guide.md"), "# 项目说明\n项目代号：灯塔\n交付年份：2026\n");
  const tools = [
    await createSearchTextFilesTool({ rootDir }),
    await createReadTextFileTool({ rootDir }),
  ];
  const toolAgent = new ToolCallingAgent({
    tools,
    model: new ScriptedModel([
      toolReply("search_text_files", { query: "项目代号" }),
      (messages) => {
        const result = observation(messages) as SearchTextFilesResult;
        if (result.truncated || result.skippedFiles.length || !result.matches.length)
          throw new Error("示例搜索未完整命中");
        return toolReply("read_text_file", { path: result.matches[0]!.path });
      },
      (messages) => {
        const file = observation(messages) as TextFileResult;
        const lines = file.content.split(/\r\n|\n|\r/);
        const index = lines.findIndex((line) => line.includes("项目代号"));
        return toolReply("final_answer", {
          answer: { quote: lines[index]!, path: file.path, line: index + 1 },
        });
      },
    ]),
  });
  const codeAgent = new CodeAgent({
    tools,
    model: new ScriptedModel([
      textReply(
        '```javascript\nconst result = tools.search_text_files({query:"项目代号"});\nconst hit = result.matches[0];\nconst file = tools.read_text_file({path:hit.path});\nstate.answer = {quote:file.content.split(/\\r\\n|\\n|\\r/)[hit.line-1],path:hit.path,line:hit.line};\nconsole.log(JSON.stringify(state.answer));\n```',
      ),
      textReply("```javascript\nfinal_answer(state.answer);\n```"),
    ]),
  });
  for (const [name, agent] of [
    ["ToolCallingAgent", toolAgent],
    ["CodeAgent", codeAgent],
  ] as const) {
    const result = await agent.run("查找项目代号，返回原文、路径和行号");
    assert.equal(result.status, "success");
    assert.deepEqual(result.output, { quote: "项目代号：灯塔", path: "guide.md", line: 2 });
    console.log(name, JSON.stringify(result.output));
  }
} finally {
  await rm(rootDir, { recursive: true, force: true });
}
