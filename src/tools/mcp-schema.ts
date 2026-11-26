import { isRecord } from "../core/json.ts";
import type { Schema } from "./schema.ts";

/** 不静默丢弃远端约束；仅转换本地校验器能表达的 JSON Schema 子集。 */
export function readMcpInputSchema(raw: unknown): Schema {
  let nodes = 0;
  function read(value: unknown, depth: number): Schema {
    if (++nodes > 1000 || depth > 32) throw new TypeError("MCP Schema 超过大小或嵌套上限");
    if (!isRecord(value)) throw new TypeError("MCP Schema 必须是对象");
    if (value.description !== undefined && typeof value.description !== "string")
      throw new TypeError("Schema description 必须是字符串");
    const description = value.description === undefined ? {} : { description: value.description };
    const keys = ["type", "description"];
    if (value.type === "object") keys.push("properties", "required", "additionalProperties");
    if (value.type === "array") keys.push("items");
    if (value.type === "string") keys.push("enum");
    for (const key of Object.keys(value))
      if (!keys.includes(key)) throw new TypeError(`不支持的 MCP Schema 字段：${key}`);
    switch (value.type) {
      case undefined:
        return description;
      case "object": {
        const properties = value.properties === undefined ? {} : value.properties;
        if (!isRecord(properties)) throw new TypeError("Schema properties 必须是对象");
        const required = value.required === undefined ? [] : value.required;
        if (
          !Array.isArray(required) ||
          required.some((key) => typeof key !== "string" || !Object.hasOwn(properties, key)) ||
          new Set(required).size !== required.length
        ) {
          throw new TypeError("Schema required 必须是唯一且已声明的属性名数组");
        }
        if (
          value.additionalProperties !== undefined &&
          typeof value.additionalProperties !== "boolean"
        )
          throw new TypeError("仅支持布尔 additionalProperties");
        return {
          type: "object",
          ...description,
          properties: Object.fromEntries(
            Object.entries(properties).map(([key, child]) => [key, read(child, depth + 1)]),
          ),
          required: [...required] as string[],
          // JSON Schema 未指定时允许额外参数；本地 Schema 的默认值相反，必须显式转换。
          additionalProperties: value.additionalProperties ?? true,
        };
      }
      case "array":
        return {
          type: "array",
          ...description,
          items: read(value.items === undefined ? {} : value.items, depth + 1),
        };
      case "string": {
        if (
          value.enum !== undefined &&
          (!Array.isArray(value.enum) ||
            !value.enum.length ||
            value.enum.some((item) => typeof item !== "string"))
        )
          throw new TypeError("仅支持非空字符串 enum");
        return value.enum === undefined
          ? { type: "string", ...description }
          : { type: "string", ...description, enum: [...value.enum] as string[] };
      }
      case "number":
      case "integer":
      case "boolean":
      case "null":
        return { type: value.type, ...description };
      default:
        throw new TypeError("不支持的 MCP Schema type");
    }
  }
  const schema = read(raw, 0);
  if (schema.type !== "object") throw new TypeError("MCP 工具 inputSchema 根节点必须是 object");
  return schema;
}
