// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { createApp, h } from "vue";
import { expect, it } from "vitest";
import BrandLogo from "../src/v30/BrandLogo.vue";

it("三个品牌态与 favicon 共用 Docs 猫头的路径和笔画", () => {
  const svg = (file: string) => new DOMParser().parseFromString(
    readFileSync(new URL(file, import.meta.url), "utf8"), "image/svg+xml"
  );
  const original = svg("../../../../docs/assets/vibe-git-logo-vector.svg");
  const glyph = svg("../public/favicon.svg").querySelector("#terminal-cat")!;
  const attributes = (element: Element) => Object.fromEntries(Array.from(element.attributes, a => [a.name, a.value]));
  for (const selector of ["path", "g[stroke]"]) {
    const expected = Array.from(original.querySelectorAll(selector), attributes);
    expect(expected.length).toBeGreaterThan(0);
    expect(Array.from(glyph.querySelectorAll(selector), attributes)).toEqual(expected);
  }

  const root = document.createElement("div");
  const variants = ["mark", "lockup", "stage"] as const;
  const app = createApp({ render: () => variants.map(variant => h(BrandLogo, { variant })) });
  app.mount(root);
  try {
    expect(Array.from(root.querySelectorAll("use"), use => use.getAttribute("href")))
      .toEqual(variants.map(() => "/favicon.svg#terminal-cat"));
    expect(Array.from(root.querySelectorAll("[role=img]"), logo => logo.textContent)).toEqual(["", "vibe-git", "vibe-git"]);
  } finally {
    app.unmount();
  }
});
