import { v30 as V } from "@vibe-git/protocol";

export function segment(id: string) {
  if (!id || id === "." || id === ".." || /[\\/\x00-\x1f]/.test(id)) throw Error("无效的资源 ID");
  return encodeURIComponent(id);
}
export class V30HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}
export class V30Client {
  readonly base: string;
  readonly cookie: string;
  constructor(
    readonly host = process.env.VIBE_GIT_HOST ?? "http://127.0.0.1:8787",
    readonly spaceId = process.env.VIBE_GIT_SPACE ?? "",
    token = process.env.VIBE_GIT_TOKEN ?? ""
  ) {
    const u = new URL(host);
    if (
      u.protocol !== "https:" &&
      !(u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
    )
      throw Error("成员凭证需要 HTTPS 或回环地址");
    if (!spaceId || !token || !/^[\w-]+$/.test(token)) throw Error("请设置 VIBE_GIT_SPACE 与 VIBE_GIT_TOKEN");
    this.base = u.origin + "/api/v30/spaces/" + segment(spaceId);
    this.cookie = "vg30_" + spaceId + "=" + token;
  }
  async call<T>(path = "", body?: unknown): Promise<T> {
    const response = await fetch(this.base + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      headers: { cookie: this.cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const result = await response.json();
    if (!response.ok) throw new V30HttpError(response.status, result.error ?? "Host 请求失败 " + response.status);
    return result as T;
  }
  migrateV20(captainToken = process.env.VIBE_GIT_V20_CAPTAIN_TOKEN) {
    if(!captainToken)throw Error("请设置源房间队长凭证 VIBE_GIT_V20_CAPTAIN_TOKEN");
    return this.call<V.LegacyV20MigrationResult>("/migrations/v20-archive",{captainToken});
  }
  member() {
    return this.call<{ member: V.Member }>().then((s) => s.member);
  }
}
export function assertPersonalTurn(self: string, member: string, req: V.ComputeTurnRequest) {
  if (
    !V.conforms(V.ComputeTurnRequest, req) ||
    member !== self ||
    req.billingMemberId !== self ||
    req.targetActorMemberId !== self ||
    (req.actorRole === "coordinator" && req.sponsorMemberId !== self)
  )
    throw Error("拒绝跨成员算力调用");
}
