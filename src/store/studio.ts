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
import { createTileAiEnricher } from "@/lib/city/ai/ai-enrich";
import { fetchLandLayersFn } from "@/lib/city/data/fetch-overture";
import { attachLandData } from "@/lib/city/data/land-data";
import { createTileStreetEnricher, prefetchStreetList } from "@/lib/city/ai/street-enrich";
import { loadFacadeNet } from "@/lib/city/ai/facade-net";
import { loadBuildingNet } from "@/lib/city/ai/building-net";
import { enrichRoadsWithAI } from "@/lib/city/ai/road-enrich";
import { loadRoadNet } from "@/lib/city/ai/road-net";
import { enrichVegetationWithAI } from "@/lib/city/ai/veg-enrich";
import { loadVegNet } from "@/lib/city/ai/veg-net";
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
  /** Modelo propio (ONNX): altura, techo y material de edificios desde la imagen aérea. */
  aiBuildings: boolean;
  setAiBuildings: (on: boolean) => void;
  /** Modelo propio (ONNX): corrige ancho y posición de las vías con la imagen aérea. */
  aiRoads: boolean;
  setAiRoads: (on: boolean) => void;
  /** Modelo propio (ONNX): árboles (posición, radio, altura) y césped desde la imagen aérea. */
  aiVegetation: boolean;
  setAiVegetation: (on: boolean) => void;
  /** Color real de fachadas desde fotos de calle (Mapillary). */
  streetColors: boolean;
  setStreetColors: (on: boolean) => void;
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
  aiBuildings: true,
  setAiBuildings: (on) => set({ aiBuildings: on }),
  aiRoads: true,
  setAiRoads: (on) => set({ aiRoads: on }),
  aiVegetation: true,
  setAiVegetation: (on) => set({ aiVegetation: on }),
  streetColors: true,
  setStreetColors: (on) => set({ streetColors: on }),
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
        streetColors: st0.streetColors,
        aiBuildings: st0.aiBuildings,
        aiRoads: st0.aiRoads,
        aiVegetation: st0.aiVegetation,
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
      // Todo lo que solo depende del bbox o de los modelos arranca YA, en paralelo con Overture:
      // agua/árboles, lista de fotos de calle y descarga + inicialización de los modelos ONNX.
      const landP = timedAsync<Awaited<ReturnType<typeof fetchLandLayersFn>>>("Capas de terreno (agua, árboles, calles)", () => fetchLandLayersFn({
        data: { minLon: box.minLon, minLat: box.minLat, maxLon: box.maxLon, maxLat: box.maxLat },
      })).catch((e) => {
        console.warn("[generate] agua/árboles no disponibles", e);
        return null;
      });
      const streetListP = get().streetColors ? prefetchStreetList(box) : undefined;
      if (get().streetColors) void loadFacadeNet();
      if (get().aiBuildings) void loadBuildingNet();
      if (get().aiRoads) void loadRoadNet();
      if (get().aiVegetation) void loadVegNet();

      // Calienta los chunks pesados del visor (three, escena, export) mientras se espera a la red:
      // así no se descargan/parsean DESPUÉS de tener los datos (antes costaba ~1-2 s sin registrar).
      void Promise.all([
        import("three"),
        import("three/addons/controls/OrbitControls.js"),
        import("@/lib/city/scene/build-scene"),
        import("@/lib/city/export/export-glb"),
      ]).catch(() => {});

      // IA y fotos de calle en PIPELINE: cada tesela se analiza en cuanto llega del servidor, mientras
      // las demás siguen en vuelo. Al final solo queda la «cola»: top-up de edificios no cubiertos.
      const wantAI = get().aiBuildings;
      const wantStreet = get().streetColors;
      const aiP = wantAI
        ? (async () => {
            try {
              const st = get();
              const sat = await getCityAssets(box, {
                satellite: true,
                hdSatellite: st.satellite && st.realistic.hdSatellite,
                flatTerrain: false,
              }).sat;
              if (!sat) {
                toast.warning("IA propia: no se pudo descargar la imagen aérea. Se usan los datos estándar.");
                return null;
              }
              return createTileAiEnricher(sat);
            } catch (e) {
              console.warn("[generate] IA de edificios no pudo arrancar", e);
              return null;
            }
          })()
        : null;
      const streetE = wantStreet && streetListP ? createTileStreetEnricher(streetListP) : null;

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
        {
          onTile: (part, { total }) => {
            streetE?.addTile(part, total);
            void aiP?.then((e) => e?.addTile(part, total));
          },
        },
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
      // Agua/árboles (ya descargados en paralelo) + la COLA de la calle y la IA (lo que no se pudo
      // hacer mientras llegaban las teselas). Son independientes entre sí.
      const landDone = landP.then((land) => {
        if (land) attachLandData(data, land);
      });
      set({ progress: 40, progressLabel: "Fotos de calle y IA de edificios…" });

      const streetTask = async () => {
        if (!streetE) return;
        try {
          const res = await timedAsync("Fotos de calle: cola final (tras la última tesela)", () => streetE.finish(data));
          dlog.info(`Fotos de calle: ${JSON.stringify(res)}`);
          if (res.notConfigured) {
            toast.warning("Fotos de calle no configuradas: define MAPILLARY_TOKEN en el servidor. Se usan los colores estándar.");
          } else if (res.warning && res.applied === 0) {
            toast.warning(`Fotos de calle: ${res.warning}`);
          }
        } catch (e) {
          console.warn("[generate] fotos de calle fallaron", e);
        } finally {
          set({ progress: 43 });
        }
      };

      const aiTask = async () => {
        if (!aiP) return;
        try {
          const enricher = await aiP;
          if (!enricher) return;
          const res = await timedAsync("IA de edificios: cola final (tras la última tesela)", () => enricher.finish(data));
          dlog.info(`IA de edificios: ${JSON.stringify(res)}`);
          if (res.noModel) {
            toast.warning("IA propia: no hay modelo en /models (building-net.onnx). Entrénalo con ml/ y cópialo. Se usan los datos estándar.");
          } else if (res.warning) {
            toast.warning(`IA propia: ${res.warning}`);
          }
        } catch (e) {
          console.warn("[generate] IA de edificios falló", e);
          toast.warning("IA propia falló; se usan los datos estándar.");
        } finally {
          set({ progress: 45 });
        }
      };


      // IA de vías: necesita TODAS las vías (llegan con las capas de terreno) y la imagen aérea.
      const roadAiTask = async () => {
        if (!get().aiRoads || !data.roads?.length) return;
        try {
          const st = get();
          const sat = await getCityAssets(box, {
            satellite: true,
            hdSatellite: st.satellite && st.realistic.hdSatellite,
            flatTerrain: false,
          }).sat;
          if (!sat) {
            toast.warning("IA de vías: no se pudo descargar la imagen aérea. Se usan los datos de Overture.");
            return;
          }
          const res = await timedAsync("IA de vías: ancho y posición", () =>
            enrichRoadsWithAI(data, sat, {
              onProgress: (done, total) => set({ progressLabel: `IA de vías ${done}/${total}…` }),
            }),
          );
          dlog.info(`IA de vías: ${JSON.stringify(res)}`);
          if (res.noModel) {
            toast.warning("IA de vías: no hay modelo en /models (road-net.onnx). Entrénalo con ml/notebooks/roads.ipynb y cópialo. Se usan los datos de Overture.");
          } else if (res.warning) {
            toast.warning(`IA de vías: ${res.warning}`);
          }
        } catch (e) {
          console.warn("[generate] IA de vías falló", e);
          toast.warning("IA de vías falló; se usan los datos de Overture.");
        }
      };


      // IA de vegetación: solo necesita el extent y la imagen aérea. La consume la escena al colocar árboles y césped.
      const vegAiTask = async () => {
        if (!get().aiVegetation) return;
        try {
          const st = get();
          const sat = await getCityAssets(box, {
            satellite: true,
            hdSatellite: st.satellite && st.realistic.hdSatellite,
            flatTerrain: false,
          }).sat;
          if (!sat) {
            toast.warning("IA de vegetación: no se pudo descargar la imagen aérea. Se usa el detector por color.");
            return;
          }
          const res = await timedAsync("IA de vegetación: copas, altura y césped", () =>
            enrichVegetationWithAI(data, sat, {
              onProgress: (done, total) => set({ progressLabel: `IA de vegetación ${done}/${total}…` }),
            }),
          );
          dlog.info(`IA de vegetación: ${JSON.stringify(res)}`);
          if (res.noModel) {
            toast.warning("IA de vegetación: no hay modelo en /models (veg-net.onnx). Entrénalo con ml/notebooks/vegetation.ipynb y cópialo. Se usa el detector por color.");
          } else if (res.warning) {
            toast.warning(`IA de vegetación: ${res.warning}`);
          }
        } catch (e) {
          console.warn("[generate] IA de vegetación falló", e);
          toast.warning("IA de vegetación falló; se usa el detector por color.");
        }
      };

      await timedAsync("Cola final: terreno + calle + IA (en paralelo)", () => Promise.all([landDone.then(roadAiTask), vegAiTask(), streetTask(), aiTask()]));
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
