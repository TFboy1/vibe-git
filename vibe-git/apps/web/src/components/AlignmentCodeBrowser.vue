<script setup lang="ts">
import { ref, watch } from "vue";
import { nextApi, errorText } from "../alignment";
type Source = { id: string; revision: string };
type Entry = { kind: string; name: string; path: string; anchor?: string; line?: number; detail?: string };
type Page = { revision: string; items: Entry[]; nextCursor: string | number | null };
const emit = defineEmits<{ anchor: [string] }>();
const sources = ref<Source[]>([]),
  repo = ref(""),
  mode = ref("tree"),
  path = ref(""),
  query = ref("");
const hits = ref<Entry[]>([]),
  cursor = ref<string | number | null>(null),
  revision = ref(""),
  error = ref(""),
  busy = ref(false),
  loaded = ref(false);
let searchId = 0;
watch(
  [repo, mode, path, query],
  () => {
    searchId++;
    cursor.value = null;
    revision.value = "";
    hits.value = [];
  },
  { flush: "sync" }
);
async function list() {
  error.value = "";
  busy.value = true;
  try {
    const result = await nextApi<{ sources: Source[] }>("/facts/navigation");
    sources.value = result.sources;
    if (!result.sources.some((r) => r.id === repo.value)) repo.value = result.sources[0]?.id ?? "";
    loaded.value = true;
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
function open(e: Event) {
  if ((e.currentTarget as HTMLDetailsElement).open && !loaded.value && !busy.value) void list();
}
async function find(more = false) {
  if (busy.value || !repo.value) return;
  const id = ++searchId;
  error.value = "";
  busy.value = true;
  try {
    const params = new URLSearchParams({ repo: repo.value, mode: mode.value });
    if (query.value.trim()) params.set("q", query.value.trim());
    if (path.value.trim()) params.set("path", path.value.trim());
    if (more && cursor.value !== null) params.set("cursor", String(cursor.value));
    const page = await nextApi<Page>("/facts/navigation?" + params);
    if (searchId !== id) return;
    hits.value = more ? [...hits.value, ...page.items] : page.items;
    cursor.value = page.nextCursor;
    revision.value = page.revision;
  } catch (e) {
    if (searchId === id) error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
function enter(item: Entry) {
  if (item.kind === "directory" || item.kind === "dir") {
    path.value = item.path;
    void find();
  } else if (item.anchor) emit("anchor", item.anchor);
}
</script>
<template>
  <details class="al-details" @toggle="open">
    <summary>浏览代码镜像</summary>
    <div class="al-form">
      <div class="al-split">
        <p v-if="loaded && !sources.length" class="muted">当前没有已同步的代码镜像。</p>
        <button type="button" class="btn" :disabled="busy" @click="list">刷新仓库列表</button>
      </div>
      <form v-if="sources.length" class="al-form" @submit.prevent="find()">
        <div class="al-row">
          <label class="al-grow"
            >仓库<select v-model="repo">
              <option v-for="r in sources" :key="r.id" :value="r.id">{{ r.id }} · {{ r.revision.slice(0, 9) }}</option>
            </select></label
          >
          <label
            >浏览方式<select v-model="mode">
              <option value="tree">目录</option>
              <option value="symbols">符号定义</option>
              <option value="text">文本匹配</option>
              <option value="dependencies">模块依赖</option>
            </select></label
          >
        </div>
        <label
          >{{ mode === "tree" ? "目录路径（留空查看根目录）" : "限定文件路径（选填）" }}<input v-model.trim="path"
        /></label>
        <label v-if="mode !== 'tree'"
          >{{ mode === "text" ? "搜索文本" : mode === "symbols" ? "符号名称（选填）" : "模块路径（选填）"
          }}<input v-model.trim="query" :required="mode === 'text'"
        /></label>
        <button class="btn" :disabled="busy">查询镜像</button>
      </form>
      <small v-if="revision">提交 {{ revision }}</small>
      <p v-if="revision && !hits.length" class="muted">此查询未找到匹配项。</p>
      <article v-for="(item, index) in hits" :key="index" class="al-item">
        <button
          type="button"
          class="al-link"
          :disabled="!item.anchor && !['dir', 'directory'].includes(item.kind)"
          @click="enter(item)"
        >
          {{ item.name }}
        </button>
        <small>{{ item.kind }} · {{ item.path }}{{ item.line ? " · L" + item.line : "" }}</small>
        <p v-if="item.detail" class="al-text">{{ item.detail }}</p>
      </article>
      <button
        v-if="cursor !== null && cursor !== undefined"
        type="button"
        class="btn"
        :disabled="busy"
        @click="find(true)"
      >
        更多结果
      </button>
      <p v-if="error" role="alert" class="al-error">{{ error }}</p>
    </div>
  </details>
</template>
