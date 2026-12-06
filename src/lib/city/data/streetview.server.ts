/** Solo servidor: la clave GOOGLESV_KEY nunca llega al navegador. */
const META = "https://maps.googleapis.com/maps/api/streetview/metadata";
const IMG = "https://maps.googleapis.com/maps/api/streetview";

export type ShotRequest = { id: number; lat: number; lon: number; tlat: number; tlon: number };
export type ShotResult =
  | { ok: true; shots: { id: number; data: string; dist: number }[]; denied?: string }
  | { ok: false; reason: "not_configured" | "failed"; message: string };

const key = () => process.env.GOOGLESV_KEY?.trim() || "";
const rad = (d: number) => (d * Math.PI) / 180;

/** Distancia (m) y rumbo (° horarios desde el norte) de a → b. */
function dirTo(aLat: number, aLon: number, bLat: number, bLon: number): { dist: number; heading: number } {
  const dy = (bLat - aLat) * 111320;
  const dx = (bLon - aLon) * 111320 * Math.cos(rad(aLat));
  return { dist: Math.hypot(dx, dy), heading: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 };
}

async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/**
 * Para cada fachada: consulta GRATIS la metadata (¿hay panorama exterior de Google cerca?) y solo si existe
 * pide la foto (de pago) mirando hacia la fachada. Sin cobertura = sin coste.
 */
export async function fetchFacadeShots(reqs: ShotRequest[]): Promise<ShotResult> {
  const k = key();
  if (!k) return { ok: false, reason: "not_configured", message: "GOOGLESV_KEY no está definida en el servidor." };
  let denied: string | undefined;
  const got = await pool(reqs, 10, async (r) => {
    try {
      const mu = new URL(META);
      mu.searchParams.set("location", `${r.lat},${r.lon}`);
      mu.searchParams.set("radius", "30");
      mu.searchParams.set("source", "outdoor");
      mu.searchParams.set("key", k);
      const m = (await (await fetch(mu, { signal: AbortSignal.timeout(10_000) })).json()) as {
        status?: string; pano_id?: string; location?: { lat: number; lng: number }; copyright?: string; error_message?: string;
      };
      if (m.status === "REQUEST_DENIED" || m.status === "OVER_QUERY_LIMIT") { denied ??= m.error_message || m.status; return null; }
      if (m.status !== "OK" || !m.pano_id || !m.location) return null;
      if (m.copyright && !/google/i.test(m.copyright)) return null; // solo cobertura oficial
      const { dist, heading } = dirTo(m.location.lat, m.location.lng, r.tlat, r.tlon);
      if (dist < 5 || dist > 45) return null;
      const iu = new URL(IMG);
      iu.searchParams.set("size", "400x250");
      iu.searchParams.set("pano", m.pano_id);
      iu.searchParams.set("heading", String(Math.round(heading)));
      iu.searchParams.set("pitch", "15");
      iu.searchParams.set("fov", "70");
      iu.searchParams.set("source", "outdoor");
      iu.searchParams.set("return_error_code", "true");
      iu.searchParams.set("key", k);
      const res = await fetch(iu, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      return { id: r.id, dist: Math.round(dist * 10) / 10, data: Buffer.from(await res.arrayBuffer()).toString("base64") };
    } catch {
      return null;
    }
  });
  return { ok: true, shots: got.filter((x): x is { id: number; data: string; dist: number } => x !== null), denied };
}
