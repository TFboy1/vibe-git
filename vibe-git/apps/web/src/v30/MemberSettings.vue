<script setup lang="ts">
import { reactive, ref, watch } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import { backends, kinds, modes, roles } from "./labels";
import AiConnection from "./AiConnection.vue";
const s = useVNext(),
  me = s.data!.member;
const profile = reactive({
  displayName: me.displayName,
  kind: me.kind,
  roles: [...me.roles],
  defaultDelegationMode: me.defaultDelegationMode
});
const modules = ref(me.ownedModuleIds.join(", ")),
  backend = ref("");
const agent = ref(me.computeBackend.primary.orcaAgentId ?? "codex"),
  fallback = ref(!!me.computeBackend.fallback),
  token = ref("");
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
  <div class="vn-settings-stack">
    <form
      class="vn-panel vn-setting-section"
      @submit.prevent="
        s.act(() =>
          s.api(s.base + '/me', 'PATCH', {
            ...profile,
            ownedModuleIds: modules
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean)
          })
        )
      "
    >
      <div class="vn-sec-head">
        <h3>我的资料</h3>
        <p class="vn-field-hint">队友和 AI 会根据你的分工和授权方式来组织讨论、分配拍板任务。</p>
      </div>
      <div class="vn-form-row-2">
        <label>姓名<input v-model.trim="profile.displayName" required placeholder="输入你在团队中的称呼" /></label>
        <label
          >成员类型<select v-model="profile.kind">
            <option v-for="(name, id) in kinds" :key="id" :value="id">{{ name }}</option>
          </select></label
        >
      </div>
      <fieldset class="vn-chip-group" :disabled="!s.data!.canEditRoles">
        <legend>我的角色</legend>
        <label v-for="(name, id) in roles" :key="id" class="vn-chip"
          ><input type="checkbox" v-model="profile.roles" :value="id" />{{ name }}</label
        >
      </fieldset>
      <div class="vn-form-row-2">
        <label>负责模块（逗号分隔）<input v-model="modules" :disabled="!s.data!.canEditRoles" placeholder="例如：auth, checkout（选填）" /></label>
        <label
          >默认授权<select v-model="profile.defaultDelegationMode">
            <option v-for="(name, id) in modes" :key="id" :value="id">{{ name }}</option>
          </select></label
        >
      </div>
      <p class="vn-field-hint">默认授权决定 AI 代表你与队友协商时的自主程度，可在单个议题中随时调整。</p>
      <div class="vn-form-foot">
        <button :disabled="s.busy || !profile.roles.length">保存资料</button>
      </div>
    </form>

    <AiConnection />

    <section class="vn-panel vn-setting-section">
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
          :disabled="s.busy || !s.data!.canEditRoles || !s.network?.tunnelStatus.installed"
          @click="s.act(() => s.loadNetwork(s.network?.tunnelStatus.running ? 'stop' : 'start'))"
        >
          <span class="vn-switch" aria-hidden="true"></span>开启临时公网链接（跨网络队友可用）
        </button>
      </div>
      <p v-if="s.network && !s.network.tunnelStatus.installed" class="vn-field-hint">
        未开启时默认生成局域网地址（适合同 Wi-Fi 团队）；在 Host 安装 cloudflared 后即可开启跨网临时链接。
      </p>
    </section>

    <details class="vn-panel vn-disclosure">
      <summary>研发本地连接（Runner / CLI 凭证）</summary>
      <p class="vn-field-hint">仅需在本机终端接入 Codex MCP 或运行本地 Runner 时配置，日常网页协作无需修改。</p>
      <form
        class="vn-sub-form"
        @submit.prevent="
          s.act(() =>
            s.api(s.base + '/me/backend', 'PUT', {
              kind: backend,
              fallback,
              ...(backend === 'orca_orchestration' ? { orcaAgentId: agent } : {})
            })
          )
        "
      >
        <div class="vn-form-row-2">
          <label
            >运行位置<select v-model="backend">
              <option v-if="V.isHostCodex(s.data!.member.computeBackend.primary)" :value="V.hostCodexNodeId" disabled>本机 Codex（已启用）</option>
              <option v-for="(name, id) in backends" :key="id" :value="id">{{ id === 'codex_local' ? '个人电脑上的 Codex Runner' : name }}</option>
            </select></label
          >
          <label v-if="backend === 'orca_orchestration'">Orca 代理标识<input v-model.trim="agent" required /></label>
        </div>
        <label v-if="backend !== 'api_key' && backend !== V.hostCodexNodeId" class="vn-check"
          ><input type="checkbox" v-model="fallback" />离线时使用我的网页密钥</label
        >
        <div class="vn-actions">
          <button :disabled="s.busy || backend === V.hostCodexNodeId">保存调度设置</button>
          <button
            type="button"
            @click="
              s.act(async () => {
                token = (await s.api<{ token: string }>(s.base + '/me/cli-token', 'POST', {})).token;
              })
            "
          >
            生成个人 CLI 凭证
          </button>
        </div>
      </form>
      <label v-if="token"
        >VIBE_GIT_TOKEN<input
          type="password"
          readonly
          :value="token"
          @focus="($event.target as HTMLInputElement).select()"
      /></label>
      <small class="vn-field-hint">空间标识（VIBE_GIT_SPACE）：<code>{{ s.spaceId }}</code></small>
    </details>
  </div>
</template>
