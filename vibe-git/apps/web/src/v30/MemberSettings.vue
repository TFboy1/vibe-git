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
  <div class="vn-grid">
    <form
      class="vn-panel"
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
      <h3>我的资料</h3>
      <label>姓名<input v-model.trim="profile.displayName" required /></label>
      <label
        >成员类型<select v-model="profile.kind">
          <option v-for="(name, id) in kinds" :value="id">{{ name }}</option>
        </select></label
      >
      <fieldset :disabled="!s.data!.canEditRoles">
        <legend>我的角色</legend>
        <label v-for="(name, id) in roles" class="vn-chip"
          ><input type="checkbox" v-model="profile.roles" :value="id" />{{ name }}</label
        >
      </fieldset>
      <label>负责模块（逗号分隔）<input v-model="modules" :disabled="!s.data!.canEditRoles" /></label>
      <label
        >默认授权<select v-model="profile.defaultDelegationMode">
          <option v-for="(name, id) in modes" :value="id">{{ name }}</option>
        </select></label
      >
      <button :disabled="s.busy || !profile.roles.length">保存资料</button>
    </form>
    <div>
      <AiConnection />
      <section class="vn-panel">
        <h3>网页邀请</h3>
        <p v-if="s.network" class="vn-invite-badge">{{ s.inviteBadge }}</p>
        <button type="button" role="switch" :aria-checked="!!s.network?.tunnelStatus.running"
          :disabled="s.busy || !s.data!.canEditRoles || !s.network?.tunnelStatus.installed"
          @click="s.act(() => s.loadNetwork(s.network?.tunnelStatus.running ? 'stop' : 'start'))">
          <span class="vn-switch" aria-hidden="true"></span>开启临时公网链接（跨网络队友可用）
        </button>
        <p v-if="s.network && !s.network.tunnelStatus.installed"><small>在 Host 安装 cloudflared 后即可开启。</small></p>
      </section>
      <details class="vn-panel">
        <summary>研发本地连接（Runner / CLI 凭证）</summary>
        <form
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
          <label
            >运行位置<select v-model="backend">
              <option v-if="V.isHostCodex(s.data!.member.computeBackend.primary)" :value="V.hostCodexNodeId" disabled>本机 Codex（已启用）</option>
              <option v-for="(name, id) in backends" :value="id">{{ id === 'codex_local' ? '个人电脑上的 Codex Runner' : name }}</option>
            </select></label
          >
          <label v-if="backend === 'orca_orchestration'">Orca 代理标识<input v-model.trim="agent" required /></label>
          <label v-if="backend !== 'api_key' && backend !== V.hostCodexNodeId" class="vn-check"
            ><input type="checkbox" v-model="fallback" />离线时使用我的网页密钥</label
          >
          <button :disabled="s.busy || backend === V.hostCodexNodeId">保存调度设置</button>
        </form>
        <button
          @click="
            s.act(async () => {
              token = (await s.api<{ token: string }>(s.base + '/me/cli-token', 'POST', {})).token;
            })
          "
        >
          生成个人 CLI 凭证
        </button>
        <label v-if="token"
          >VIBE_GIT_TOKEN<input
            type="password"
            readonly
            :value="token"
            @focus="($event.target as HTMLInputElement).select()"
        /></label>
        <small>VIBE_GIT_SPACE · {{ s.spaceId }}</small>
      </details>
    </div>
  </div>
</template>
