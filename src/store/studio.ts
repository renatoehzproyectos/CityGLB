import { dlog, startSession, timedAsync } from "@/lib/debug-log";
import { create } from "zustand";
import { fetchOvertureLayerFn } from "@/lib/city/data/fetch-overture";
import { bboxFromCenter, bboxSizeMeters, formatSpan, normalizeBBox, validateBBox } from "@/lib/city/core/geo";
import { cfg } from "@/lib/city/core/config";
import { DEFAULT_PRESET } from "@/lib/city/core/presets";
import type { RealisticOptions } from "@/lib/city/scene/build-scene";
import type { BBox, CityData, CityStats, PlaceHit, StudioStatus } from "@/lib/city/core/types";
import { searchPlaces, fetchCity } from "@/lib/city/data/fetch-city";
import { getCityAssets } from "@/lib/city/data/prefetch";
import { fetchCityTiled } from "@/lib/city/data/tiles";
import { fetchLandLayersFn } from "@/lib/city/data/fetch-overture";
import { attachLandData } from "@/lib/city/data/land-data";
import { enrichFacadesWithStreetView } from "@/lib/city/data/streetview-enrich";
import { toast } from "sonner";

type Layers = {
  buildings: boolean;
  terrain: boolean;
  water: boolean;
  vegetation: boolean;
};

type StudioState = {
  bbox: BBox;
  boxSizeM: number;
  placeName: string;
  drawMode: boolean;
  focusSerial: number;
  view: "map" | "model";
  status: StudioStatus;
  error: string | null;
  city: CityData | null;
  stats: CityStats | null;
  layers: Layers;
  /** Drape free Esri World Imagery on the terrain (no API key). */
  satellite: boolean;
  /** Color real de fachadas desde Google Street View (de pago, clave GOOGLESV_KEY en el servidor). */
  streetView: boolean;
  setStreetView: (on: boolean) => void;
  /** Modo realista: satélite HD y cielo. */
  realistic: RealisticOptions;
  setRealistic: (partial: Partial<RealisticOptions>) => void;
  /** Activa todo el modo realista (y satélite). */
  setRealisticMode: (on: boolean) => void;
  searchQuery: string;
  searchResults: PlaceHit[];
  searching: boolean;
  /** 0–100 overall generation progress. */
  progress: number;
  /** Human-readable label for the current stage. */
  progressLabel: string;
  setBbox: (bbox: BBox, placeName?: string) => void;
  setBoxSizeM: (sizeM: number) => void;
  setDrawMode: (on: boolean) => void;
  setView: (view: "map" | "model") => void;
  setLayers: (partial: Partial<Layers>) => void;
  setSatellite: (on: boolean) => void;
  setSearchQuery: (q: string) => void;
  runSearch: () => Promise<void>;
  applyPlace: (place: PlaceHit) => void;
  generate: () => Promise<void>;
  setReady: (stats: CityStats) => void;
  setMeshError: (message: string) => void;
  /** Drive meshing-phase progress from build-scene (fraction 0–1 within meshing). */
  setMeshProgress: (fraction: number, label: string) => void;
};

const REALISTIC_OFF: RealisticOptions = { hdSatellite: false, atmosphere: false };
const REALISTIC_ON: RealisticOptions = { hdSatellite: true, atmosphere: true };

function spanOf(bbox: BBox): number {
  const { width, depth } = bboxSizeMeters(bbox);
  return Math.max(width, depth);
}

export const useStudio = create<StudioState>((set, get) => ({
  bbox: DEFAULT_PRESET.bbox,
  boxSizeM: Math.round(spanOf(DEFAULT_PRESET.bbox)),
  placeName: `${DEFAULT_PRESET.name}, ${DEFAULT_PRESET.city}`,
  drawMode: false,
  focusSerial: 1,
  view: "map",
  status: "idle",
  error: null,
  city: null,
  stats: null,
  layers: { buildings: true, terrain: true, water: true, vegetation: true },
  satellite: true,
  streetView: false,
  setStreetView: (on) => set({ streetView: on }),
  realistic: REALISTIC_ON,
  setRealistic: (partial) => set((s) => ({ realistic: { ...s.realistic, ...partial } })),
  setRealisticMode: (on) =>
    set((s) => ({
      realistic: on ? REALISTIC_ON : REALISTIC_OFF,
      satellite: on ? true : s.satellite,
    })),
  searchQuery: "",
  searchResults: [],
  searching: false,
  progress: 0,
  progressLabel: "",

  setBbox: (bbox, placeName) => {
    const next = normalizeBBox(bbox);
    set((s) => ({
      bbox: next,
      boxSizeM: Math.round(spanOf(next)),
      placeName: placeName ?? s.placeName,
      focusSerial: s.focusSerial + 1,
      view: "map",
      error: null,
    }));
  },

  setBoxSizeM: (sizeM) => {
    const size = Math.max(cfg.MIN_SPAN_M, Math.min(cfg.MAX_SPAN_M, sizeM));
    const { lon, lat } = {
      lon: (get().bbox.minLon + get().bbox.maxLon) / 2,
      lat: (get().bbox.minLat + get().bbox.maxLat) / 2,
    };
    const next = bboxFromCenter(lon, lat, size);
    set((s) => ({
      bbox: next,
      boxSizeM: Math.round(size),
      focusSerial: s.focusSerial + 1,
      view: "map",
      error: null,
    }));
  },

  setDrawMode: (on) => set({ drawMode: on }),
  setView: (view) => set({ view }),
  setLayers: (partial) => set((s) => ({ layers: { ...s.layers, ...partial } })),
  setSatellite: (on) => set({ satellite: on }),
  setSearchQuery: (q) => set({ searchQuery: q }),

  runSearch: async () => {
    const q = get().searchQuery.trim();
    if (q.length < 2) {
      set({ searchResults: [], searching: false });
      return;
    }
    set({ searching: true });
    try {
      // TanStack server fn expects `{ data: … }` payload (same as fetchOvertureCityFn).
      const results = await searchPlaces({ data: { q } });
      set({ searchResults: results ?? [], searching: false });
    } catch (e) {
      console.warn("Place search failed", e);
      set({ searchResults: [], searching: false });
    }
  },

  applyPlace: (place) => {
    set((s) => {
      const next = normalizeBBox(place.bbox);
      return {
        bbox: next,
        boxSizeM: Math.round(spanOf(next)),
        placeName: place.label,
        searchResults: [],
        searchQuery: place.label,
        drawMode: false,
        focusSerial: s.focusSerial + 1,
        view: "map",
        error: null,
      };
    });
  },

  generate: async () => {
    const { bbox, placeName } = get();
    const box = normalizeBBox(bbox);
    const err = validateBBox(box);
    if (err) {
      set({ status: "error", error: err, progress: 0, progressLabel: "" });
      return;
    }
    {
      const st0 = get();
      startSession({
        placeName,
        bbox: box,
        boxSizeM: st0.boxSizeM,
        layers: st0.layers,
        satellite: st0.satellite,
        streetView: st0.streetView,
        realistic: st0.realistic,
      });
    }
    set({
      status: "fetching",
      error: null,
      city: null,
      stats: null,
      progress: 2,
      progressLabel: "Preparing Overture query…",
    });

    const base = {
      minLon: box.minLon,
      minLat: box.minLat,
      maxLon: box.maxLon,
      maxLat: box.maxLat,
      placeName,
    };

    try {
      // Arranca YA las descargas que solo dependen del bbox (elevación, satélite, texturas)
      // para que viajen mientras el servidor lee Overture.
      {
        const st = get();
        void getCityAssets(box, {
          satellite: st.satellite,
          hdSatellite: st.realistic.hdSatellite,
          flatTerrain: false,
        });
      }
      // Todo lo que solo depende del bbox arranca YA, en paralelo con Overture: agua/árboles.
      const landP = timedAsync<Awaited<ReturnType<typeof fetchLandLayersFn>>>("Capas de terreno (agua, árboles, calles)", () => fetchLandLayersFn({
        data: { minLon: box.minLon, minLat: box.minLat, maxLon: box.maxLon, maxLat: box.maxLat },
      })).catch((e) => {
        console.warn("[generate] agua/árboles no disponibles", e);
        return null;
      });

      // Calienta los chunks pesados del visor (three, escena, export) mientras se espera a la red:
      // así no se descargan/parsean DESPUÉS de tener los datos (antes costaba ~1-2 s sin registrar).
      void Promise.all([
        import("three"),
        import("three/addons/controls/OrbitControls.js"),
        import("@/lib/city/scene/build-scene"),
        import("@/lib/city/export/export-glb"),
      ]).catch(() => {});

      // Una sola petición: el servidor consulta edificios, calles y agua en paralelo.
      set({ progress: 8, progressLabel: "Loading buildings…" });
      const { width, depth } = bboxSizeMeters(box);
      let data = await timedAsync("Overture: edificios (teselas)", () => fetchCityTiled(
        (tile) =>
          fetchOvertureLayerFn({
            data: { ...base, layer: "tile", tile },
          }) as Promise<CityData>,
        Math.max(width, depth),
        (done, total) =>
          set({
            progress: 8 + Math.round((done / total) * 32),
            progressLabel: `Loading city tiles ${done}/${total}…`,
          }),
        6,
      ));
      const overtureBuildings = data?.buildings?.length ?? 0;
      dlog.info(`Overture: ${overtureBuildings} edificios, extent ${JSON.stringify(data?.extent)}`);

      // Respaldo: si Overture no dio edificios, probar OpenStreetMap (Overpass).
      if (!data?.buildings?.length) {
        console.warn(`[generate] Overture devolvió ${overtureBuildings} edificios; probando OSM/Overpass`);
        set({ progress: 42, progressLabel: "Overture sin edificios; probando OpenStreetMap…" });
        try {
          const osm = (await fetchCity({
            data: { ...base },
          })) as CityData;
          if (osm?.buildings?.length) data = osm;
        } catch (e) {
          console.warn("[generate] Overpass también falló", e);
        }
      }
      if (!data?.buildings?.length) {
        throw new Error(
          "No se encontraron edificios en esta zona (Overture y OpenStreetMap devolvieron 0). " +
            "Prueba una zona más pequeña o revisa los logs del servidor ([overture] files ok/failed).",
        );
      }

      if (!data || !data.extent) {
        throw new Error("No map data returned for this area.");
      }
      // Agua/árboles (ya descargados en paralelo).
      set({ progress: 40, progressLabel: "Terreno, agua y vegetación…" });
      // Street View (lo más lento) corre EN PARALELO con la descarga de agua/árboles/calles.
      const svP = (async () => {
        if (!get().streetView) return;
        set({ progress: 42, progressLabel: "Fachadas desde Street View…" });
        try {
          const res = await timedAsync("Street View: color de fachadas", () =>
            enrichFacadesWithStreetView(data, (d, t) => set({ progressLabel: `Fachadas desde Street View ${d}/${t}…` })),
          );
          dlog.info(`Street View: ${JSON.stringify(res)}`);
          if (res.photos > 0) toast.success(`Street View: ${res.photos} fotos · ${res.applied} fachadas, ${res.materials} materiales, ${res.heights} alturas`);
          if (res.notConfigured) toast.warning("Street View: falta GOOGLESV_KEY en el servidor. Se usan los colores estándar.");
          else if (res.warning && res.applied === 0) toast.warning(`Street View: ${res.warning}`);
        } catch (e) {
          console.warn("[generate] Street View falló", e);
          toast.warning("Street View falló; se usan los colores estándar.");
        }
      })();
      await Promise.all([
        landP.then((land) => {
          if (land) attachLandData(data, land);
        }),
        svP,
      ]);
      dlog.info(
        `Datos listos: ${data.buildings.length} edificios, ${data.roads?.length ?? 0} vías ` +
          `(${data.roads?.filter((r) => r.bridge).length ?? 0} puente, ${data.roads?.filter((r) => r.tunnel).length ?? 0} túnel), ` +
          `${data.water?.length ?? 0} aguas, ${data.osmTrees?.length ?? 0} árboles OSM`,
      );
      dlog.stage("→ datos entregados al visor (empieza la escena 3D)");
      set({
        city: data,
        status: "meshing",
        view: "model",
        progress: 45,
        progressLabel: "Building 3D scene…",
      });
    } catch (e) {
      dlog.error(e);
      set({
        status: "error",
        error: e instanceof Error && e.message ? e.message : typeof e === "string" && e ? e : "Could not fetch map data.",
        view: "map",
        progress: 0,
        progressLabel: "",
      });
    }
  },

  setReady: (stats) => {
    dlog.info(`LISTO: ${JSON.stringify(stats)}`);
    set({ status: "ready", stats, error: null, progress: 100, progressLabel: "Done" });
  },

  setMeshError: (message) => {
    dlog.error(`Error al construir la escena 3D: ${message}`);
    set({ status: "error", error: message, progress: 0, progressLabel: "" });
  },

  setMeshProgress: (fraction, label) => {
    // Meshing occupies 45% → 99%. Clamp so we never hit 100 before setReady.
    const pct = 45 + Math.max(0, Math.min(1, fraction)) * 54;
    set({ progress: pct, progressLabel: label });
  },
}));

export function currentSpanLabel(bbox: BBox): string {
  const { width, depth } = bboxSizeMeters(bbox);
  return `${formatSpan(width)} × ${formatSpan(depth)}`;
}
