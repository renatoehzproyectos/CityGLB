/**
 * Perfil regional: lo que cambia de una ciudad a otra y que no sale en los datos de mapa.
 * Se deduce de la coordenada (caja gruesa por continente/país) y de la fecha (estación).
 *
 *  · Marcas viales: eje amarillo (América) o blanco (Europa), y si las calles angostas llevan eje.
 *  · Fachadas: piedra caliza con balcones (Europa occidental), ladrillo con franjas blancas / estuco (Latinoamérica).
 *  · Techos: mansarda de zinc (Europa), losa plana con parapeto (Latinoamérica).
 *  · Postes: farolas (Europa) o postes con cables a la vista (Latinoamérica).
 *  · Árboles caducifolios sin hojas en invierno.
 *
 * Es un módulo con estado: buildCityMeshes() lo fija una vez por escena y el resto del código lo lee.
 */
import type { RGB } from "../roads/road-spec";

export type FacadeStyleId = "haussmann" | "brickblock" | "plaster" | "modern";

export type Region = {
  id: "europe" | "latam" | "default";
  /** color del eje de la calzada */
  centerColor: RGB;
  /** las calles residenciales estrechas llevan eje pintado */
  residentialCenter: boolean;
  /** ancho mínimo (m) de una residencial para pintarle eje, si lo lleva */
  residentialCenterMinWidth: number;
  /** el doble eje amarillo se convierte en una sola línea blanca */
  singleCenter: boolean;
  /** multiplicador del tono del asfalto (1 = el de siempre) */
  asphaltTone: number;
  /** color de acera */
  walk: RGB;
  /** alturas de planta (m) por defecto para ajustar ventanas */
  floorH: number;
  /** estilos de fachada (en orden de preferencia) */
  facades: { haussmann: boolean; brickblock: boolean };
  /** mansarda de zinc + chimeneas en edificios medianos */
  mansard: boolean;
  /** parapeto/cornisa en azoteas planas */
  parapet: boolean;
  /** postes de servicio con cables a la vista */
  poles: boolean;
  /** farolas */
  lamps: boolean;
  lampSpacing: number;
  /** probabilidad de coche estacionado por hueco (0..1) */
  parkedCars: number;
  /** colores de carrocería (por frecuencia) */
  carColors: RGB[];
  /** árboles caducifolios sin hojas */
  leafOff: boolean;
};

const WHITE: RGB = [0.92, 0.92, 0.9];
const YELLOW: RGB = [0.95, 0.74, 0.12];

const CARS_EU: RGB[] = [[0.08, 0.08, 0.09], [0.1, 0.1, 0.11], [0.75, 0.76, 0.78], [0.5, 0.52, 0.55], [0.85, 0.85, 0.85], [0.15, 0.2, 0.32], [0.55, 0.12, 0.1]];
const CARS_LA: RGB[] = [[0.9, 0.9, 0.9], [0.62, 0.64, 0.66], [0.22, 0.22, 0.24], [0.08, 0.08, 0.09], [0.85, 0.85, 0.86], [0.55, 0.1, 0.1], [0.12, 0.2, 0.4], [0.9, 0.78, 0.15]];
const CARS_DEF: RGB[] = [[0.85, 0.85, 0.86], [0.1, 0.1, 0.11], [0.5, 0.52, 0.55], [0.55, 0.1, 0.1], [0.12, 0.22, 0.4]];

const EUROPE: Region = {
  id: "europe",
  centerColor: WHITE,
  residentialCenter: false,
  residentialCenterMinWidth: 99,
  singleCenter: true,
  asphaltTone: 1.18,
  walk: [0.7, 0.68, 0.64],
  floorH: 3.3,
  facades: { haussmann: true, brickblock: false },
  mansard: true,
  parapet: true,
  poles: false,
  lamps: true,
  lampSpacing: 24,
  parkedCars: 0.62,
  carColors: CARS_EU,
  leafOff: false,
};

const LATAM: Region = {
  id: "latam",
  centerColor: YELLOW,
  residentialCenter: false,
  residentialCenterMinWidth: 99,
  singleCenter: false,
  asphaltTone: 1.6,
  walk: [0.74, 0.73, 0.7],
  floorH: 2.7,
  facades: { haussmann: false, brickblock: true },
  mansard: false,
  parapet: true,
  poles: true,
  lamps: true,
  lampSpacing: 34,
  parkedCars: 0.3,
  carColors: CARS_LA,
  leafOff: false,
};

const DEFAULT: Region = {
  id: "default",
  centerColor: YELLOW,
  residentialCenter: true,
  residentialCenterMinWidth: 6.8,
  singleCenter: false,
  asphaltTone: 1,
  walk: [0.78, 0.77, 0.74],
  floorH: 3.2,
  facades: { haussmann: false, brickblock: false },
  mansard: false,
  parapet: false,
  poles: false,
  lamps: true,
  lampSpacing: 38,
  parkedCars: 0.25,
  carColors: CARS_DEF,
  leafOff: false,
};

let active: Region = DEFAULT;

export const getRegion = (): Region => active;

/** Región según la coordenada (cajas gruesas; basta para decidir convenciones). */
export function regionFor(lat: number, lon: number): Region["id"] {
  if (lat >= 34 && lat <= 72 && lon >= -11 && lon <= 40) return "europe";
  if (lat >= -56 && lat <= 33 && lon >= -118 && lon <= -34) return "latam";
  return "default";
}

/** ¿Los árboles de calle de esa latitud están sin hojas en esa fecha? (clima templado, noviembre–marzo en el norte) */
export function leavesOff(lat: number, date: Date, id: Region["id"]): boolean {
  if (id !== "europe") return false; // en el resto se mantiene la copa (hay muchos perennes)
  const m = date.getMonth(); // 0 = enero
  const northWinter = m >= 10 || m <= 2;
  const southWinter = m >= 4 && m <= 8;
  return Math.abs(lat) >= 30 && (lat >= 0 ? northWinter : southWinter);
}

/** Fija la región activa de la escena. `date` solo se pasa en pruebas. */
export function setActiveRegion(lat: number, lon: number, date: Date = new Date()): Region {
  const id = regionFor(lat, lon);
  const base = id === "europe" ? EUROPE : id === "latam" ? LATAM : DEFAULT;
  active = { ...base, leafOff: leavesOff(lat, date, id) };
  return active;
}
