import { isRecord } from "../../src/core/json.ts";
import { McpProtocolError } from "../../src/tools/mcp.ts";
import type { McpRequestOptions, McpToolClient } from "../../src/tools/mcp.ts";

export interface GitHubRepositoryConfig {
  owner: string;
  repo: string;
}

/** 客户端层示例：保留服务端原始 Schema 和结果，不声称已适配为本地 Tool。 */
export async function inspectGitHubRepository(
  client: McpToolClient,
  target: GitHubRepositoryConfig,
  write: (text: string) => void,
  options: McpRequestOptions = {},
): Promise<void> {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(target.owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(target.repo)) {
    throw new TypeError("owner/repo 必须是 GitHub 仓库所有者与仓库名，不能是 URL 或搜索表达式");
  }
  const wanted = "search_repositories";
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let selected: Record<string, unknown> | undefined;
  let complete = false;
  write("[1] tools/list：列出当前服务公开的工具（支持分页）");
  for (let page = 0; page < 64; page++) {
    const raw = await client.listTools(cursor === undefined ? {} : { cursor }, options);
    if (!isRecord(raw) || !Array.isArray(raw.tools))
      throw new McpProtocolError("GitHub MCP 工具列表无效");
    for (const tool of raw.tools) {
      if (!isRecord(tool) || typeof tool.name !== "string" || !tool.name || seen.has(tool.name))
        throw new McpProtocolError("GitHub MCP 工具名无效或重复");
      seen.add(tool.name);
      if (seen.size > 1000) throw new McpProtocolError("GitHub MCP 工具列表超过 1000 个名称");
      write(`  ${tool.name}`);
      if (tool.name === wanted) selected = tool;
    }
    if (raw.nextCursor === undefined) {
      complete = true;
      break;
    }
    if (typeof raw.nextCursor !== "string" || !raw.nextCursor || cursors.has(raw.nextCursor))
      throw new McpProtocolError("GitHub MCP 分页游标无效或重复");
    cursors.add(raw.nextCursor);
    cursor = raw.nextCursor;
  }
  if (!complete) throw new McpProtocolError("GitHub MCP 工具发现超过 64 页");
  if (!selected)
    throw new McpProtocolError("未发现 search_repositories，请检查服务版本、工具组和 Token 配置");
  if (!isRecord(selected.inputSchema))
    throw new McpProtocolError("GitHub MCP 工具缺少 inputSchema 对象");
  write(`[2] 选择 ${wanted}，共发现 ${seen.size} 个工具；以下为它的原始 inputSchema：`);
  write(JSON.stringify(selected.inputSchema, null, 2));
  const input = { query: `repo:${target.owner}/${target.repo}`, perPage: 1, minimal_output: true };
  write(`[3] tools/call：${wanted}(${JSON.stringify(input)})`);
  const result = await client.callTool({ name: wanted, arguments: input }, options);
  if (!isRecord(result) || !Array.isArray(result.content))
    throw new McpProtocolError("GitHub MCP 工具响应无效");
  if (result.isError !== undefined && typeof result.isError !== "boolean")
    throw new McpProtocolError("GitHub MCP isError 无效");
  write("[4] GitHub MCP 的原始结果（查询未命中也会如实显示）：");
  write(JSON.stringify(result, null, 2));
  if (result.isError) throw new Error("GitHub MCP 工具执行失败，具体错误见上面的结果");
}
