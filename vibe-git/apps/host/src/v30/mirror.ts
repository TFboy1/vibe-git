import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type as T } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import { git, mirrorPath, safeId, validBranch, validRemote } from "./git.js";
import { archiveMissingDocuments, fitIndex, indexRepository, type EmbeddingAdapter } from "./index-engine.js";
import { now, type Repository } from "./repository.js";
import type { Vault } from "./vault.js";

export const mirrorSettings = {
  branch: T.Optional(V.str),
  moduleIds: T.Optional(V.ids),
  syncIntervalSec: T.Optional(T.Integer({ minimum: 0, maximum: Math.floor(2147483647 / 1000) })),
  credential: T.Optional(V.object({ kind: V.choice("none", "deploy_key", "access_token"), value: T.Optional(V.str) })),
  webhookSecret: T.Optional(T.String({ maxLength: 512 }))
};
export const createMirror = V.object({ repoId: V.str, remote: V.str, ...mirrorSettings });
export const updateMirror = V.object(mirrorSettings);
const vaultId = (s: string, id: string, kind: string) => ["mirror", s, id, kind].join(":");

export class Mirrors {
  private pending = new Map<string, Promise<V.RepositoryMirror>>();
  private timers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  constructor(
    readonly repo: Repository,
    private vault: Vault,
    private embedding?: EmbeddingAdapter
  ) {
    for (const space of repo.list("spaces", ""))
      for (const mirror of repo.list("repo_mirrors", space.id)) this.schedule(mirror);
  }
  async close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    await Promise.allSettled(this.pending.values());
  }
  private schedule(m: V.RepositoryMirror) {
    const key = m.spaceId + ":" + m.repoId;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (this.closed || !m.syncIntervalSec) return;
    const timer = setTimeout(
      () => {
        void this.sync(m.spaceId, m.repoId).catch(() => {});
      },
      m.syncIntervalSec * 1000
    ).unref();
    this.timers.set(key, timer);
  }
  configure(space: string, repoId: string, settings: typeof updateMirror.static, remote?: string) {
    safeId(repoId);
    this.assertIdle(space, repoId);
    const existing = this.repo.find("repo_mirrors", space, repoId);
    if (
      remote !== undefined &&
      this.repo.list("repo_mirrors", space).some((m) => m.repoId.toLowerCase() === repoId.toLowerCase())
    )
      throw invalidState("仓库标识已存在");
    const m: V.RepositoryMirror = existing ?? {
      repoId,
      spaceId: space,
      remote: validRemote(remote!, this.repo.dataDir),
      branch: "HEAD",
      moduleIds: [],
      commitSha: null,
      syncedAt: null,
      credentialKind: "none",
      syncIntervalSec: 0,
      webhookEnabled: false
    };
    if (settings.branch !== undefined) m.branch = validBranch(settings.branch);
    if (settings.moduleIds) m.moduleIds = settings.moduleIds;
    if (settings.syncIntervalSec !== undefined) m.syncIntervalSec = settings.syncIntervalSec;
    this.repo.atomic(() => {
      if (settings.credential) {
        const { kind, value } = settings.credential;
        m.credentialKind = kind;
        const id = vaultId(space, repoId, "read");
        if (kind === "none") this.vault.remove(id);
        else {
          if (!value || (kind === "deploy_key" ? !m.remote.startsWith("ssh://") : !m.remote.startsWith("https://")))
            throw badRequest("Deploy Key 需要 SSH 地址，Token 需要 HTTPS 地址");
          this.vault.bind(id, value);
        }
      }
      if (settings.webhookSecret !== undefined) {
        const id = vaultId(space, repoId, "hook");
        m.webhookEnabled = !!settings.webhookSecret;
        if (m.webhookEnabled) this.vault.bind(id, settings.webhookSecret);
        else this.vault.remove(id);
      }
      this.repo.put("repo_mirrors", space, repoId, m);
    });
    this.schedule(m);
    return m;
  }
  private assertIdle(space: string, id: string) {
    if (this.pending.has(space + ":" + id)) throw invalidState("仓库正在同步");
  }
  remove(space: string, id: string) {
    this.assertIdle(space, id);
    const m = this.repo.get("repo_mirrors", space, id);
    this.schedule({ ...m, syncIntervalSec: 0 });
    rmSync(mirrorPath(this.repo.dataDir, space, id), { recursive: true, force: true });
    this.repo.atomic(() => {
      this.repo.db.prepare("DELETE FROM v30_repo_mirrors WHERE scope=? AND id=?").run(space, id);
      this.repo.db.prepare("DELETE FROM v30_assistant_pending WHERE spaceId=? AND json_extract(action,'$.action.tool')='delete_repo_mirror' AND json_extract(action,'$.action.repoId')=?").run(space, id);
      this.repo.db.prepare("DELETE FROM v30_index_files WHERE spaceId=? AND repoId=?").run(space, id);
      this.repo.db
        .prepare("DELETE FROM v30_index_chunks WHERE spaceId=? AND kind='code' AND sourceId=?")
        .run(space, id);
      archiveMissingDocuments(this.repo, m, new Set());
      fitIndex(this.repo, space);
      for (const key of ["read", "hook"]) this.vault.remove(vaultId(space, id, key));
    });
  }
  webhook(space: string, id: string, raw: Buffer, headers: Record<string, string | string[] | undefined>) {
    const m = this.repo.get("repo_mirrors", space, id);
    if (!m.webhookEnabled) throw forbidden("Webhook 未启用");
    const key = this.vault.read(vaultId(space, id, "hook"));
    const digest = createHmac("sha256", key).update(raw).digest("hex");
    const equal = (a: unknown, b: string) =>
      typeof a === "string" &&
      Buffer.byteLength(a) === Buffer.byteLength(b) &&
      timingSafeEqual(Buffer.from(a), Buffer.from(b));
    if (!(
      equal(headers["x-hub-signature-256"], "sha256=" + digest) ||
      equal(headers["x-gitea-signature"], digest) ||
      equal(headers["x-gitlab-token"], key)
    ))
      throw forbidden("Webhook 签名无效");
    return this.sync(space, id);
  }
  sync(space: string, id: string) {
    const key = space + ":" + id;
    const current = this.pending.get(key);
    if (current) return current;
    const m = this.repo.get("repo_mirrors", space, id);
    const job = this.pull(m).finally(() => {
      this.pending.delete(key);
      this.schedule(m);
    });
    this.pending.set(key, job);
    return job;
  }
  private async pull(m: V.RepositoryMirror) {
    const path = mirrorPath(this.repo.dataDir, m.spaceId, m.repoId);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!existsSync(join(path, "HEAD"))) await git(path, ["init", "--bare"]);
    const env: NodeJS.ProcessEnv = {};
    let temporary: string | undefined;
    try {
      if (m.credentialKind !== "none") {
        const credential = this.vault.read(vaultId(m.spaceId, m.repoId, "read"));
        if (m.credentialKind === "access_token") {
          env.GIT_CONFIG_COUNT = "1";
          env.GIT_CONFIG_KEY_0 = "http.extraHeader";
          env.GIT_CONFIG_VALUE_0 = "Authorization: Basic " + Buffer.from("oauth2:" + credential).toString("base64");
        } else {
          temporary = mkdtempSync(join(dirname(path), ".ssh-"));
          const keyPath = join(temporary, "identity");
          writeFileSync(keyPath, credential.trimEnd() + "\n", { encoding: "utf8", mode: 0o600 });
          env.GIT_SSH_COMMAND =
            "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i '" +
            keyPath.replaceAll("\\", "/").replaceAll("'", "'\\''") +
            "'";
        }
      }
      // Fetch only the configured baseline; this bare repository never has a push remote or checks out code.
      await git(
        path,
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--",
          validRemote(m.remote, this.repo.dataDir),
          "+" + (m.branch === "HEAD" ? "HEAD" : "refs/heads/" + m.branch) + ":refs/v30/current"
        ],
        env
      );
      const sha = await git(path, ["rev-parse", "--verify", "refs/v30/current^{commit}"]);
      await git(path, ["update-ref", "refs/v30/baselines/" + sha, sha]);
      const updated = { ...m, commitSha: sha, syncedAt: now() };
      this.repo.atomic(() => {
        if (m.commitSha !== sha) indexRepository(this.repo, updated, path, this.embedding);
        this.repo.put("repo_mirrors", m.spaceId, m.repoId, updated);
        this.repo.event(m.spaceId, null, "mirror.synced", m.repoId);
      });
      return updated;
    } finally {
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    }
  }
}
