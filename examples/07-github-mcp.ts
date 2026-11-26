import { StdioMcpClient } from "../src/index.ts";
import { inspectGitHubRepository } from "./07/github-repository.ts";
import { checkGitHubBinary, githubErrorDetails } from "./07/github-diagnostics.ts";

// 真实 GitHub MCP 调用：需要官方服务端二进制和 GitHub Token，不需要 LLM API Key。
const token = process.env.GITHUB_PERSONAL_ACCESS_TOKEN?.trim();
if (!token)
  throw new Error(
    "请先在 .env 中配置 GITHUB_PERSONAL_ACCESS_TOKEN；不要把 Token 写入代码或命令参数",
  );
const args = process.argv.slice(2);
if (args.length > 2) throw new Error("用法：npm run demo:mcp:github -- [owner] [repo]");
const target = { owner: args[0] ?? "huggingface", repo: args[1] ?? "smolagents" };
const controller = new AbortController();
const interrupt = () => controller.abort(new Error("已取消 GitHub MCP 示例"));
const runSignal = AbortSignal.any([AbortSignal.timeout(90_000), controller.signal]);
process.once("SIGINT", interrupt);
let client: StdioMcpClient | undefined;
try {
  const command = process.env.GITHUB_MCP_SERVER_BIN?.trim() || "github-mcp-server";
  await checkGitHubBinary(command);
  console.log(`连接本地 GitHub MCP 服务，查询仓库：${target.owner}/${target.repo}`);
  client = await StdioMcpClient.connect(
    {
      command,
      args: ["stdio", "--read-only", "--toolsets=repos"],
      // 通过环境变量传递凭据，不放进可见的命令参数；不转发整个宿主环境。
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: token },
      requestTimeoutMs: 30_000,
    },
    { signal: runSignal, timeoutMs: 30_000 },
  );
  await inspectGitHubRepository(
    client,
    target,
    (text) => console.log(text.replaceAll(token, "[REDACTED]")),
    { signal: runSignal },
  );
} catch (error) {
  console.error(
    runSignal.aborted
      ? "GitHub MCP 示例已取消或超时。"
      : "GitHub MCP 调用未完成。请检查官方二进制路径、Token、网络和服务版本；本示例要求支持 stdio 初始化。",
  );
  console.error("原因：", githubErrorDetails(error, token));
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  try {
    await client?.close();
  } finally {
    process.removeListener("SIGINT", interrupt);
  }
}
