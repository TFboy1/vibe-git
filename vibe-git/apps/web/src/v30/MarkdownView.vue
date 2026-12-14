<script lang="ts">
import { defineComponent, h, type VNodeChild } from "vue";
import type { RootContent, TableRow } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";

const options = { extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()] };

function markdown(source: string) {
  function row(node: TableRow, tag: "th" | "td") {
    return h("tr", node.children.map(cell => h(tag, cell.children.map(render))));
  }
  function render(node: RootContent): VNodeChild {
    switch (node.type) {
      case "text":
      case "html": return node.value;
      case "paragraph": return h("p", node.children.map(render));
      case "heading": return h("h" + node.depth, node.children.map(render));
      case "inlineCode": return h("code", node.value);
      case "code": return h("pre", [h("code", node.value)]);
      case "break": return h("br");
      case "strong": return h("strong", node.children.map(render));
      case "emphasis": return h("em", node.children.map(render));
      case "list": return node.ordered
        ? h("ol", { start: node.start ?? 1 }, node.children.map(render))
        : h("ul", node.children.map(render));
      case "listItem": return h("li", node.children.map(render));
      case "table": {
        const [head, ...body] = node.children;
        return h("div", { class: "vn-markdown-table" }, [h("table", [
          h("thead", head ? [row(head, "th")] : []), h("tbody", body.map(r => row(r, "td")))
        ])]);
      }
      // Keep unsupported markup (including links and images) as literal user text.
      default: return source.slice(node.position?.start.offset, node.position?.end.offset);
    }
  }
  return fromMarkdown(source, options).children.map(render);
}

export default defineComponent({
  name: "MarkdownView",
  props: { text: { type: String, required: true } },
  setup(props) { return () => h("div", { class: "vn-markdown" }, markdown(props.text)); }
});
</script>
