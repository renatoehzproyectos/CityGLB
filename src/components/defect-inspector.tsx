import { useMemo, useState } from "react";
import { Bug, Camera, Crosshair, Copy, ChevronRight, ScanEye, Shuffle, X } from "lucide-react";
import { toast } from "sonner";
import { DEFECT_INFO, defectReportLines, defectTotals, type Defect, type DefectType } from "@/lib/city/scene/defect-scan";
import type { Inspector3D } from "@/lib/city/scene/inspector-3d";
import { cn } from "@/lib/utils";

type Props = { getInspector: () => Inspector3D | null };

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

/** Panel del inspector: escanea, muestra balizas por tipo, salta de defecto en defecto y marca a mano con la mira. */
export function DefectInspector({ getInspector }: Props) {
  const [open, setOpen] = useState(false);
  const [defects, setDefects] = useState<Defect[]>([]);
  const [manual, setManual] = useState<Defect[]>([]);
  const [shown, setShown] = useState<Set<DefectType>>(new Set());
  const [cursor, setCursor] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [sheetIdx, setSheetIdx] = useState(0);

  const all = useMemo(() => defects.concat(manual), [defects, manual]);
  const totals = useMemo(() => {
    const t = { ...defectTotals(defects) };
    if (manual.length) t.manual = manual.length;
    return t;
  }, [defects, manual]);

  const refresh = (types: Set<DefectType>, list = all) => getInspector()?.show(list.filter((d) => types.has(d.type)));

  const run = () => {
    const ins = getInspector();
    if (!ins) return;
    setBusy(true);
    setTimeout(() => {
      const d = ins.scan();
      setDefects(d);
      const types = new Set<DefectType>(d.filter((x) => x.sev >= 2).map((x) => x.type));
      for (const m of manual) types.add(m.type);
      setShown(types);
      refresh(types, d.concat(manual));
      setBusy(false);
      toast.success(`Inspector: ${Object.values(defectTotals(d)).reduce((a, b) => a + (b ?? 0), 0)} defectos`);
    }, 30);
  };

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next && !defects.length) run();
    if (!next) getInspector()?.show([]);
    else refresh(shown);
  };

  const toggleType = (t: DefectType) => {
    const s = new Set(shown);
    if (s.has(t)) s.delete(t); else s.add(t);
    setShown(s);
    refresh(s);
  };

  const next = (t: DefectType) => {
    const list = all.filter((d) => d.type === t);
    if (!list.length) return;
    const i = ((cursor[t] ?? -1) + 1) % list.length;
    setCursor({ ...cursor, [t]: i });
    getInspector()?.flyTo(list[i]);
    toast(`${DEFECT_INFO[t].label} ${i + 1}/${list.length}: ${list[i].detail}`, { duration: 3500 });
  };

  const mark = () => {
    const d = getInspector()?.markCenter();
    if (!d) { toast.warning("La mira no apunta a ningún objeto."); return; }
    const note = typeof window !== "undefined" ? window.prompt("¿Qué defecto ves aquí? (opcional, ej: «paño gris sobre el asfalto»)") : null;
    if (note) d.detail = `NOTA: ${note} · ${d.detail}`;
    const m = manual.concat(d);
    setManual(m);
    const s = new Set(shown).add("manual");
    setShown(s);
    getInspector()?.show(defects.concat(m).filter((x) => s.has(x.type)));
    toast.success(`Marcado #${m.length} en ${d.x.toFixed(0)}, ${d.z.toFixed(0)}`);
  };

  const PER_SHEET = 5;
  const download = (blob: Blob, name: string) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };
  const sheet = async (list: Defect[], title: string, file: string) => {
    const ins = getInspector();
    if (!ins || !list.length) { toast.warning("No hay nada que fotografiar."); return; }
    setBusy(true);
    toast("Fotografiando… no muevas el visor", { duration: 2500 });
    try {
      const b = await ins.captureSheet(list, title);
      if (b) { download(b, file); toast.success(`Hoja lista (${list.length} lugares): súbela al chat`); }
      else toast.error("No se pudo capturar (¿visor visible?).");
    } finally { setBusy(false); }
  };
  /** defectos intercalados por tipo (uno de cada tipo por vuelta), los graves primero; mis marcas van primero */
  const pool = useMemo(() => {
    const groups = new Map<DefectType, Defect[]>();
    for (const d of defects.filter((x) => x.sev >= 2)) (groups.get(d.type) ?? groups.set(d.type, []).get(d.type)!).push(d);
    const lists = [...groups.values()].map((l) => l.sort((a, b) => b.sev - a.sev).slice(0, 6)); // máx. 6 por tipo: hojas variadas
    const out: Defect[] = [...manual];
    for (const t of ["calzada-sin-superficie", "calzada-tapada"] as DefectType[]) { const l = groups.get(t); if (l) { out.push(...l.slice(0, 5)); groups.delete(t); lists.length = 0; for (const g of groups.values()) lists.push(g.sort((a, b) => b.sev - a.sev).slice(0, 6)); } }
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
    return out;
  }, [defects, manual]);
  const sheets = Math.max(1, Math.ceil(pool.length / PER_SHEET));
  const takeSheet = () => {
    const i = sheetIdx % sheets;
    void sheet(pool.slice(i * PER_SHEET, (i + 1) * PER_SHEET), `CityGLB · hoja de defectos ${i + 1}/${sheets} (izq: a pie de calle · der: cenital · cruz amarilla = punto)`, `cityglb-hoja-${i + 1}.jpg`);
    setSheetIdx(i + 1);
  };
  const verify = async () => {
    const ins = getInspector();
    if (!ins) return;
    setBusy(true);
    toast("Midiendo en la GPU si las calles se ven… (unos segundos)", { duration: 3000 });
    try {
      const found = await ins.auditRoadVisibility(300, (d, t) => toast.message(`Verificando calles ${d}/${t}`, { id: "roadaudit", duration: 1500 }));
      const next = defects.concat(found);
      setDefects(next);
      const types = new Set(shown);
      for (const f of found) types.add(f.type);
      setShown(types);
      getInspector()?.show(next.concat(manual).filter((d) => types.has(d.type)));
      toast[found.length ? "warning" : "success"](found.length ? `${found.length} puntos de calle NO se ven (de 300 medidos). Pulsa Hoja para verlos.` : "Las 300 muestras de calle se ven correctamente.", { duration: 6000 });
    } finally { setBusy(false); }
  };
  const takeSweep = () => {
    const l = getInspector()?.randomRoadPoints(PER_SHEET) ?? [];
    void sheet(l, "CityGLB · barrido aleatorio de calles (izq: a pie de calle · der: cenital)", `cityglb-barrido-${Date.now() % 100000}.jpg`);
  };

  const copy = async () => {
    const ins = getInspector();
    const lines = ["CityGLB · INFORME DEL INSPECTOR DE DEFECTOS", ...defectReportLines(all, ins?.camera())];
    const text = lines.join("\n");
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Informe copiado (${all.length} defectos)`);
    } catch {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
      a.download = "cityglb-defectos.txt";
      a.click();
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={toggleOpen}
        className="pointer-events-auto absolute bottom-3 left-3 z-20 flex items-center gap-1.5 rounded-full border border-border bg-surface/90 px-3 py-1.5 text-xs text-fg shadow-lg backdrop-blur"
      >
        <Bug className="size-3.5" /> Inspector
      </button>
      {open && (
        <>
          <div className="pointer-events-none absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 text-white/80 mix-blend-difference">
            <Crosshair className="size-7" strokeWidth={1.2} />
          </div>
          <div className="pointer-events-auto absolute bottom-12 left-3 z-20 max-h-[60%] w-[min(92%,330px)] overflow-y-auto rounded-xl border border-border bg-surface/95 p-3 text-xs shadow-2xl backdrop-blur">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-display text-sm">Inspector de defectos</span>
              <button type="button" onClick={toggleOpen} aria-label="Cerrar"><X className="size-4 text-muted" /></button>
            </div>
            <p className="mb-2 text-[11px] text-subtle">Toca un tipo para saltar al siguiente. El interruptor muestra/oculta sus balizas.</p>
            <div className="space-y-1">
              {(Object.keys(DEFECT_INFO) as DefectType[]).filter((t) => totals[t]).map((t) => (
                <div key={t} className="flex items-center gap-2">
                  <button type="button" onClick={() => toggleType(t)} aria-label="mostrar balizas"
                    className={cn("size-4 shrink-0 rounded-full border", shown.has(t) ? "" : "opacity-30")}
                    style={{ background: hex(DEFECT_INFO[t].color), borderColor: hex(DEFECT_INFO[t].color) }} />
                  <button type="button" onClick={() => next(t)} className="flex min-w-0 flex-1 items-center justify-between rounded-md px-2 py-1 text-left hover:bg-surface-2" title={DEFECT_INFO[t].hint}>
                    <span className="truncate">{DEFECT_INFO[t].label}</span>
                    <span className="flex items-center gap-1 font-mono text-muted">{totals[t]}<ChevronRight className="size-3" /></span>
                  </button>
                </div>
              ))}
              {!all.length && !busy && <p className="text-muted">Sin defectos detectados.</p>}
              {busy && <p className="text-muted">Escaneando…</p>}
            </div>
            <div className="mt-3 grid grid-cols-3 gap-1.5">
              <button type="button" onClick={run} className="rounded-md border border-border px-2 py-1.5 hover:bg-surface-2">Reescanear</button>
              <button type="button" onClick={mark} className="flex items-center justify-center gap-1 rounded-md border border-border px-2 py-1.5 hover:bg-surface-2"><Crosshair className="size-3" />Marcar</button>
              <button type="button" onClick={() => void copy()} className="flex items-center justify-center gap-1 rounded-md border border-border px-2 py-1.5 hover:bg-surface-2"><Copy className="size-3" />Informe</button>
            </div>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              <button type="button" disabled={busy || !pool.length} onClick={takeSheet} className="flex items-center justify-center gap-1 rounded-md border border-primary/50 px-2 py-1.5 hover:bg-surface-2 disabled:opacity-40"><Camera className="size-3" />Hoja {((sheetIdx % sheets) + 1)}/{sheets}</button>
              <button type="button" disabled={busy} onClick={() => void verify()} className="col-span-2 flex items-center justify-center gap-1 rounded-md border border-primary/50 px-2 py-1.5 hover:bg-surface-2 disabled:opacity-40"><ScanEye className="size-3" />Verificar que las calles se ven (GPU)</button>
              <button type="button" disabled={busy} onClick={takeSweep} className="flex items-center justify-center gap-1 rounded-md border border-border px-2 py-1.5 hover:bg-surface-2 disabled:opacity-40"><Shuffle className="size-3" />Barrido</button>
            </div>
            <p className="mt-2 text-[10px] text-subtle">«Hoja» descarga UNA imagen con fotos de los defectos (desde la calle y desde arriba). «Barrido» fotografía calles al azar. Sube la imagen al chat para que yo la vea.</p>
            <p className="mt-2 text-[10px] text-subtle">«Marcar» guarda lo que hay bajo la mira (objeto, calle y suelo). Pega el informe aquí para analizarlo.</p>
          </div>
        </>
      )}
    </>
  );
}
