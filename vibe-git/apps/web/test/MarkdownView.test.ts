// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, type VNode } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { afterEach, expect, it } from "vitest";
import MarkdownView from "../src/v30/MarkdownView.vue";
import SpecPanel from "../src/v30/SpecPanel.vue";

function mount(view: () => VNode) {
  const root = document.createElement("div");
  const app = createApp({ render: view }).use(createPinia());
  app.mount(root);
  unmount = () => app.unmount();
  return root;
}
let unmount: () => void;
afterEach(() => unmount?.());

it("标题、两种列表、行内与围栏代码、表格均使用语义元素", () => {
  const text = ["# 规范", "## 范围", "### 验收", "- 保留 `id`", "- 新增名称", "",
    "3. 准备", "4. 签收", "", "```html", "<section>原样展示</section>", "```", "",
    "| 字段 | 状态 |", "| --- | --- |", "| `id` | 保留 |"].join("\n");
  const root = mount(() => h(MarkdownView, { text }));
  expect([...root.querySelectorAll("h1,h2,h3")].map(el => el.textContent)).toEqual(["规范", "范围", "验收"]);
  expect(root.querySelectorAll("ul > li")).toHaveLength(2);
  expect(root.querySelector("li code")?.textContent).toBe("id");
  expect(root.querySelector("ol")?.start).toBe(3);
  expect(root.querySelectorAll("ol > li")).toHaveLength(2);
  expect(root.querySelector("pre > code")?.textContent).toBe("<section>原样展示</section>");
  expect(root.querySelectorAll("thead th")).toHaveLength(2);
  expect(root.querySelector("tbody td code")?.textContent).toBe("id");
});

it("用户 HTML、事件属性和 Markdown 链接均保持惰性", () => {
  const snippets = ["<script>untrusted</script>", '<img src="x" onerror="untrusted">', "[打开](javascript:untrusted)"];
  const root = mount(() => h(MarkdownView, { text: snippets.join("\n\n") }));
  expect(root.querySelector("script,img,[onerror],a")).toBeNull();
  for (const snippet of snippets) expect(root.textContent).toContain(snippet);
});

it("签收单一键切换，逐字符保留换行、空格、标记和 emoji", async () => {
  const text = "\r\n# 发布约定\r\n\r\n- 保留 `id` 🧭  \r\n";
  const spec: V.ZeroTranslationSpecView = {
    runId: "run", specHash: "hash", clauses: [{ clauseId: "c", moduleId: "api", title: "发布", canonicalText: text,
      baseRevision: 0, ownerMemberIds: [], evidenceAnchors: [] }], deltaClauseIds: ["c"], relevantClauseIds: [],
    concessions: [], give: [], get: [], tasks: [], requiredMemberIds: [], signoffs: []
  };
  const root = mount(() => h(SpecPanel, { spec }));
  expect(root.querySelector("article h1")?.textContent).toBe("发布约定");
  const toggle = root.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  expect(toggle.textContent).toBe("查看纯文本原文");
  toggle.click();
  await nextTick();
  expect(root.querySelector("article > pre")?.textContent).toBe(text);
  expect(root.querySelector("article .vn-markdown")).toBeNull();
  toggle.click();
  await nextTick();
  expect(root.querySelector("article li code")?.textContent).toBe("id");
  expect(root.querySelector("article > pre")).toBeNull();
});
