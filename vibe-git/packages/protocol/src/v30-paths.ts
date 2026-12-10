/** Paths and globs use repository-relative slash notation on the wire. */
export function normalizeOwnershipPath(raw: string) {
  const path = raw.replaceAll("\\", "/");
  if (!path || path.startsWith("/") || /[:\x00-\x1f]/.test(path)) throw Error("需要仓库相对路径");
  const parts = path.split("/").filter((p) => p && p !== ".");
  if (
    parts.some(
      (p) =>
        p === ".." || /[ .]$/.test(p) || /^\.git$/i.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p)
    )
  )
    throw Error("路径包含不安全的组件");
  return parts.join("/") || ".";
}

export function ownsPath(raw: string, patterns: readonly string[]) {
  const { matchesGlob } = process.getBuiltinModule("node:path");
  const key = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const path = key(normalizeOwnershipPath(raw));
  return patterns.some((rawPattern) => {
    const pattern = key(normalizeOwnershipPath(rawPattern));
    return pattern === "." || path === pattern || path.startsWith(pattern + "/") || matchesGlob(path, pattern);
  });
}

export function checkPathOwnership(
  root: string,
  changed: string[],
  owned: string[],
  excluded: string[],
  onResolvedViolation?: (path: string, target: string | null) => void
) {
  // The wire schemas also ship to browsers. Load Node built-ins only on the checkout that owns the files.
  const { lstatSync, realpathSync } = process.getBuiltinModule("node:fs");
  const { isAbsolute, join, relative } = process.getBuiltinModule("node:path");
  const base = realpathSync(root);
  [...owned, ...excluded].forEach(normalizeOwnershipPath);
  const allowed = (path: string) => ownsPath(path, owned) && !ownsPath(path, excluded);
  return changed.filter((raw) => {
    const violation = (target: string | null) => {
      onResolvedViolation?.(raw, target);
      return true;
    };
    try {
      const path = normalizeOwnershipPath(raw);
      const lexicalViolation = !allowed(path);
      // Resolve every existing ancestor, including directory junctions. Missing leaves cover deletions.
      let target = base;
      for (const part of path.split("/")) {
        target = join(target, part);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (stat) target = realpathSync(target);
        const rel = relative(base, target);
        if (isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..") return violation(null);
      }
      const physical = normalizeOwnershipPath(relative(base, target));
      if (!allowed(physical) && physical !== path) return violation(physical);
      return lexicalViolation;
    } catch {
      return violation(null);
    }
  });
}
