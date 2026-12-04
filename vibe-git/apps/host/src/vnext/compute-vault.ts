import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { badRequest, unavailable } from "../domain/errors.js";

export type Provider = "openai" | "anthropic" | "gemini" | "compatible";
export interface Binding {
  provider: Provider;
  model: string;
  endpoint: string;
}
const nativeEndpoints = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta"
};
export function cloudEnabled() {
  return process.env.VIBE_GIT_ALLOW_CLOUD_BYOK === "true";
}

function encrypt(secret: Buffer, key: Buffer, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function decrypt(encoded: string, key: Buffer, aad: string): Buffer {
  const input = Buffer.from(encoded, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, input.subarray(0, 12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(input.subarray(12, 28));
  return Buffer.concat([cipher.update(input.subarray(28)), cipher.final()]);
}

export function field(input: unknown, label: string, limit: number): string {
  if (typeof input !== "string" || !input.trim() || input.length > limit) throw badRequest(label + "无效");
  return input.trim();
}

function approvedBase(raw: unknown): string {
  let url: URL;
  try {
    url = new URL(field(raw, "模型端点", 500));
  } catch {
    throw badRequest("模型端点无效");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
  )
    throw badRequest("兼容端点须使用 HTTPS 或 Host 环回地址");
  return url.href.replace(/\/+$/, "");
}

export class MemberVault {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS vnext_member_credentials (
      member_id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL,
      encrypted_dek TEXT NOT NULL, encrypted_key TEXT NOT NULL)`);
  }

  private masterKey(): Buffer {
    const raw = process.env.VIBE_GIT_VAULT_KEY?.trim() ?? "";
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32 || key.toString("base64") !== raw)
      throw unavailable("Host 需设置 VIBE_GIT_VAULT_KEY 为 32 字节随机密钥的 Base64 编码");
    return key;
  }

  private endpoint(provider: Provider, endpoint?: unknown): string {
    const base = provider === "compatible" ? approvedBase(endpoint) : nativeEndpoints[provider];
    if (new URL(base).hostname !== "127.0.0.1" && !cloudEnabled()) throw unavailable("Host 尚未启用云端 BYOK");
    if (provider === "compatible") {
      const approved = (process.env.VIBE_GIT_BYOK_ENDPOINTS ?? "http://127.0.0.1:8000/v1")
        .split(",")
        .filter((s) => s.trim())
        .map(approvedBase);
      if (!approved.includes(base)) throw badRequest("该兼容端点未列入 Host 的 VIBE_GIT_BYOK_ENDPOINTS");
    }
    return base;
  }

  status(memberId: string): ({ configured: true } & Binding) | { configured: false } {
    const row = this.db
      .prepare("SELECT provider,model,endpoint FROM vnext_member_credentials WHERE member_id=?")
      .get(memberId);
    return row ? { configured: true, ...(row as unknown as Binding) } : { configured: false };
  }

  bind(memberId: string, raw: unknown) {
    const input = raw as (Partial<Binding> & { apiKey?: unknown; consentCloud?: unknown }) | null;
    if (!input?.provider || !["compatible", "openai", "anthropic", "gemini"].includes(input.provider))
      throw badRequest("不支持的模型服务商");
    const spec: Binding = {
      provider: input.provider,
      model: field(input.model, "模型", 150),
      endpoint: this.endpoint(input.provider, input.endpoint)
    };
    if (new URL(spec.endpoint).hostname !== "127.0.0.1" && input.consentCloud !== true)
      throw badRequest("使用云端算力需同意将本次协作条款和检索摘录发送到选定模型服务");
    const apiKey = field(input.apiKey, "API Key", 8192);
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw badRequest("API Key 含无效字符");
    const master = this.masterKey(),
      dek = randomBytes(32);
    // Bind both encrypted values to the member and provider configuration.
    const aad = JSON.stringify([memberId, spec.provider, spec.model, spec.endpoint]);
    try {
      this.db
        .prepare(
          `INSERT INTO vnext_member_credentials VALUES(?,?,?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET
        provider=excluded.provider, model=excluded.model,endpoint=excluded.endpoint,
        encrypted_dek=excluded.encrypted_dek,encrypted_key=excluded.encrypted_key`
        )
        .run(
          memberId,
          spec.provider,
          spec.model,
          spec.endpoint,
          encrypt(dek, master, aad),
          encrypt(Buffer.from(apiKey), dek, aad)
        );
    } finally {
      master.fill(0);
      dek.fill(0);
    }
    return this.status(memberId);
  }

  remove(memberId: string) {
    this.db.prepare("DELETE FROM vnext_member_credentials WHERE member_id=?").run(memberId);
    return { configured: false as const };
  }

  open(memberId: string): Binding & { key: string } {
    const row = this.db.prepare("SELECT * FROM vnext_member_credentials WHERE member_id=?").get(memberId);
    if (!row) throw unavailable("本人尚未绑定计算服务");
    const { provider, model, endpoint } = row as unknown as Binding;
    if (this.endpoint(provider, endpoint) !== endpoint) throw unavailable("模型端点配置已变更");
    const aad = JSON.stringify([memberId, provider, model, endpoint]);
    const master = this.masterKey();
    let dek: Buffer | undefined;
    try {
      dek = decrypt(String(row.encrypted_dek), master, aad);
      return { provider, model, endpoint, key: decrypt(String(row.encrypted_key), dek, aad).toString() };
    } catch {
      throw unavailable("无法解密当前成员的凭据，请检查 Host 主密钥");
    } finally {
      master.fill(0);
      dek?.fill(0);
    }
  }
}
