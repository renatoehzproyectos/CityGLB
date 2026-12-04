// Empaqueta y ejecuta src/lib/city/scene/scene-checks.ts (usa esbuild, que ya viene con vite).
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const out = join(mkdtempSync(join(tmpdir(), "scene-checks-")), "run.mjs");
await build({
  entryPoints: ["src/lib/city/scene/scene-checks.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: out,
  logLevel: "error",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const r = spawnSync(process.execPath, [out], { stdio: "inherit" });
process.exit(r.status ?? 1);
