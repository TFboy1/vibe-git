import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const root = resolve(process.env.VIBE_GIT_DATA_DIR || join(homedir(), ".vibe-git", "vnext"), "v20");
const base = new URL("http://127.0.0.1:" + (process.env.PORT || "8787"));
const invite = JSON.parse(await readFile(join(root, "invite.json"), "utf8"));
console.log("成员邀请路径  /join/" + encodeURIComponent(invite.inviteToken));
if (process.argv.includes("--captain")) {
  const { nodeToken } = JSON.parse(await readFile(join(root, "captain.json"), "utf8"));
  const res = await fetch(new URL("/api/v1/browser-ticket", base), {
    method: "POST",
    redirect: "error",
    headers: { authorization: "Bearer " + nodeToken }
  });
  if (!res.ok) throw new Error("生成队长的一次性登录链接失败，请确认数据目录和端口");
  console.log("队长一次性登录路径  " + new URL((await res.json()).url).pathname);
}
