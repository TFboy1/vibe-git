import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Repository } from "./repository.js";

function masterKey(dir: string): Buffer {
  const configured = process.env.VIBE_GIT_MASTER_KEY;
  if (configured !== undefined) {
    const key = Buffer.from(configured, /^[0-9a-fA-F]{64}$/.test(configured) ? "hex" : "base64");
    if (key.length !== 32) throw new Error("VIBE_GIT_MASTER_KEY 需要 32 字节的十六进制或 Base64 密钥");
    return key;
  }
  const file = join(dir, "v30-master.key");
  try {
    return readKey(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx", encoding: "utf8" });
  try {
    linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  } finally {
    unlinkSync(tmp);
  }
  return readKey(file);
}
function readKey(file: string) {
  const text = readFileSync(file, "utf8");
  if (!/^[a-f0-9]{64}$/.test(text)) throw new Error("本机 v30 主密钥损坏");
  return Buffer.from(text, "hex");
}
function seal(key: Buffer, plain: Buffer, aad: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}
function open(key: Buffer, packed: string, aad: string) {
  const data = Buffer.from(packed, "base64"),
    cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
}
export class Vault {
  private readonly kek: Buffer;
  constructor(
    private readonly repo: Repository,
    dir: string
  ) {
    this.kek = masterKey(dir);
  }
  bind(memberId: string, credential: string) {
    const dek = randomBytes(32);
    this.repo.db
      .prepare(
        "INSERT INTO v30_vault VALUES(?,?,?) ON CONFLICT(memberId) DO UPDATE SET wrapped=excluded.wrapped,ciphertext=excluded.ciphertext"
      )
      .run(memberId, seal(this.kek, dek, "dek:" + memberId), seal(dek, Buffer.from(credential), "key:" + memberId));
    dek.fill(0);
  }
  remove(id: string) {
    this.repo.db.prepare("DELETE FROM v30_vault WHERE memberId=?").run(id);
  }
  read(memberId: string) {
    const row = this.repo.db.prepare("SELECT * FROM v30_vault WHERE memberId=?").get(memberId);
    if (!row) throw new Error("成员尚未绑定个人 API Key");
    const dek = open(this.kek, String(row.wrapped), "dek:" + memberId);
    try {
      return open(dek, String(row.ciphertext), "key:" + memberId).toString("utf8");
    } finally {
      dek.fill(0);
    }
  }
}
