import { useEffect, useRef, useState } from "react";
import { Download, LoaderCircle, Sun } from "lucide-react";
import type { Minimap } from "@/lib/city/game/minimap";
import type { PlayMode } from "@/lib/city/game/vehicle";
import { cn } from "@/lib/utils";

export type Telemetry = { x: number; z: number; heading: number; speed: number; agl: number; elev: number };

type Props = {
  mode: PlayMode;
  driving: boolean;
  telemetryRef: React.MutableRefObject<Telemetry>;
  minimapRef: React.MutableRefObject<Minimap | null>;
  /** null = iluminación original de la generación */
  hour: number | null;
  onHour: (h: number | null) => void;
  onExportPack: () => Promise<void>;
};

const fmtHour = (h: number) => `${String(Math.floor(h)).padStart(2, "0")}:${String(Math.round((h % 1) * 60)).padStart(2, "0")}`;
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/**
 * HUD de «juego»: minimapa, instrumentos (velocidad, altura, rumbo), hora del día y exportación del
 * paquete para motores. Lee la telemetría por ref y pinta por su cuenta (sin re-render por fotograma).
 */
export function GameHud({ mode, driving, telemetryRef, minimapRef, hour, onHour, onExportPack }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const speedRef = useRef<HTMLSpanElement>(null);
  const altRef = useRef<HTMLSpanElement>(null);
  const hdgRef = useRef<HTMLSpanElement>(null);
  const [showTime, setShowTime] = useState(false);
  const [busy, setBusy] = useState(false);
  const [units, setUnits] = useState<"kmh" | "kt">("kmh");

  useEffect(() => {
    if (!driving) return;
    let raf = 0, last = 0;
    const tick = (t: number) => {
      raf = requestAnimationFrame(tick);
      if (t - last < 66) return; // ~15 fps
      last = t;
      const tel = telemetryRef.current;
      const cv = canvasRef.current;
      const mm = minimapRef.current;
      if (cv && mm) {
        const ctx = cv.getContext("2d");
        if (ctx) mm.draw(ctx, cv.width, tel.x, tel.z, tel.heading, mode === "plane" ? 450 : 200, true);
      }
      const v = units === "kmh" ? tel.speed * 3.6 : tel.speed * 1.9438;
      if (speedRef.current) speedRef.current.textContent = String(Math.round(v));
      if (altRef.current) altRef.current.textContent = String(Math.max(0, Math.round(mode === "plane" ? tel.agl * 3.2808 : tel.agl)));
      if (hdgRef.current) {
        const h = (tel.heading + 360) % 360;
        hdgRef.current.textContent = `${String(Math.round(h)).padStart(3, "0")}° ${COMPASS[Math.round(h / 45) % 8]}`;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [driving, mode, units, telemetryRef, minimapRef]);

  const doExport = async () => {
    setBusy(true);
    try {
      await onExportPack();
    } finally {
      setBusy(false);
    }
  };

  const chip = "pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-surface/95 px-2 py-1.5 text-xs font-medium text-fg shadow-md";

  return (
    <div className="pointer-events-none absolute right-2 top-2 z-20 flex flex-col items-end gap-1.5">
      <div className="flex gap-1.5">
        <button type="button" className={cn(chip, hour != null && "bg-accent text-bg")} onClick={() => setShowTime((v) => !v)} aria-label="Time of day">
          <Sun className="size-3.5" />
          {hour != null ? fmtHour(hour) : "Time"}
        </button>
        <button type="button" className={chip} disabled={busy} onClick={() => void doExport()} aria-label="Export game pack">
          {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
          Game pack
        </button>
      </div>

      {showTime && (
        <div className="pointer-events-auto flex w-52 items-center gap-2 rounded-lg border border-border bg-surface/95 px-2 py-2 text-xs text-fg shadow-md">
          <input
            type="range"
            min={0}
            max={24}
            step={0.25}
            value={hour ?? 15}
            onChange={(e) => onHour(Number(e.target.value))}
            className="h-1 flex-1 accent-[var(--accent,#ffcc33)]"
            aria-label="Hour of day"
          />
          <button type="button" className="rounded px-1.5 py-0.5 hover:bg-surface-2" onClick={() => onHour(null)} title="Original lighting">
            ↺
          </button>
        </div>
      )}

      {driving && (
        <>
          <canvas ref={canvasRef} width={240} height={240} className="size-[120px] rounded-full shadow-lg" />
          <div className="pointer-events-auto flex items-end gap-3 rounded-lg border border-border bg-surface/90 px-3 py-1.5 text-fg shadow-md">
            <button type="button" className="text-left" onClick={() => setUnits((u) => (u === "kmh" ? "kt" : "kmh"))} title="Change units">
              <span ref={speedRef} className="text-xl font-semibold tabular-nums">0</span>
              <span className="ml-1 text-[10px] text-muted">{units === "kmh" ? "km/h" : "kt"}</span>
            </button>
            <div className="text-left">
              <span ref={altRef} className="text-base font-semibold tabular-nums">0</span>
              <span className="ml-1 text-[10px] text-muted">{mode === "plane" ? "ft AGL" : "m"}</span>
            </div>
            <span ref={hdgRef} className="text-xs font-medium tabular-nums text-muted">000° N</span>
          </div>
        </>
      )}
    </div>
  );
}
