<script setup lang="ts">
import { ref, watch } from "vue";
import Icon from "../components/Icon.vue";
import BrandLogo from "./BrandLogo.vue";
import FeishuWizard from "./FeishuWizard.vue";
import { useVNext } from "./store";
import { starterPrompts } from "./labels";
import { usePointerLight } from "./usePointerLight";
const props = defineProps<{
  path: "" | "choice" | "web" | "feishu";
  connected: boolean;
  copied: boolean;
  invitation: string;
}>();
const emit = defineEmits<{ path: [value: typeof props.path]; invite: []; connect: []; compose: []; start: [message: string] }>();
const s = useVNext(),
  guideStage = ref<HTMLElement>(),
  guideLight = usePointerLight(guideStage),
  step = ref(1),
  stepDir = ref<"vn-step-forward" | "vn-step-back">("vn-step-forward"),
  feedback = ref("");
watch(step, (next, prev) => {
  stepDir.value = next >= prev ? "vn-step-forward" : "vn-step-back";
});
watch(() => s.spaceId, () => { step.value = 1; });
const steps = ["连接队友", "连接 AI 助手", "发第一句话"];
const cli = "codex mcp add vibe-git -- vibe-git mcp";
async function copyCli() {
  try {
    await navigator.clipboard.writeText(cli);
    feedback.value = "已复制命令";
  } catch {
    feedback.value = cli;
  }
}
</script>
<template>
  <template v-if="!path"
    ><slot name="enroll" />
    <div class="vn-guide-again">
      <button :disabled="s.busy" @click="emit('path', 'choice')">使用引导 / 飞书接入</button>
    </div></template
  >
  <main
    v-else
    ref="guideStage"
    class="vn-guide vn-stage-host"
    @keydown.esc="!$event.isComposing && !s.busy && emit('path', '')"
    @pointermove="guideLight.onPointerMove"
    @pointerleave="guideLight.onPointerLeave"
  >
    <div class="vn-stage-atmosphere" aria-hidden="true"></div>
    <header class="vn-guide-top">
      <button
        v-if="path !== 'choice'"
        :disabled="s.busy"
        @click="
          step = 1;
          emit('path', 'choice');
        "
      >
        ← 选择使用方式</button
      ><span v-else><Icon name="book" :size="17" /> 使用引导</span>
      <button :disabled="s.busy" @click="emit('path', '')">{{ s.data ? "返回工作区" : "暂时跳过" }} <Icon name="close" :size="14" /></button>
    </header>
      <section v-if="path === 'choice'" key="choice" class="vn-guide-choice vn-view-enter">
        <div class="vn-guide-intro vn-brand-intro">
          <div><h1 class="vn-hero-title">你想在哪里和团队协作？</h1><p>选一个熟悉的入口，三步开始第一个议题。</p></div>
          <BrandLogo variant="stage" />
        </div>
        <div class="vn-paths">
          <button data-spotlight class="vn-path vn-spotlight-card feishu" @click="emit('path', 'feishu')">
            <span class="vn-path-icon"><Icon name="send" :size="31" /></span> <strong>在飞书里用（团队推荐）</strong
            ><span>给机器人发消息，在私聊里确认想法、共签决策，最后一起签收。</span
            ><b>设置飞书接入 <Icon name="arrow" /></b>
          </button>
          <button
            data-spotlight
            class="vn-path vn-spotlight-card"
            @click="
              step = 1;
              emit('path', 'web');
            "
          >
            <span class="vn-path-icon"><Icon name="project" :size="31" /></span>
            <strong>不用飞书，直接网页 / 本地用</strong
            ><span>用邀请链接连接队友，绑定自己的 AI 助手，在这里开始对话。</span
            ><b>开始网页协作 <Icon name="arrow" /></b>
          </button>
        </div>
      </section>
      <FeishuWizard v-else-if="path === 'feishu'" key="feishu" class="vn-view-enter" :ai-ready="connected" @finish="emit('path', '')" @connect="emit('connect')"
        ><template #enroll><slot name="enroll" /></template
      ></FeishuWizard>
      <section v-else key="web" class="vn-view-enter">
        <div class="vn-guide-intro vn-brand-intro"><h1>不用飞书，三步开始协作</h1><BrandLogo variant="stage" /></div>
        <nav class="vn-guide-steps" aria-label="网页引导步骤">
          <button
            v-for="(title, i) in steps"
            :key="title"
            :aria-current="step === i + 1 ? 'step' : undefined"
            :disabled="s.busy || (i > 0 && (!s.data || s.readOnly)) || (i === 2 && (!connected || !s.canSponsor))"
            @click="step = i + 1"
          >
            <i>{{ i + 1 }}</i
            >{{ title }}
          </button>
        </nav>
        <div class="vn-guide-body">
            <div v-if="step === 1" key="s1" :class="stepDir + '-in'"
              ><h2>第 1 步 · 连接队友</h2>
              <slot v-if="!s.data" name="enroll" />
              <template v-else
                ><p>你已加入「{{ s.data.space.name }}」。{{ s.data.canEditRoles ? "队友打开邀请链接，填个名字就能加入。" : "如需邀请队友，请联系空间管理员。" }}</p>
                <button v-if="s.data.canEditRoles" :class="{ 'vn-copied': copied }" :disabled="s.busy" @click="emit('invite')">
                  <Icon :name="copied ? 'check' : 'copy'" />{{ copied ? "邀请链接已复制" : "复制邀请链接发给队友" }}
                </button>
                <small v-if="s.network && s.data.canEditRoles" class="vn-invite-badge">{{ s.inviteBadge }}</small>
                <input v-if="invitation && s.data.canEditRoles" id="vn-invite" aria-label="手动复制邀请链接" readonly :value="invitation" @focus="($event.target as HTMLInputElement).select()" />
                <footer>
                  <button v-if="s.readOnly" class="primary" @click="emit('path', '')">以只读身份查看议题</button>
                  <button v-else class="primary" :disabled="s.busy" @click="step = 2">下一步 · 连接 AI 助手</button>
                </footer></template
              ></div
            >
            <div v-else-if="step === 2" key="s2" :class="stepDir + '-in'"
              ><h2>第 2 步 · 连接 AI 助手（1 分钟）</h2>
              <button v-if="!connected" class="primary" :disabled="s.busy" @click="emit('connect')">连接你的 AI 助手</button>
              <p v-else class="vn-connected">你的助手已连接</p>
              <details>
                <summary>研发可选：一键复制本机 Codex / MCP 命令</summary>
                <p>先在「更多与设置」生成个人 CLI 凭证，完成本机登录后运行</p>
                <code>{{ cli }}</code> <button @click="copyCli">复制命令</button
                ><small role="status">{{ feedback }}</small>
              </details>
              <footer>
                <button v-if="!s.canSponsor" class="primary" @click="emit('path', '')">查看我参与的议题</button>
                <button v-else-if="connected" class="primary" @click="step = 3">下一步 · 开始对话</button>
              </footer></div
            >
            <div v-else key="s3" :class="stepDir + '-in'"
              ><h2>第 3 步 · 发第一句话开始</h2>
              <p>点击下方示例会直接创建议题，助手将与你核对要求和验收条件。</p>
              <div class="vn-starters">
                <button
                  v-for="prompt in starterPrompts"
                  :key="prompt"
                  :disabled="!connected || s.busy || !s.canSponsor"
                  @click="emit('start', prompt)"
                >
                  {{ prompt }} <Icon name="arrow" />
                </button>
              </div>
              <footer><button :disabled="s.busy" @click="emit('compose')">我来写第一句话</button></footer></div
            >
        </div>
      </section>
  </main>
</template>
