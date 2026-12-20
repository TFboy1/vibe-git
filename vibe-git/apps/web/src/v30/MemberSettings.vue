<script setup lang="ts">
import { nextTick, reactive, ref, watch } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import { backends, kinds, modes, roles } from "./labels";
import AiConnection from "./AiConnection.vue";
const s = useVNext(),
  me = s.data!.member;
const fields = (member: V.Member) => ({
  displayName: member.displayName,
  kind: member.kind,
  roles: [...member.roles],
  modules: member.ownedModuleIds.join(", "),
  defaultDelegationMode: member.defaultDelegationMode
});
const profile = reactive(fields(me)), conflict = ref(false), backend = ref("");
const agent = ref(me.computeBackend.primary.orcaAgentId ?? "codex"),
  fallback = ref(!!me.computeBackend.fallback),
  token = ref("");
const tokenInput = ref<HTMLInputElement>(), revealed = ref(false), copyStatus = ref("");
const profileSaved = ref(false), backendSaved = ref(false);
function loadProfile(member: V.Member) {
  Object.assign(profile, fields(member));
  conflict.value = false;
}
watch(() => s.data, (next, prev) => {
  if (!next || !prev) return;
  if (next.member.id !== prev.member.id) return loadProfile(next.member);
  if (next.profileRevision === prev.profileRevision && next.canEditRoles === prev.canEditRoles) return;
  profileSaved.value = false;
  const current = fields(next.member), old = fields(prev.member);
  for (const key of Object.keys(current) as (keyof typeof current)[]) {
    const locked = !next.canEditRoles && (key === "roles" || key === "modules");
    if (!locked && JSON.stringify(current[key]) === JSON.stringify(old[key])) continue;
    const local = JSON.stringify(profile[key]);
    if (locked || local === JSON.stringify(old[key]) || local === JSON.stringify(current[key]))
      Object.assign(profile, { [key]: current[key] });
    else conflict.value = true;
  }
});
async function saveProfile() {
  if (conflict.value) return;
  const { modules, ...values } = profile;
  profileSaved.value = await s.act(async () => {
    const { member, canEditRoles, profileRevision } = s.data!;
    const updated = await s.api<V.Member>(s.base + "/me", "PATCH", {
      ...values,
      revision: profileRevision,
      roles: canEditRoles ? values.roles : member.roles,
      ownedModuleIds: canEditRoles ? [...new Set(modules.split(/[,，、]/).map(x => x.trim()).filter(Boolean))] : member.ownedModuleIds
    });
    loadProfile(updated);
  });
}
async function saveBackend() {
  backendSaved.value = await s.act(() => s.api(s.base + "/me/backend", "PUT", {
    kind: backend.value,
    fallback: backend.value !== "api_key" && fallback.value,
    ...(backend.value === "orca_orchestration" ? { orcaAgentId: agent.value } : {})
  }));
}
async function generateToken() {
  await s.act(async () => {
    token.value = (await s.api<{ token: string }>(s.base + "/me/cli-token", "POST", {})).token;
    copyStatus.value = "";
    revealed.value = false;
  }, { reload: false });
}
async function copyToken() {
  try {
    await navigator.clipboard.writeText(token.value);
    copyStatus.value = "已复制个人凭证，请勿分享给他人。";
  } catch {
    revealed.value = true;
    await nextTick();
    tokenInput.value?.focus();
    tokenInput.value?.select();
    copyStatus.value = "已选中凭证，请手动复制。";
  }
}
watch([
  () => {
    const spec = s.data?.member.computeBackend.primary;
    return spec && V.isHostCodex(spec) ? V.hostCodexNodeId : spec?.kind ?? "";
  },
  () => !!s.data?.member.computeBackend.fallback,
  () => s.data?.member.computeBackend.primary.orcaAgentId ?? "codex"
], ([kind, backup, agentId]) => {
  backend.value = kind;
  fallback.value = backup;
  agent.value = agentId;
}, { immediate: true });
</script>
<template>
  <p v-if="s.readOnly" class="vn-note">你当前是只读成员。可在下方查看团队资料，如需修改请联系空间管理员。</p>
  <div v-else class="vn-settings-stack">
    <form
      class="vn-panel vn-setting-section"
      @submit.prevent="saveProfile"
      @input="profileSaved = false"
    >
      <div class="vn-sec-head">
        <h3>我的资料</h3>
        <p class="vn-field-hint">队友和 AI 会根据你的分工和授权方式来组织讨论、分配拍板任务。</p>
      </div>
      <div class="vn-form-row-2">
        <label>姓名<input v-model.trim="profile.displayName" required :readonly="s.busy" autocomplete="name" placeholder="输入你在团队中的称呼" /></label>
        <label
          >成员类型<select v-model="profile.kind" :disabled="s.busy">
            <option v-for="(name, id) in kinds" :key="id" :value="id">{{ name }}</option>
          </select></label
        >
      </div>
      <fieldset class="vn-chip-group vn-profile-roles" :disabled="s.busy || !s.data!.canEditRoles">
        <legend>我的角色</legend>
        <label v-for="(name, id) in roles" :key="id" class="vn-chip"
          ><input type="checkbox" v-model="profile.roles" :value="id" />{{ name }}</label
        >
      </fieldset>
      <div class="vn-form-row-2">
        <label>负责模块（逗号分隔）<input v-model="profile.modules" :disabled="s.busy || !s.data!.canEditRoles" placeholder="例如：auth, checkout（选填）" /></label>
        <label
          >默认授权<select v-model="profile.defaultDelegationMode" :disabled="s.busy">
            <option v-for="(name, id) in modes" :key="id" :value="id">{{ name }}</option>
          </select></label
        >
      </div>
      <p class="vn-field-hint">默认授权决定 AI 代表你与队友协商时的自主程度，可在单个议题中随时调整。</p>
      <div class="vn-form-foot">
        <span v-if="conflict" role="alert">其他窗口改了同一项。载入最新资料会替换这里的编辑。
          <button type="button" @click="loadProfile(s.data!.member)">载入最新</button>
        </span>
        <span v-else-if="profileSaved" class="vn-connected" role="status">资料已保存</span>
        <span v-else-if="!profile.roles.length" role="status">请至少选择一个角色</span>
        <button :disabled="s.busy || conflict || !profile.displayName || !profile.roles.length">保存资料</button>
      </div>
    </form>

    <AiConnection />

    <section v-if="s.data!.canEditRoles" class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h3>网页邀请</h3>
        <p class="vn-field-hint">队友打开你复制的链接即可直接在浏览器加入，无需安装客户端。</p>
      </div>
      <div class="vn-invite-row">
        <p v-if="s.network" class="vn-invite-badge">{{ s.inviteBadge }}</p>
        <button
          type="button"
          role="switch"
          class="vn-switch-btn"
          :aria-checked="!!s.network?.tunnelStatus.running"
          :disabled="s.busy || !s.network?.tunnelStatus.installed"
          @click="s.act(() => s.loadNetwork(s.network?.tunnelStatus.running ? 'stop' : 'start'), { reload: false })"
        >
          <span class="vn-switch" aria-hidden="true"></span>开启临时公网链接（跨网络队友可用）
        </button>
      </div>
      <p v-if="s.network && !s.network.tunnelStatus.installed" class="vn-field-hint">
        未开启时默认生成局域网地址（适合同 Wi-Fi 团队）；在 Host 安装 cloudflared 后即可开启跨网临时链接。
      </p>
    </section>

    <details class="vn-panel vn-disclosure" @toggle="revealed = false">
      <summary>研发本地连接（Runner / CLI 凭证）</summary>
      <p class="vn-field-hint">仅需在本机终端接入 Codex MCP 或运行本地 Runner 时配置，日常网页协作无需修改。</p>
      <form
        class="vn-sub-form"
        @submit.prevent="saveBackend"
        @input="backendSaved = false"
      >
        <div class="vn-form-row-2">
          <label
            >运行位置<select v-model="backend" :disabled="s.busy">
              <option v-if="V.isHostCodex(s.data!.member.computeBackend.primary)" :value="V.hostCodexNodeId" disabled>本机 Codex（已启用）</option>
              <option v-for="(name, id) in backends" :key="id" :value="id">{{ id === 'codex_local' ? '个人电脑上的 Codex Runner' : name }}</option>
            </select></label
          >
          <label v-if="backend === 'orca_orchestration'">Orca 代理标识<input v-model.trim="agent" required :readonly="s.busy" /></label>
        </div>
        <label v-if="backend !== 'api_key' && backend !== V.hostCodexNodeId" class="vn-check"
          ><input type="checkbox" v-model="fallback" :disabled="s.busy" />离线时使用我的网页密钥</label
        >
        <div class="vn-actions">
          <button :disabled="s.busy || backend === V.hostCodexNodeId || (backend === 'orca_orchestration' && !agent)">保存调度设置</button>
          <button v-if="!token" type="button" :disabled="s.busy" @click="generateToken">生成个人 CLI 凭证</button>
          <span v-if="backendSaved" class="vn-connected" role="status">调度设置已保存</span>
        </div>
      </form>
      <label v-if="token"
        >VIBE_GIT_TOKEN<input
          ref="tokenInput"
          :type="revealed ? 'text' : 'password'"
          autocomplete="off"
          readonly
          :value="token"
          @focus="($event.target as HTMLInputElement).select()"
      /></label>
      <div v-if="token" class="vn-actions">
        <button type="button" @click="copyToken">复制凭证</button>
        <button type="button" :aria-pressed="revealed" @click="revealed = !revealed">{{ revealed ? "隐藏" : "显示" }}凭证</button>
        <small role="status">{{ copyStatus || "请妥善保存，关闭设置后不能再次查看。" }}</small>
      </div>
      <small class="vn-field-hint">空间标识（VIBE_GIT_SPACE）：<code>{{ s.spaceId }}</code></small>
    </details>
  </div>
</template>
