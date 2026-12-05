#!/usr/bin/env node
// Un solo comando para saber si el proyecto está sano:  npm run verify
// Pasos rápidos y deterministas; se detiene en el primero que falla.  --fast salta el build.
import { spawnSync } from "node:child_process";

const fast = process.argv.includes("--fast");
const steps = [
  ["tipos (tsc)", "npx", ["tsc", "--noEmit"]],
  ["lint (eslint)", "npx", ["eslint", ".", "--max-warnings", "50"]],
  ["tests del proyecto", "npm", ["run", "test:core", "--silent"]],
  ["tests de datos de ML (python)", "npm", ["run", "test:ml", "--silent"]],
  ["escenas sintéticas (23+ invariantes)", "npm", ["run", "check:scenes", "--silent"]],
  ...(fast ? [] : [["build de producción", "npx", ["vite", "build", "--logLevel", "error"]]]),
];

let failed = 0;
for (const [name, cmd, args] of steps) {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { encoding: "utf8", shell: process.platform === "win32" });
  const ok = r.status === 0;
  console.log(`${ok ? "✔" : "✘"} ${name}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (!ok) {
    process.stdout.write((r.stdout || "").split("\n").slice(-40).join("\n"));
    process.stderr.write((r.stderr || "").split("\n").slice(-40).join("\n"));
    failed++;
    break;
  }
}
console.log(failed ? "\nverify: FALLÓ" : "\nverify: todo en orden");
process.exit(failed ? 1 : 0);
