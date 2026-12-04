import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const directory = resolve(process.env.VIBE_GIT_DATA_DIR || join(homedir(), ".vibe-git", "vnext"));
process.env.VIBE_GIT_DATA_DIR = directory;
process.env.HOST ??= "127.0.0.1";
await mkdir(directory, { recursive: true, mode: 0o700 });
if (!process.env.VIBE_GIT_VAULT_KEY) {
  const file = join(directory, "vault.key");
  try {
    await writeFile(file, randomBytes(32).toString("base64"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  process.env.VIBE_GIT_VAULT_KEY = (await readFile(file, "utf8")).trim();
}
console.log("Vibe-Git 对齐工作台 /alignment");
await import("../apps/host/dist/index.js");
