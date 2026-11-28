/**
 * Registro de depuración de la generación.
 *  · Captura console.log/info/warn/error/debug, errores no capturados y todas las peticiones fetch (URL, estado, ms).
 *  · Cronometra etapas (timed / timedAsync) y las resume en una tabla.
 *  · buildDebugReport() devuelve el log COMPLETO como texto (entorno, ajustes, estadísticas, etapas, cronología).
 *  · copyText() lo copia al portapapeles (con alternativas para móvil) o lo descarga como .txt si no hay permiso.
 * Los ganchos se instalan una sola vez al importar este módulo en el navegador.
 */

type Level = "log" | "info" | "warn" | "error" | "debug" | "stage" | "net" | "net-error";
type Entry = { t: number; level: Level; msg: string };
type Stage = { label: string; ms: number; at: number };

const MAX_ENTRIES = 20000;
const MAX_MSG = 6000;
const entries: Entry[] = [];
const stages: Stage[] = [];
let dropped = 0;
let sessionT0 = typeof performance !== "undefined" ? performance.now() : 0;
let sessionMeta: Record<string, unknown> = {};
let sessionStartedAt = new Date().toISOString();

function fmt(a: unknown, depth = 0): string {
  if (typeof a === "string") return a;
  if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? "\n" + a.stack : ""}`;
  if (a === undefined) return "undefined";
  if (typeof a === "function") return `[Function ${(a as { name?: string }).name || "anonymous"}]`;
  try {
    const seen = new WeakSet<object>();
    const s = JSON.stringify(
      a,
      (_k, v) => {
        if (typeof v === "bigint") return `${v}n`;
        if (v && typeof v === "object") {
          const o = v as Record<string, unknown>;
          if (o.isObject3D || o.isMaterial || o.isBufferGeometry || o.isTexture) return `[three:${String(o.type ?? o.constructor?.name)}]`;
          if (typeof Node !== "undefined" && v instanceof Node) return `[DOM ${(v as Node).nodeName}]`;
          if (ArrayBuffer.isView(v)) return `[${(v as { constructor: { name: string } }).constructor.name}(${(v as unknown as { length: number }).length})]`;
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      },
      depth ? 0 : 2,
    );
    return s ?? String(a);
  } catch {
    return String(a);
  }
}

function push(level: Level, msg: string) {
  if (entries.length >= MAX_ENTRIES) {
    entries.shift();
    dropped++;
  }
  entries.push({ t: performance.now(), level, msg: msg.length > MAX_MSG ? msg.slice(0, MAX_MSG) + `… [+${msg.length - MAX_MSG} car.]` : msg });
}

/** Registro propio (no pasa por console). */
export const dlog = {
  stage: (msg: string) => push("stage", msg),
  info: (msg: string) => push("info", msg),
  warn: (msg: string) => push("warn", msg),
  error: (msg: unknown) => push("error", fmt(msg)),
};

/** Cronometra una etapa síncrona. */
export function timed<T>(label: string, fn: () => T): T {
  const t0 = performance.now();
  push("stage", `▶ ${label}`);
  try {
    return fn();
  } catch (e) {
    push("error", `✘ ${label}: ${fmt(e)}`);
    throw e;
  } finally {
    const ms = performance.now() - t0;
    stages.push({ label, ms, at: t0 - sessionT0 });
    push("stage", `■ ${label} (${ms.toFixed(0)} ms)`);
  }
}

/** Cronometra una etapa asíncrona. */
export async function timedAsync<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  push("stage", `▶ ${label}`);
  try {
    return await fn();
  } catch (e) {
    push("error", `✘ ${label}: ${fmt(e)}`);
    throw e;
  } finally {
    const ms = performance.now() - t0;
    stages.push({ label, ms, at: t0 - sessionT0 });
    push("stage", `■ ${label} (${ms.toFixed(0)} ms)`);
  }
}

/** Empieza un registro nuevo (al pulsar "Generate city"). */
export function startSession(meta: Record<string, unknown>) {
  entries.length = 0;
  stages.length = 0;
  dropped = 0;
  sessionT0 = performance.now();
  sessionStartedAt = new Date().toISOString();
  sessionMeta = meta;
  push("stage", "=== NUEVA GENERACIÓN ===");
}

function webglInfo(): Record<string, unknown> {
  try {
    const c = document.createElement("canvas");
    const gl = (c.getContext("webgl2") || c.getContext("webgl")) as WebGLRenderingContext | null;
    if (!gl) return { webgl: "no disponible" };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const info = {
      webgl: gl instanceof WebGL2RenderingContext ? "2" : "1",
      vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      maxVertexAttribs: gl.getParameter(gl.MAX_VERTEX_ATTRIBS),
      maxVaryingVectors: gl.getParameter(gl.MAX_VARYING_VECTORS),
    };
    gl.getExtension("WEBGL_lose_context")?.loseContext(); // no dejar contextos abiertos
    return info;
  } catch (e) {
    return { webgl: `error: ${fmt(e)}` };
  }
}

function environment(): Record<string, unknown> {
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean };
  };
  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  return {
    url: location.href,
    userAgent: nav.userAgent,
    platform: nav.platform,
    language: nav.language,
    viewport: `${innerWidth}x${innerHeight} @${devicePixelRatio}x`,
    screen: `${screen.width}x${screen.height}`,
    cpuThreads: nav.hardwareConcurrency,
    deviceMemoryGB: nav.deviceMemory,
    connection: nav.connection ? { type: nav.connection.effectiveType, downlinkMbps: nav.connection.downlink, rttMs: nav.connection.rtt, saveData: nav.connection.saveData } : undefined,
    jsHeapMB: mem ? { used: Math.round(mem.usedJSHeapSize / 1048576), total: Math.round(mem.totalJSHeapSize / 1048576), limit: Math.round(mem.jsHeapSizeLimit / 1048576) } : undefined,
    ...webglInfo(),
  };
}

const pad = (n: number, w = 8) => n.toFixed(0).padStart(w);

/** Log completo como texto. `extra` son secciones adicionales (estado de la app, estadísticas, conteos…). */
export function buildDebugReport(extra: Record<string, unknown> = {}): string {
  const now = performance.now();
  const out: string[] = [];
  const section = (title: string) => out.push("", `==== ${title} ====`);
  out.push("CityGLB · LOG DE DEPURACIÓN");
  out.push(`Generado: ${new Date().toISOString()}`);
  out.push(`Inicio de la generación: ${sessionStartedAt}  (hace ${((now - sessionT0) / 1000).toFixed(1)} s)`);

  section("ENTORNO");
  out.push(JSON.stringify(environment(), null, 2));

  section("AJUSTES DE LA GENERACIÓN");
  out.push(JSON.stringify(sessionMeta, null, 2));

  for (const [title, value] of Object.entries(extra)) {
    section(title.toUpperCase());
    out.push(typeof value === "string" ? value : JSON.stringify(value, (_k, v) => (ArrayBuffer.isView(v) ? `[${(v as unknown as { length: number }).length} valores]` : v), 2));
  }

  section("TIEMPOS POR ETAPA (ms)");
  if (!stages.length) out.push("(sin etapas cronometradas)");
  else {
    const sorted = stages.slice().sort((a, b) => a.at - b.at);
    out.push("inicio(ms)  duración(ms)  etapa");
    for (const s of sorted) out.push(`${pad(s.at)}  ${pad(s.ms, 11)}  ${s.label}`);
    const top = stages.slice().sort((a, b) => b.ms - a.ms).slice(0, 5);
    out.push("", "Más lentas: " + top.map((s) => `${s.label} ${s.ms.toFixed(0)} ms`).join(" · "));
  }

  const nets = entries.filter((e) => e.level === "net" || e.level === "net-error");
  section(`PETICIONES DE RED (${nets.length})`);
  out.push(nets.length ? nets.map((e) => `+${pad(e.t - sessionT0)} ms  ${e.msg}`).join("\n") : "(ninguna)");

  const problems = entries.filter((e) => e.level === "warn" || e.level === "error" || e.level === "net-error");
  section(`ADVERTENCIAS Y ERRORES (${problems.length})`);
  out.push(problems.length ? problems.map((e) => `+${pad(e.t - sessionT0)} ms  [${e.level}] ${e.msg}`).join("\n") : "(ninguno)");

  section(`CRONOLOGÍA COMPLETA (${entries.length} entradas${dropped ? `, ${dropped} antiguas descartadas` : ""})`);
  for (const e of entries) out.push(`+${pad(e.t - sessionT0)} ms  [${e.level}] ${e.msg}`);
  out.push("", "==== FIN ====");
  return out.join("\n");
}

/** Copia al portapapeles; si no se puede, usa el método antiguo; si tampoco, descarga un .txt. */
export async function copyText(text: string): Promise<"clipboard" | "legacy" | "download"> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return "clipboard";
    }
  } catch {
    /* sigue con la alternativa */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (ok) return "legacy";
  } catch {
    /* sigue con la descarga */
  }
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `cityglb-debug-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return "download";
}

// ---- ganchos globales (una sola vez) ----
type DebugWindow = Window & { __cityglbDebugHooks?: boolean };
if (typeof window !== "undefined" && !(window as DebugWindow).__cityglbDebugHooks) {
  (window as DebugWindow).__cityglbDebugHooks = true;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      try {
        push(level, args.map((a) => fmt(a)).join(" "));
      } catch {
        /* nunca romper el log original */
      }
      orig(...args);
    };
  }
  window.addEventListener("error", (ev) => push("error", `Uncaught: ${ev.message} (${ev.filename}:${ev.lineno}:${ev.colno})${ev.error?.stack ? "\n" + ev.error.stack : ""}`));
  window.addEventListener("unhandledrejection", (ev) => push("error", `Unhandled rejection: ${fmt(ev.reason)}`));

  const origFetch = window.fetch.bind(window);
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    let short = url;
    try {
      const u = new URL(url, location.href);
      short = u.host + u.pathname + (u.search ? u.search.slice(0, 120) + (u.search.length > 120 ? "…" : "") : "");
    } catch {
      short = url.slice(0, 200);
    }
    const t0 = performance.now();
    try {
      const res = await origFetch(input, init);
      const len = res.headers.get("content-length");
      push("net", `${res.status} ${method} ${short} ${(performance.now() - t0).toFixed(0)}ms${len ? ` ${(Number(len) / 1024).toFixed(0)}KB` : ""}`);
      return res;
    } catch (e) {
      push("net-error", `FALLÓ ${method} ${short} tras ${(performance.now() - t0).toFixed(0)}ms: ${fmt(e)}`);
      throw e;
    }
  }) as typeof fetch;
}
