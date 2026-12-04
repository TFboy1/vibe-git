<script setup lang="ts">
import { ref } from "vue";
import { errorText, nextApi } from "../alignment";
import AlignmentCodeBrowser from "./AlignmentCodeBrowser.vue";
defineProps<{ captain: boolean }>();
type Hit = { anchor: string; source: string; text: string };
const query = ref(""),
  hits = ref<Hit[]>([]),
  searched = ref(false),
  expanded = ref<Hit>();
const id = ref(""),
  title = ref(""),
  markdown = ref("");
const busy = ref(false),
  status = ref(""),
  error = ref("");
async function perform(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  status.value = "";
  try {
    await fn();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
function search() {
  void perform(async () => {
    const result = await nextApi<{ hits: Hit[] }>("/facts?q=" + encodeURIComponent(query.value.trim()));
    hits.value = result.hits;
    searched.value = true;
    expanded.value = undefined;
  });
}
function resolveAnchor(anchor: string) {
  void perform(async () => {
    expanded.value = await nextApi<Hit>("/facts/anchor?anchor=" + encodeURIComponent(anchor));
  });
}
function upload() {
  void perform(async () => {
    const result = await nextApi<{ indexed: number }>("/facts/documents", {
      documentId: id.value.trim(),
      title: title.value.trim(),
      markdown: markdown.value
    });
    status.value = "已索引 " + result.indexed + " 个片段。";
  });
}
function readFile(event: Event) {
  const file = (event.currentTarget as HTMLInputElement).files?.[0];
  if (file)
    void perform(async () => {
      markdown.value = await file.text();
      if (!title.value) title.value = file.name.replace(/\.md$/i, "");
    });
}
function sync() {
  void perform(async () => {
    const result = await nextApi<{ sources: Array<{ id: string; revision: string; indexed: number }> }>(
      "/facts/sync",
      {}
    );
    status.value = result.sources.length
      ? result.sources.map((s) => s.id + " · " + s.revision.slice(0, 9) + " · " + s.indexed + " 个片段").join("\n")
      : "当前没有已配置的镜像源。";
  });
}
</script>
<template>
  <section class="paper al-panel">
    <div class="al-split">
      <h2>事实索引</h2>
      <button v-if="captain" type="button" class="btn" :disabled="busy" @click="sync">同步代码镜像</button>
    </div>
    <form class="al-row" @submit.prevent="search">
      <label class="al-grow">查询代码、规范或设计文档<input v-model="query" type="search" required /></label
      ><button class="btn primary" :disabled="busy">搜索</button>
    </form>
    <p v-if="searched && !hits.length" class="muted">没有找到相关片段。</p>
    <article v-for="hit in hits" :key="hit.anchor" class="al-item">
      <b>{{ hit.source }}</b>
      <p class="al-text">{{ hit.text }}</p>
      <button class="al-link" :disabled="busy" @click="resolveAnchor(hit.anchor)">{{ hit.anchor }}</button>
    </article>
    <article v-if="expanded" class="al-callout">
      <strong>{{ expanded.source }}</strong
      ><code>{{ expanded.anchor }}</code>
      <pre class="al-text">{{ expanded.text }}</pre>
    </article>
    <AlignmentCodeBrowser @anchor="resolveAnchor" />
    <details class="al-details">
      <summary>添加或更新 Markdown 文档</summary>
      <form class="al-form" @submit.prevent="upload">
        <label>文档标识<input v-model.trim="id" required placeholder="checkout-prd" /></label
        ><label>标题<input v-model.trim="title" required /></label>
        <label
          >从文件读取<input
            type="file"
            accept=".md,.markdown,text/markdown,text/plain"
            :disabled="busy"
            @change="readFile"
        /></label>
        <label>Markdown 原文<textarea v-model="markdown" rows="6" required /></label
        ><button class="btn primary" :disabled="busy">保存并索引</button>
      </form>
    </details>
    <p v-if="error" role="alert" class="al-error">{{ error }}</p>
    <p v-if="status" role="status" class="al-text">{{ status }}</p>
  </section>
</template>
