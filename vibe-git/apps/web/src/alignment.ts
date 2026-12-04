import { request } from "./api";
import type { VNextDomain, VNextMode, VNextStatus, VNextTier } from "@vibe-git/protocol";

export const domains: Record<VNextDomain, string> = {
  pm: "产品",
  design: "设计",
  frontend: "前端",
  backend: "后端",
  mobile: "客户端",
  infra: "基础设施",
  qa: "测试",
  lead: "技术负责人"
};
export const tiers: Record<VNextTier, string> = {
  HARD: "红线",
  FLEXIBLE: "可协商偏好",
  DELEGATED: "授权代理决定",
  OPEN_Q: "待其他领域回答"
};
export const modes: Record<VNextMode, string> = {
  strict: "逐项询问本人",
  tiered: "按边界分级授权",
  autonomous_ratify: "代理协商后由本人统一签收"
};
export const states: Record<VNextStatus, string> = {
  GRILLING: "收集边界",
  NEGOTIATING: "协商中",
  AWAITING_DECISIONS: "待决策",
  AWAITING_SIGNOFF: "待签收",
  OVERLAP_BLOCKED: "等待依赖或重叠裁决",
  FROZEN_EXECUTING: "已冻结 · 执行中",
  COMPLETED: "已完成",
  ABORTED: "已中止"
};
export function nextApi<T>(path: string, body?: unknown, method?: string) {
  return request<T>("/api/vnext" + path, body, method, {
    timeoutMs: path.endsWith("/negotiate")
      ? 600_000
      : path.includes("/compute/") ||
          path.endsWith("/sync") ||
          path.endsWith("/decide") ||
          path.endsWith("/contracts/draft")
        ? 150_000
        : 30_000
  });
}
export function errorText(e: unknown) {
  if (!(e instanceof Error)) return String(e);
  const details = (e as Error & { details?: unknown }).details;
  return typeof details === "string" ? e.message + "\n" + details : e.message;
}
export function inviteSecret(input: string): string {
  const value = input.trim();
  if (!value.includes("/")) return value;
  try {
    const match = new URL(value, window.location.origin).pathname.match(/^\/join\/([^/]+)\/?$/);
    return match ? decodeURIComponent(match[1]!) : "";
  } catch {
    return "";
  }
}
