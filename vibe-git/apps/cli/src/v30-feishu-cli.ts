import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { v30 as V } from "@vibe-git/protocol";
import QRCode from "qrcode";
import { readJson, vibeHome, writeJson } from "./config.js";
import { segment, V30Client, v30Origin, v30Request } from "./v30-client.js";
import { ensureVNextHost, resolveVNextTarget } from "./v30-launch.js";

async function spaceClient(selected?: string) {
  const target = resolveVNextTarget();
  const origin = v30Origin(target.probeBase);
  await ensureVNextHost();
  const cache = join(vibeHome(), "v30", createHash("sha256").update(origin).digest("hex") + ".json");
  const saved = await readJson<{ spaceId: string; token: string }>(cache);
  let space = selected || process.env.VIBE_GIT_SPACE;
  let token = process.env.VIBE_GIT_TOKEN || (space && space !== saved?.spaceId ? undefined : saved?.token);
  if (!space) {
    const url = origin + "/api/v30/spaces";
    const list: V.SpaceList | V.Space[] = await (await v30Request(url, token ? { authorization: "Bearer " + token } : {})).json();
    const spaces = Array.isArray(list) ? list : list.spaces;
    if (spaces.length > 1) throw Error("请选择 --space <spaceId>：" + spaces.map(s => s.name + " (" + s.id + ")").join("、"));
    space = spaces[0]?.id;
    if (!space) {
      if (process.env.VIBE_GIT_TOKEN || !target.isLocal) throw Error("没有可访问的空间，请检查 VIBE_GIT_TOKEN 与 --space");
      const response = await v30Request(url, {}, {
        ifEmpty: true, name: "我的协作空间",
        profile: { displayName: "空间管理员", kind: "stakeholder", roles: ["pm"], ownedModuleIds: [], defaultDelegationMode: "tiered" }
      });
      const created: { space: V.Space } = await response.json();
      space = created.space.id;
      token = response.headers.getSetCookie().find(c => c.startsWith("vg30_" + space + "="))?.split(";")[0]?.split("=")[1];
      if (!token) throw Error("Host 未返回新空间的成员凭证");
      await writeJson(cache, { spaceId: space, token });
      console.log("已创建「" + created.space.name + "」 " + space);
    }
  }
  if (!token) throw Error("请在网页「我的资料与 AI 算力」领取本空间管理员的 VIBE_GIT_TOKEN");
  return new V30Client(origin, space, token);
}

export async function feishuSetup(args: string[], openUrl: (url: string) => void) {
  const { values } = parseArgs({ args, options: {
    space: { type: "string" }, lark: { type: "boolean" }, "no-open": { type: "boolean" }
  } });
  const client = await spaceClient(values.space);
  let session = await client.call<V.FeishuRegisterSession>("/feishu/register/start", { domain: values.lark ? "lark" : "feishu" });
  const path = "/feishu/register/" + segment(session.sessionId);
  let shown: string | undefined;
  for (;;) {
    if (session.status === "completed") {
      console.log("已连接 · " + (session.botName ?? "飞书机器人") + "\n现在直接在飞书里给机器人发消息即可开始协作。");
      return;
    }
    if (["cancelled", "expired", "failed"].includes(session.status))
      throw Error(session.error ?? (session.status === "expired" ? "二维码已过期，请重新运行 setup" :
        session.status === "cancelled" ? "飞书授权已取消" : "飞书授权失败"));
    if (session.url && session.url !== shown) {
      const url = new URL(session.url);
      v30Origin(url.href);
      console.log("请用飞书扫码或在浏览器中确认授权：\n" + url.href);
      if (process.stdout.isTTY) console.log(await QRCode.toString(url.href, { type: "terminal", small: true }));
      if (!values["no-open"]) openUrl(url.href);
      shown = session.url;
    }
    await delay(1000);
    session = await client.call<V.FeishuRegisterSession>(path);
  }
}
