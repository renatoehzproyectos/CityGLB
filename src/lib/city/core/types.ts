export type BBox = {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
};

export type Ring = [number, number][];

export type BuildingFeature = {
  ring: Ring;
  holes: Ring[];
  height: number;
  kind: string;
  /** Datos reales de techo (Overture/OSM) cuando existen. */
  roof?: import("../buildings/roof-data").RoofInfo;
  /** Color de fachada real (color o material) cuando existe. */
  facade?: import("../buildings/roof-data").RGB;
  /** La altura viene de los datos (height / niveles), no de una estimación por huella. */
  heightKnown?: boolean;
  /** Material de fachada (IA); decide la textura. */
  material?: import("../ai/ai-schema").FacadeMaterial;
  /** Algún campo de este edificio fue estimado por IA a partir de la imagen aérea. */
  ai?: boolean;
  /** El color de fachada viene de una foto de calle (Mapillary). */
  street?: boolean;
  /** El material de fachada viene del modelo propio sobre la foto de calle (manda sobre el aéreo). */
  streetMaterial?: boolean;
};

/** Cuerpo de agua real (Overture base/water), en metros locales. rings[0] = exterior, el resto islas. */
export type WaterFeature = {
  subtype: string;
  rings: Ring[];
};

/** Vía real (Overture transportation/segment), polilínea en metros locales. */
export type RoadFeature = {
  /** clase Overture: motorway, primary, residential, footway, … */
  cls: string;
  /** ancho total estimado de la calzada en m */
  width: number;
  bridge: boolean;
  tunnel: boolean;
  pts: Ring;
  /** subclase Overture: sidewalk, crosswalk, link, parking_aisle, driveway, alley… */
  sub?: string;
  /** superficie (Overture road_surface): paved, unpaved, gravel, dirt, paving_stones, cobblestone… */
  surface?: string;
  /** ancho real (Overture width_rules) en m, cuando existe */
  realWidth?: number;
  /** Ancho/posición corregidos con la máscara del modelo de vías (ai/road-enrich). */
  ai?: boolean;
};

/** Salida de VegNet en una posición (m locales): [prob. árbol, prob. vegetación baja, altura de dosel en m]; null = no analizado. */
export type VegMask = { sample(x: number, z: number): [number, number, number] | null };

export type CityData = {
  origin: { lon: number; lat: number };
  bbox: BBox;
  placeName: string;
  buildings: BuildingFeature[];
  extent: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Agua real (opcional: si falla la descarga, la escena sigue sin ella). */
  water?: WaterFeature[];
  /** Árboles individuales reales (OSM vía Overture), en metros locales. */
  osmTrees?: [number, number][];
  /** Vías reales (fase 1: evitar árboles sobre ellas; fases siguientes: aplanado y puentes). */
  roads?: RoadFeature[];
  /** Cobertura del suelo (bosque, pasto, matorral, cultivo…), en metros locales. */
  cover?: { subtype: string; ring: Ring }[];
};

export type CityStats = {
  buildings: number;
  vertices: number;
  /** Edificios con datos estimados por IA. */
  aiBuildings?: number;
  trees?: number;
  /** Árboles dibujados con modelo 3D (el resto, malla simple). */
  treeModels?: number;
  grassPatches?: number;
  waterBodies?: number;
  bridges?: number;
  tunnels?: number;
  streetBuildings?: number;
  streetMaterials?: number;
};

export type PlaceHit = {
  label: string;
  lat: number;
  lon: number;
  bbox: BBox;
};

export type StudioStatus = "idle" | "fetching" | "meshing" | "ready" | "error";
