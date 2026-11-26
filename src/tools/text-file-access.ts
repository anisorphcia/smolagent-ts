import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, resolve } from "node:path";

export interface TextFileOptions {
  /** 宿主指定的只读资料目录；创建工具时解析并固定。 */
  rootDir: string;
  /** 每个文件的字节上限，默认 16 KiB，最多 1 MiB；超限拒绝。 */
  maxBytes?: number;
}
export type TextFileResult = { path: string; content: string; bytes: number };

export function positiveLimit(name: string, value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(`${name} 必须是 1～${maximum} 的安全整数`);
  }
  return value;
}

export function textExtension(path: string): boolean {
  return [".md", ".txt"].includes(extname(path).toLowerCase());
}

function checkPath(path: string): void {
  if (
    !path.trim() ||
    isAbsolute(path) ||
    /[\\:\0]/.test(path) ||
    path.split("/").some((part) => !part || part.startsWith("."))
  ) {
    throw new TypeError(
      "path 必须是使用 / 分隔的相对路径，不能包含隐藏路径、..、空片段、盘符或 NUL",
    );
  }
  if (!textExtension(path)) throw new TypeError("只允许读取 .md 或 .txt 文件");
}

/** 两个工具共用同一读取边界；资料目录需由宿主控制，不能被不可信进程并发替换。 */
export async function createTextFileAccess(options: TextFileOptions) {
  if (typeof options.rootDir !== "string" || !options.rootDir.trim())
    throw new TypeError("rootDir 必须是非空目录路径");
  const maxBytes = positiveLimit("maxBytes", options.maxBytes ?? 16 * 1024, 1024 * 1024);
  const root = await realpath(resolve(options.rootDir));
  if (!(await stat(root)).isDirectory()) throw new TypeError("rootDir 必须是目录");

  // 检查每一级，拒绝文件和目录符号链接（即使目标仍位于资料目录）。
  async function checkTarget(path: string, signal: AbortSignal): Promise<string> {
    let target = root;
    if ((await realpath(root)) !== root) throw new Error("资料目录在调用期间发生变化");
    for (const part of path.split("/")) {
      signal.throwIfAborted();
      target = join(target, part);
      if ((await lstat(target)).isSymbolicLink()) throw new Error("不允许符号链接");
    }
    if ((await realpath(target)) !== target) throw new Error("资料路径在调用期间发生变化");
    signal.throwIfAborted();
    return target;
  }

  return {
    root,
    maxBytes,
    checkTarget,
    async read(path: string, signal: AbortSignal): Promise<TextFileResult> {
      checkPath(path);
      const target = await checkTarget(path, signal);
      const file = await open(
        target,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        signal.throwIfAborted();
        const info = await file.stat();
        if (!info.isFile()) throw new TypeError("只允许读取普通文件");
        if (info.size > maxBytes) throw new RangeError(`文件超过 ${maxBytes} 字节上限`);
        const buffer = Buffer.alloc(maxBytes + 1);
        let bytes = 0;
        while (bytes < buffer.length) {
          signal.throwIfAborted();
          const chunk = await file.read(buffer, bytes, buffer.length - bytes, null);
          signal.throwIfAborted();
          if (!chunk.bytesRead) break;
          bytes += chunk.bytesRead;
        }
        if (bytes > maxBytes) throw new RangeError(`文件超过 ${maxBytes} 字节上限`);
        let content: string;
        try {
          content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            buffer.subarray(0, bytes),
          );
        } catch {
          throw new TypeError("文件必须是有效的 UTF-8 文本");
        }
        if (content.includes("\0")) throw new TypeError("文本不能包含 NUL 字符");
        return { path, content, bytes };
      } finally {
        await file.close();
      }
    },
  };
}
