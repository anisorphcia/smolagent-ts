import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";

export async function checkGitHubBinary(command: string): Promise<void> {
  // 裸命令交给 PATH 查找；显式路径则在启动前给出清楚的错误。
  if (!command.includes("/") && !command.includes("\\")) return;
  let info;
  try {
    info = await stat(command);
  } catch {
    throw new Error("GITHUB_MCP_SERVER_BIN 对应的文件不存在或无法访问，请检查绝对路径");
  }
  if (info.isDirectory())
    throw new Error(
      "GITHUB_MCP_SERVER_BIN 指向目录；请填写目录内 github-mcp-server 可执行文件的完整路径",
    );
  if (!info.isFile()) throw new Error("GITHUB_MCP_SERVER_BIN 必须指向普通可执行文件");
  try {
    await access(command, constants.X_OK);
  } catch {
    throw new Error("GitHub MCP 文件没有执行权限，请先对该文件执行 chmod +x");
  }
}

/** 只输出有限的原因链，不输出 stack、环境变量或任意错误对象。 */
export function githubErrorDetails(error: unknown, token: string): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  let current = error;
  const redact = (value: string) => {
    let text = token ? value.replaceAll(token, "[REDACTED]") : value;
    text = text.replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, "[REDACTED]");
    text = text.replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]");
    return text.replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 512);
  };
  for (let depth = 0; depth < 5 && current !== undefined && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof Error) {
      const code =
        "code" in current && (typeof current.code === "string" || typeof current.code === "number")
          ? ` [${String(current.code)}]`
          : "";
      parts.push(redact(current.message + code));
      current = current.cause;
    } else {
      parts.push(typeof current === "string" ? redact(current) : "未知错误");
      break;
    }
  }
  return parts.filter(Boolean).join(" → ") || "没有可用的错误信息";
}
