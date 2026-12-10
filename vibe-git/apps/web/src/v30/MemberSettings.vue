<script setup lang="ts">
import { reactive, ref } from "vue";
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
  backend = ref(me.computeBackend.primary.kind);
const agent = ref(me.computeBackend.primary.orcaAgentId ?? "codex"),
  fallback = ref(!!me.computeBackend.fallback),
  token = ref("");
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
              <option v-for="(name, id) in backends" :value="id">{{ name }}</option>
            </select></label
          >
          <label v-if="backend === 'orca_orchestration'">Orca 代理标识<input v-model.trim="agent" required /></label>
          <label v-if="backend !== 'api_key'" class="vn-check"
            ><input type="checkbox" v-model="fallback" />离线时使用我的网页密钥</label
          >
          <button :disabled="s.busy">保存调度设置</button>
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
