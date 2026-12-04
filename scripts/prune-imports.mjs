#!/usr/bin/env node
// Quita imports sin uso usando los diagnósticos de tsc (TS6133/6192/6196).
// Uso: node scripts/prune-imports.mjs [archivo-o-prefijo ...]   (sin args: todo src/)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const filters = process.argv.slice(2);
const r = spawnSync("npx", ["tsc", "--noEmit", "--noUnusedLocals", "--pretty", "false"], { encoding: "utf8" });
const byFile = new Map();
for (const line of (r.stdout + r.stderr).split("\n")) {
  const m = line.match(/^(.+?)\((\d+),(\d+)\): error (TS6133|TS6192|TS6196): (.*)$/);
  if (!m) continue;
  const [, file, ln, col, code] = m;
  if (filters.length && !filters.some((f) => file.startsWith(f))) continue;
  if (!byFile.has(file)) byFile.set(file, []);
  byFile.get(file).push({ ln: +ln - 1, col: +col - 1, code });
}
let removed = 0;
for (const [file, errs] of byFile) {
  const lines = readFileSync(file, "utf8").split("\n");
  errs.sort((a, b) => b.ln - a.ln || b.col - a.col);
  for (const e of errs) {
    const text = lines[e.ln];
    if (!/^\s*import\b/.test(text)) continue; // solo imports de una línea
    if (e.code === "TS6192") { lines[e.ln] = null; removed++; continue; }
    const m = text.match(/^(\s*import\s+(?:type\s+)?)(?:(\w+)\s*,\s*)?\{([^}]*)\}(.*)$/);
    if (!m) continue;
    const name = text.slice(e.col).match(/^(?:type\s+)?(\w+)/)?.[1];
    const items = m[3].split(",").map((s) => s.trim()).filter(Boolean);
    const keep = items.filter((it) => it.replace(/^type\s+/, "").split(/\s+as\s+/).pop() !== name);
    if (keep.length === items.length) continue;
    removed++;
    lines[e.ln] = keep.length || m[2] ? `${m[1]}${m[2] ? m[2] + (keep.length ? ", " : "") : ""}${keep.length ? `{ ${keep.join(", ")} }` : ""}${m[4]}` : null;
  }
  writeFileSync(file, lines.filter((l) => l !== null).join("\n"));
}
console.log(`prune-imports: ${removed} import(s) limpiados en ${byFile.size} archivo(s)`);
