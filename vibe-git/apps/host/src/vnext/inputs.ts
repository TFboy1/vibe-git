import { vNextDomains, type VNextDomain } from "@vibe-git/protocol";
import { badRequest } from "../domain/errors.js";
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("请求对象格式无效");
  return value as Record<string, unknown>;
}
export function string(value: unknown, name: string, size = 4000): string {
  if (typeof value !== "string" || !value.trim() || value.length > size) throw badRequest(name + " 为空或过长");
  return value.trim();
}
export function id(value: unknown): string {
  const result = string(value, "ID", 200);
  if (!/^[a-zA-Z0-9_.-]+$/.test(result)) throw badRequest("ID 须使用字母、数字、下划线、连字符或点");
  return result;
}
export function array(value: unknown, max = 64): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw badRequest("列表格式或数量无效");
  return value;
}
export function strings(value: unknown, name: string): string[] {
  return [...new Set(array(value).map((item) => string(item, name)))];
}
export function integer(value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw badRequest("数值超出范围");
  return value;
}
export function domain(value: unknown): VNextDomain {
  if (!vNextDomains.includes(value as VNextDomain)) throw badRequest("不支持的角色领域");
  return value as VNextDomain;
}
