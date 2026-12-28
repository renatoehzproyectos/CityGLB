/** Tipos públicos de la escena generada (mallas, estadísticas y datos de depuración). */
import * as THREE from "three";
import type { HeightGrid } from "../terrain/elevation";
import type { DespikeFix } from "../terrain/despike";
import type { FlattenStats, RoadProfile } from "../terrain/flatten";
import type { Bridge } from "../roads/bridges";
import type { TunnelPlan, TunnelHit } from "../roads/tunnels";
import type { WaterConfig } from "../nature/water-material";

export type CityMeshes = {
  group: THREE.Group;
  /** Un mesh por material de fachada (el "default" lleva la textura de ventanas). */
  buildings: THREE.Mesh[];
  roofs?: THREE.Mesh;
  terrain: THREE.Mesh;
  water?: THREE.Mesh;
  /** Árboles (modelo 3D instanciado + malla simple de respaldo). */
  trees?: THREE.Object3D;
  /** Posición y radio de copa de cada árbol colocado (para exportar a otros motores). */
  treePoints?: { x: number; z: number; r: number }[];
  /** Césped instanciado en zonas verdes sin árboles. */
  grass?: THREE.Object3D;
  /** Puentes (tablero, parapetos, pilas). */
  bridges?: THREE.Object3D;
  /** Altura del tablero de un puente en (x,z), o null si no hay puente ahí. */
  deckAt?: (x: number, z: number) => number | null;
  /** Túneles (interior con luminarias, portales, trincheras). */
  tunnels?: THREE.Object3D;
  /** Cotas por las que puede circular un vehículo en (x,z): tablero de puente y/o solera de túnel. */
  surfacesAt?: (x: number, z: number) => number[];
  /** Consulta de túnel cubierto (colisión con paredes y cámara). */
  tunnelAt?: (x: number, z: number, y: number) => TunnelHit | null;
  /** Farolas, postes con cables y coches estacionados. */
  props?: THREE.Object3D;
  /** Calzadas niveladas (cintas planas). */
  roads?: THREE.Object3D;
  /** Altura de la calzada nivelada (cinta) en (x,z), o null. */
  ribbonAt?: (x: number, z: number) => number | null;
  /** Avanza animaciones (olas, viento). Llamar cada fotograma con el tiempo en segundos. */
  update?: (timeSec: number) => void;
  /** Pasa al agua el sol y el cielo de la escena para sus reflejos. */
  configureWater?: (c: WaterConfig) => void;
  stats: { buildings: number; vertices: number; trees: number; treeModels: number; grassPatches: number; waterBodies: number; bridges: number; tunnels: number };
  heightGrid?: HeightGrid | null;
  /** Datos intermedios de la generación, solo para el volcado .txt de depuración. */
  debug?: SceneDebug;
};

export type SceneDebug = {
  /** Malla de elevación original (DEM), antes de aplanar / tallar túneles. */
  /** DEM tal como llegó (con sus celdas atípicas, si las hubo). */
  rawGrid: HeightGrid | null | undefined;
  despiked: DespikeFix[];
  roadsClipped: { clipped: number; dropped: number };
  flattenStats?: FlattenStats;
  flattenError?: string;
  roadProfiles: RoadProfile[];
  bridges: Bridge[];
  tunnelPlans: TunnelPlan[];
  tunnelError?: string;
  satellite: { requested: boolean; applied: boolean; width?: number; height?: number };
  options: { satellite: boolean; realistic?: RealisticOptions };
};

export type BuildSceneOptions = {
  /** Lado máximo (px) de la textura satelital; las teselas usan menos que la escena completa. */
  satMaxPx?: number;
  /** Agua de color fijo: si cada tesela lo toma de su satélite, el río cambia de tono en las uniones. */
  uniformWater?: boolean;
  /** Drape Esri World Imagery (no API key) onto the terrain. */
  satellite?: boolean;
  /** Modo realista: satélite HD y cielo. */
  realistic?: RealisticOptions;
  /** Called with overall meshing fraction 0–1 and a stage label. */
  onProgress?: (fraction: number, label: string) => void;
};

export type RealisticOptions = {
  hdSatellite: boolean;
  /** Cielo con nubes, neblina y luz cálida (lo aplica el visor). */
  atmosphere: boolean;
};
