import { Client } from "@modelcontextprotocol/client";
import type { RequestOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { abortable } from "../core/errors.ts";
import type { JsonObject } from "../core/json.ts";
import { McpProtocolError, mcpRequestSignal } from "./mcp.ts";
import type { McpRequestOptions, McpToolClient } from "./mcp.ts";

export interface StdioMcpClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  requestTimeoutMs?: number;
}
// SDK 也可能在握手失败时关闭传输；共享同一次清理，避免外层过早返回。
class OwnedTransport extends StdioClientTransport {
  private closing: Promise<void> | undefined;
  override close(): Promise<void> {
    return (this.closing ??= super.close());
  }
}

export class StdioMcpClient implements McpToolClient {
  private readonly client: Client;
  private readonly transport: OwnedTransport;
  private readonly timeoutMs: number;
  private closed = false;
  private closing: Promise<void> | undefined;

  private constructor(options: StdioMcpClientOptions) {
    this.timeoutMs = options.requestTimeoutMs ?? 10_000;
    this.transport = new OwnedTransport({
      command: options.command,
      ...(options.args === undefined ? {} : { args: [...options.args] }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: { ...options.env } }),
      maxBufferSize: 1024 * 1024,
    });
    this.client = new Client(
      { name: "smolagent-ts", version: "0.1.0" },
      {
        versionNegotiation: { mode: "legacy" },
        enforceStrictCapabilities: true,
      },
    );
    this.client.onclose = () => {
      this.closed = true;
    };
  }

  static async connect(
    server: StdioMcpClientOptions,
    options: McpRequestOptions = {},
  ): Promise<StdioMcpClient> {
    if (typeof server.command !== "string" || !server.command.trim())
      throw new TypeError("MCP command 必须非空");
    mcpRequestSignal({ timeoutMs: server.requestTimeoutMs ?? 10_000 }); // 在启动进程前校验。
    const signal = mcpRequestSignal(options);
    signal.throwIfAborted();
    const connection = new StdioMcpClient(server);
    try {
      await abortable(
        () =>
          connection.client.connect(connection.transport, {
            signal,
            timeout: options.timeoutMs ?? 10_000,
          }),
        signal,
      );
      signal.throwIfAborted();
      if (!connection.client.getServerCapabilities()?.tools)
        throw new McpProtocolError("MCP 服务端未声明 tools 能力");
      return connection;
    } catch (error) {
      await connection.close().catch(() => {});
      signal.throwIfAborted();
      throw new McpProtocolError("MCP stdio 连接失败", { cause: error });
    }
  }

  get pid(): number | null {
    return this.transport.pid;
  }

  private async request<T>(
    work: (options: RequestOptions) => Promise<T>,
    options: McpRequestOptions,
  ): Promise<T> {
    if (this.closed) throw new McpProtocolError("MCP 连接已关闭，请重新连接");
    const signal = mcpRequestSignal(options, this.timeoutMs);
    try {
      return await abortable(
        () => work({ signal, timeout: options.timeoutMs ?? this.timeoutMs }),
        signal,
      );
    } catch (cause) {
      signal.throwIfAborted();
      throw new McpProtocolError("MCP 请求或响应协议失败", { cause });
    }
  }

  listTools(params: { cursor?: string }, options: McpRequestOptions = {}): Promise<unknown> {
    return this.request(
      (request) => this.client.listTools(params, { ...request, cacheMode: "refresh" }),
      options,
    );
  }
  callTool(
    params: { name: string; arguments: JsonObject },
    options: McpRequestOptions = {},
  ): Promise<unknown> {
    return this.request((request) => this.client.callTool(params, request), options);
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      this.closing = this.client.close().finally(() => this.transport.close());
    }
    return this.closing;
  }
}
