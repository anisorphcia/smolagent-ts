import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createReadTextFileTool,
  createSearchTextFilesTool,
  ToolRegistry,
  ToolCallingAgent,
  CodeAgent,
  ScriptedModel,
  toolReply,
  textReply,
} from "../src/index.ts";
import type { ChatMessage, SearchTextFilesResult, TextFileResult } from "../src/index.ts";

const context = () => ({ signal: new AbortController().signal });
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "smolagent-text-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rootDir = join(directory, "docs");
  await mkdir(rootDir);
  return { directory, rootDir };
}
function observation(messages: readonly ChatMessage[]): unknown {
  const last = messages.at(-1);
  assert.equal(last?.role, "tool");
  return JSON.parse(last!.content);
}
const code = (source: string) => textReply(`\`\`\`javascript\n${source}\n\`\`\``);

test("读取完整 UTF-8 文本和字节数，支持嵌套路径、空文件和恰好上限", async (t) => {
  const { rootDir } = await fixture(t);
  await mkdir(join(rootDir, "notes"));
  const content = "中文\r\n42";
  await writeFile(join(rootDir, "notes", "guide.MD"), content);
  await writeFile(join(rootDir, "empty.txt"), "");
  const read = await createReadTextFileTool({ rootDir, maxBytes: Buffer.byteLength(content) });
  assert.deepEqual(await read.call({ path: "notes/guide.MD" }, context()), {
    path: "notes/guide.MD",
    content,
    bytes: Buffer.byteLength(content),
  });
  assert.deepEqual(await read.call({ path: "empty.txt" }, context()), {
    path: "empty.txt",
    content: "",
    bytes: 0,
  });
});

test("拒绝目录穿越、隐藏路径、非文本扩展、错误参数和非普通文件", async (t) => {
  const { rootDir } = await fixture(t);
  await mkdir(join(rootDir, "directory.md"));
  const read = await createReadTextFileTool({ rootDir });
  for (const path of [
    "../secret.md",
    "/etc/passwd",
    "notes/../a.md",
    ".env",
    ".hidden/a.md",
    "a//b.md",
    "./a.md",
    "C:/a.md",
    "notes\\a.md",
    "a\0.md",
    "a.json",
    "",
  ]) {
    await assert.rejects(read.call({ path }, context()), /相对路径|只允许读取/);
  }
  await assert.rejects(read.call({ path: "directory.md" }, context()), /普通文件/);
  await assert.rejects(read.call({ path: 42 }, context()), /string/);
  await assert.rejects(read.call({ path: "a.md", rootDir: "/" }, context()), /未知参数/);
  await assert.rejects(read.call({}, context()), /必填/);
  await assert.rejects(
    read.call({ path: "missing.md" }, context()),
    (error: Error) => !error.message.includes(rootDir),
  );
});

test("拒绝文件、子目录及目录内目标的符号链接", async (t) => {
  if (process.platform === "win32") return t.skip("符号链接需要额外权限");
  const { directory, rootDir } = await fixture(t);
  await writeFile(join(directory, "outside.md"), "secret");
  await writeFile(join(rootDir, "inside.md"), "public");
  await symlink(join(directory, "outside.md"), join(rootDir, "outside-link.md"));
  await symlink(join(rootDir, "inside.md"), join(rootDir, "inside-link.md"));
  await symlink(directory, join(rootDir, "linked"));
  const read = await createReadTextFileTool({ rootDir });
  for (const path of ["outside-link.md", "inside-link.md", "linked/outside.md"]) {
    await assert.rejects(read.call({ path }, context()), /符号链接/);
  }
  const search = await createSearchTextFilesTool({ rootDir });
  const result = (await search.call({ query: "secret" }, context())) as SearchTextFilesResult;
  assert.deepEqual(result.matches, []);
  assert.equal(result.scannedFiles, 1);
  assert.equal(result.truncated, false);
});

test("超限、非法 UTF-8 与 NUL 报错，不返回截断内容", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "large.md"), "中文");
  await writeFile(join(rootDir, "bad.md"), Buffer.from([0xff]));
  await writeFile(join(rootDir, "nul.md"), "a\0b");
  const read = await createReadTextFileTool({ rootDir, maxBytes: 5 });
  await assert.rejects(read.call({ path: "large.md" }, context()), /字节上限/);
  await assert.rejects(read.call({ path: "bad.md" }, context()), /UTF-8/);
  await assert.rejects(read.call({ path: "nul.md" }, context()), /NUL/);
});

test("搜索是字面匹配，按路径及行号返回，排除隐藏和其他格式", async (t) => {
  const { rootDir } = await fixture(t);
  await mkdir(join(rootDir, "nested"));
  await mkdir(join(rootDir, ".hidden"));
  await writeFile(join(rootDir, "z.md"), "first\r\na.b a.b\rlast\nA.B");
  await writeFile(join(rootDir, "nested", "a.txt"), "a.b\naxb");
  await writeFile(join(rootDir, ".hidden", "a.md"), "a.b");
  await writeFile(join(rootDir, ".secret.md"), "a.b");
  await writeFile(join(rootDir, "other.json"), "a.b");
  const search = await createSearchTextFilesTool({ rootDir });
  const result = await search.call({ query: " a.b " }, context());
  assert.deepEqual(result, {
    query: "a.b",
    matches: [
      { path: "nested/a.txt", line: 1, text: "a.b" },
      { path: "z.md", line: 2, text: "a.b a.b" },
    ],
    scannedFiles: 2,
    skippedFiles: [],
    truncated: false,
  });
  assert.deepEqual(
    ((await search.call({ query: "missing" }, context())) as SearchTextFilesResult).matches,
    [],
  );
});

test("命中片段围绕关键词，限制 Unicode 码点且不切开 emoji", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "long.md"), `${"😀".repeat(300)}needle${"中".repeat(300)}`);
  const result = (await (
    await createSearchTextFilesTool({ rootDir })
  ).call({ query: "needle" }, context())) as SearchTextFilesResult;
  const snippet = result.matches[0]!.text;
  assert.ok(snippet.includes("needle"));
  assert.ok(snippet.startsWith("…") && snippet.endsWith("…"));
  assert.ok(Array.from(snippet).length <= 200);
  assert.ok(!snippet.includes("\ufffd"));
});

test("搜索明确报告读取跳过及原因，并继续搜索有效文件", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "a-large.md"), "x".repeat(21));
  await writeFile(join(rootDir, "b-bad.md"), Buffer.from([0xff]));
  await writeFile(join(rootDir, "c-good.md"), "needle");
  const result = (await (
    await createSearchTextFilesTool({ rootDir, maxBytes: 20 })
  ).call({ query: "needle" }, context())) as SearchTextFilesResult;
  assert.equal(result.scannedFiles, 3);
  assert.equal(result.skippedFiles.length, 2);
  assert.match(result.skippedFiles[0]!.reason, /字节上限/);
  assert.match(result.skippedFiles[1]!.reason, /UTF-8/);
  assert.deepEqual(result.matches, [{ path: "c-good.md", line: 1, text: "needle" }]);
  assert.equal(result.truncated, false); // skippedFiles 单独表示读取范围不完整。
});

test("命中、文件和目录项数量均有界，恰好搜完时不误报命中截断", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "a.md"), "hit\nhit");
  const exact = (await (
    await createSearchTextFilesTool({ rootDir, maxMatches: 2 })
  ).call({ query: "hit" }, context())) as SearchTextFilesResult;
  assert.equal(exact.truncated, false);
  const hits = (await (
    await createSearchTextFilesTool({ rootDir, maxMatches: 1 })
  ).call({ query: "hit" }, context())) as SearchTextFilesResult;
  assert.equal(hits.matches.length, 1);
  assert.equal(hits.truncated, true);
  await writeFile(join(rootDir, "b.txt"), "hit");
  const files = (await (
    await createSearchTextFilesTool({ rootDir, maxFiles: 1 })
  ).call({ query: "hit" }, context())) as SearchTextFilesResult;
  assert.equal(files.scannedFiles, 1);
  assert.equal(files.truncated, true);
  const entries = (await (
    await createSearchTextFilesTool({ rootDir, maxEntries: 1 })
  ).call({ query: "hit" }, context())) as SearchTextFilesResult;
  assert.ok(entries.scannedFiles <= 1);
  assert.equal(entries.truncated, true);
});

test("工厂校验宿主选项，搜索校验关键词与额外参数", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "file.md"), "text");
  for (const maxBytes of [0, -1, 1.5, NaN, Infinity, 1024 * 1024 + 1]) {
    await assert.rejects(createReadTextFileTool({ rootDir, maxBytes }), /maxBytes/);
  }
  await assert.rejects(createReadTextFileTool({ rootDir: "" }), /rootDir/);
  await assert.rejects(createReadTextFileTool({ rootDir: join(rootDir, "file.md") }), /目录/);
  for (const options of [{ maxEntries: 0 }, { maxFiles: 1001 }, { maxMatches: 101 }]) {
    await assert.rejects(createSearchTextFilesTool({ rootDir, ...options }), /必须是/);
  }
  const search = await createSearchTextFilesTool({ rootDir });
  for (const query of ["", "   ", "a\nb", "a\rb", "a\0b", "x".repeat(101)]) {
    await assert.rejects(search.call({ query }, context()), /query/);
  }
  await assert.rejects(search.call({ query: "ok", path: "a.md" }, context()), /未知参数/);
});

test("读取和搜索遵守预取消及进行中取消，随后可以重新调用", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "a.md"), "hit");
  const tools = [
    await createReadTextFileTool({ rootDir }),
    await createSearchTextFilesTool({ rootDir }),
  ];
  for (const [index, tool] of tools.entries()) {
    const input = index === 0 ? { path: "a.md" } : { query: "hit" };
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);
    await assert.rejects(
      tool.call(input, { signal: controller.signal }),
      (error) => error === reason,
    );
    const active = new AbortController();
    const running = tool.call(input, { signal: active.signal });
    active.abort(reason);
    await assert.rejects(running, (error) => error === reason);
    await tool.call(input, context());
  }
});

test("工具调用 Agent 从文件错误恢复，基于实际搜索和读取观察提交来源", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "guide.md"), "项目代号：灯塔\n交付年份：2026");
  const tools = [
    await createReadTextFileTool({ rootDir }),
    await createSearchTextFilesTool({ rootDir }),
  ];
  const agent = new ToolCallingAgent({
    tools,
    model: new ScriptedModel([
      toolReply("read_text_file", { path: "missing.md" }),
      (messages) => {
        assert.match(messages.at(-1)!.content, /文件无法读取/);
        return toolReply("search_text_files", { query: "项目代号" });
      },
      (messages) => {
        const search = observation(messages) as SearchTextFilesResult;
        assert.equal(search.matches[0]!.line, 1);
        return toolReply("read_text_file", { path: search.matches[0]!.path });
      },
      (messages) => {
        const file = observation(messages) as TextFileResult;
        return toolReply("final_answer", {
          answer: { content: file.content, path: file.path, line: 1 },
        });
      },
    ]),
  });
  const result = await agent.run("查找项目代号及来源");
  assert.equal(result.status, "success");
  assert.equal(result.summary.errorCount, 1);
  assert.deepEqual(result.output, {
    content: "项目代号：灯塔\n交付年份：2026",
    path: "guide.md",
    line: 1,
  });
  const registry = new ToolRegistry(tools);
  assert.deepEqual(
    registry.definitions().map((tool) => tool.name),
    ["read_text_file", "search_text_files"],
  );
});

test("代码 Agent 从路径错误恢复，通过真实工具桥搜索读取并跨步保存结果", async (t) => {
  const { rootDir } = await fixture(t);
  await writeFile(join(rootDir, "guide.md"), "项目代号：灯塔");
  const agent = new CodeAgent({
    tools: [
      await createReadTextFileTool({ rootDir }),
      await createSearchTextFilesTool({ rootDir }),
    ],
    model: new ScriptedModel([
      code('tools.read_text_file({path:"../outside.md"});'),
      code(
        'const hit = tools.search_text_files({query:"项目代号"}).matches[0]; const file = tools.read_text_file({path:hit.path}); state.answer = {content:file.content,path:hit.path,line:hit.line};',
      ),
      code("final_answer(state.answer);"),
    ]),
  });
  const result = await agent.run("查找项目代号及来源");
  assert.equal(result.status, "success");
  assert.equal(result.summary.errorCount, 1);
  assert.deepEqual(result.output, { content: "项目代号：灯塔", path: "guide.md", line: 1 });
});
