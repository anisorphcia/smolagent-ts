import { AgentError, ToolError, abortable } from "../core/errors.ts";
import { assertJson, isRecord } from "../core/json.ts";
import type { JsonObject } from "../core/json.ts";
import { defineTool } from "./tool.ts";
import type { Tool } from "./tool.ts";
import { readMcpInputSchema } from "./mcp-schema.ts";

export class McpProtocolError extends AgentError {}
export class McpRemoteToolError extends ToolError {}
export interface McpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
/** 传输层已完成握手，返回解包后的 tools/list 与 tools/call result。 */
export interface McpToolClient {
  listTools(params: { cursor?: string }, options?: McpRequestOptions): Promise<unknown>;
  callTool(
    params: { name: string; arguments: JsonObject },
    options?: McpRequestOptions,
  ): Promise<unknown>;
}

export function mcpRequestSignal(options: McpRequestOptions, defaultTimeout = 10_000): AbortSignal {
  const ms = options.timeoutMs ?? defaultTimeout;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)
    throw new RangeError("MCP timeoutMs 必须是 1～2147483647 的整数");
  return AbortSignal.any([AbortSignal.timeout(ms), ...(options.signal ? [options.signal] : [])]);
}

function resultText(raw: unknown): string {
  if (!isRecord(raw) || !Array.isArray(raw.content))
    throw new McpProtocolError("MCP 结果缺少 content 数组");
  if (raw.isError !== undefined && typeof raw.isError !== "boolean")
    throw new McpProtocolError("MCP isError 必须是布尔值");
  if (raw.structuredContent !== undefined)
    throw new McpProtocolError("当前 MCP 适配器不支持 structuredContent");
  const texts = raw.content.map((block) => {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string")
      throw new McpProtocolError("当前 MCP 适配器仅支持 text 结果块");
    return block.text;
  });
  const text = texts.join("\n");
  if (text.length > 65_536) throw new McpProtocolError("MCP 文本结果超过 65536 个 JS 字符");
  if (raw.isError) throw new McpRemoteToolError(text || "远端 MCP 工具执行失败");
  return text;
}

/** 显式选择工具，不自动将服务端全部能力交给模型；发现最多 64 页、1000 个名称。 */
export async function loadMcpTools(
  client: McpToolClient,
  names: readonly string[],
  options: McpRequestOptions = {},
): Promise<Tool[]> {
  const selected = [...names];
  if (
    !selected.length ||
    selected.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name === "final_answer") ||
    new Set(selected).size !== selected.length
  ) {
    throw new TypeError("MCP 工具名必须非空、唯一、为合法标识符，且不能是 final_answer");
  }
  const signal = mcpRequestSignal(options);
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const tools = new Map<string, Tool>();
  let cursor: string | undefined;
  for (let page = 0; page < 64; page++) {
    const raw = await abortable(
      () => client.listTools(cursor === undefined ? {} : { cursor }, { signal }),
      signal,
    );
    if (!isRecord(raw) || !Array.isArray(raw.tools))
      throw new McpProtocolError("MCP tools/list 结果缺少 tools 数组");
    for (const entry of raw.tools) {
      if (
        !isRecord(entry) ||
        typeof entry.name !== "string" ||
        !entry.name.trim() ||
        seen.has(entry.name)
      )
        throw new McpProtocolError("MCP 工具名称无效或重复");
      seen.add(entry.name);
      if (seen.size > 1000) throw new McpProtocolError("MCP 工具发现超过 1000 个名称");
      const name = entry.name;
      if (!selected.includes(name)) continue;
      if (entry.description !== undefined && typeof entry.description !== "string")
        throw new McpProtocolError("MCP description 必须是字符串");
      if (entry.outputSchema !== undefined)
        throw new McpProtocolError("当前 MCP 适配器不支持 outputSchema");
      let parameters;
      try {
        parameters = readMcpInputSchema(entry.inputSchema);
      } catch (cause) {
        throw new McpProtocolError(`MCP 工具 ${name} 的 inputSchema 不受支持`, {
          cause,
        });
      }
      tools.set(
        name,
        defineTool({
          name,
          description: entry.description ?? name,
          parameters,
          parse(input): JsonObject {
            assertJson(input);
            if (!isRecord(input)) throw new TypeError("MCP 工具参数必须是 JSON 对象");
            return input as JsonObject;
          },
          async execute(input, { signal: callSignal }) {
            // 不绑定发现时的 signal；工具可能在多个独立 run 中复用。
            return resultText(
              await abortable(
                () => client.callTool({ name, arguments: input }, { signal: callSignal }),
                callSignal,
              ),
            );
          },
        }),
      );
    }
    if (raw.nextCursor === undefined)
      return selected.map((name) => {
        const tool = tools.get(name);
        if (!tool) throw new McpProtocolError(`MCP 服务端没有提供工具：${name}`);
        return tool;
      });
    if (typeof raw.nextCursor !== "string" || !raw.nextCursor || cursors.has(raw.nextCursor))
      throw new McpProtocolError("MCP 分页游标无效或重复");
    cursors.add(raw.nextCursor);
    cursor = raw.nextCursor;
  }
  throw new McpProtocolError("MCP 工具发现超过 64 页");
}
