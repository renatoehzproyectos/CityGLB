/**
 * Especificación de cada tipo de calle: superficie, carriles, banquinas, aceras, bordillo y pintura.
 * Todo se deduce de la clase/subclase/superficie de Overture y del ancho (el dato real si existe).
 * Convenciones de pintura según la región (core/region.ts): eje amarillo en América, blanco en Europa; en calles
 * residenciales angostas solo hay eje donde la región lo acostumbra. Bordes y divisiones de carril blancos.
 */

import { getRegion } from "../core/region";

export type SurfaceKind = "asphalt" | "concrete" | "paving" | "gravel" | "dirt";
export type CenterLine = "none" | "dashed" | "solid" | "double";
export type RGB = [number, number, number];

export type RoadSpec = {
  surface: SurfaceKind;
  /** carriles totales (ambos sentidos) */
  lanes: number;
  laneW: number;
  oneway: boolean;
  /** banquina / franja de estacionamiento a cada lado fuera de los carriles (m) */
  shoulder: number;
  center: CenterLine;
  edgeLines: boolean;
  laneLines: boolean;
  /** ancho de acera a cada lado (0 = sin acera) */
  sidewalk: number;
  curb: number;
  /** orden de prioridad vertical en cruces (mayor = queda encima) */
  rank: number;
  color: RGB;
  /** vía asfaltada con marcas (si false: no se pinta nada) */
  marked: boolean;
};

export const CURB_H = 0.14;
const BIAS_STEP = 0.018;

/** Desfase vertical por jerarquía: en un cruce la vía mayor cubre a la menor sin z-fighting. */
export const rankBias = (rank: number) => rank * BIAS_STEP;

const SURF: Record<SurfaceKind, RGB> = {
  asphalt: [0.2, 0.2, 0.215],
  concrete: [0.58, 0.57, 0.54],
  paving: [0.5, 0.46, 0.42],
  gravel: [0.55, 0.5, 0.42],
  dirt: [0.44, 0.34, 0.24],
};

export function surfaceFrom(tag: string | undefined, cls: string): SurfaceKind {
  const t = (tag ?? "").toLowerCase();
  if (t === "asphalt" || t === "paved") return "asphalt";
  if (t === "concrete") return "concrete";
  if (t === "paving_stones" || t === "cobblestone" || t === "sett" || t === "unhewn_cobblestone" || t === "bricks" || t === "brick") return "paving";
  if (t === "gravel" || t === "fine_gravel" || t === "compacted" || t === "pebblestone") return "gravel";
  if (t === "unpaved" || t === "dirt" || t === "ground" || t === "earth" || t === "grass" || t === "sand" || t === "mud") return "dirt";
  if (cls === "track") return "dirt";
  if (cls === "pedestrian") return "paving";
  return "asphalt";
}

export function roadRank(cls: string): number {
  switch (cls) {
    case "motorway": return 6;
    case "trunk": return 5;
    case "primary": return 4;
    case "secondary": return 3;
    case "tertiary": return 2;
    case "residential": case "living_street": case "unclassified": return 1;
    default: return 0;
  }
}

/** Clases que forman calzada para vehículos (el resto son sendas peatonales/ciclovías). */
export function isCarriageway(cls: string): boolean {
  return !["footway", "path", "steps", "cycleway", "bridleway", "sidewalk", "crosswalk", "pedestrian", "rail"].includes(cls);
}

export function roadSpec(cls: string, sub: string | undefined, surfaceTag: string | undefined, width: number): RoadSpec {
  const surface = surfaceFrom(surfaceTag, cls);
  const rank = roadRank(cls);
  const region = getRegion();
  const tone = surface === "asphalt" ? region.asphaltTone : 1;
  const surfColor: RGB = [Math.min(1, SURF[surface][0] * tone), Math.min(1, SURF[surface][1] * tone), Math.min(1, SURF[surface][2] * tone)];
  const base = { surface, rank, color: surfColor, curb: 0, sidewalk: 0, oneway: false, shoulder: 0, center: "none" as CenterLine, edgeLines: false, laneLines: false, marked: false };
  const linkish = sub === "link";

  if (linkish && rank >= 2) {
    // rampa / enlace: un sentido, 1–2 carriles, solo bordes
    const lanes = width >= 8 ? 2 : 1, laneW = Math.min(3.5, width / lanes);
    return { ...base, lanes, laneW, oneway: true, shoulder: Math.max(0, (width - lanes * laneW) / 2), edgeLines: true, laneLines: lanes > 1, marked: surface === "asphalt" || surface === "concrete" };
  }

  if (cls === "motorway") {
    const lanes = Math.max(2, Math.min(5, Math.round((width - 2.4) / 3.5)));
    // calzada angosta (p. ej. rampa de 6,5 m): los carriles se ajustan al ancho real y nunca se salen de la cinta
    const laneW = Math.min(3.5, width / lanes);
    return { ...base, lanes, laneW, oneway: true, shoulder: Math.max(0, (width - lanes * laneW) / 2), edgeLines: true, laneLines: lanes > 1, marked: surface === "asphalt" || surface === "concrete" };
  }
  if (cls === "trunk" || cls === "primary" || cls === "secondary" || cls === "tertiary") {
    const laneW = cls === "tertiary" ? 3.1 : 3.4;
    // una calzada de 2 sentidos: carriles pares; las anchas llevan 4
    let lanes = width >= 11.5 ? 4 : 2;
    if (linkish) lanes = Math.max(1, Math.round((width - 1.5) / laneW));
    const shoulder = Math.max(0, (width - lanes * laneW) / 2);
    const sw = cls === "trunk" ? 0 : cls === "primary" ? 2.4 : cls === "secondary" ? 2.2 : 2.0;
    return {
      ...base, lanes, laneW: Math.min(laneW, width / lanes), oneway: linkish && lanes === 1, shoulder,
      center: linkish ? "none" : cls === "tertiary" ? "dashed" : cls === "secondary" ? "solid" : "double",
      edgeLines: cls !== "tertiary" && shoulder < 2.6, laneLines: lanes >= 4,
      sidewalk: linkish || surface === "dirt" ? 0 : sw, curb: linkish || surface === "dirt" ? 0 : CURB_H,
      marked: surface === "asphalt" || surface === "concrete",
    };
  }
  if (cls === "residential" || cls === "living_street" || cls === "unclassified") {
    const paved = surface === "asphalt" || surface === "concrete" || surface === "paving";
    const s = cls === "living_street" ? 1.8 : 1.5;
    return {
      ...base, lanes: 2, laneW: width / 2, shoulder: 0,
      center: region.residentialCenter && width >= region.residentialCenterMinWidth && surface === "asphalt" ? "dashed" : "none",
      sidewalk: cls === "unclassified" || !paved ? 0 : s, curb: cls === "unclassified" || !paved ? 0 : CURB_H,
      marked: surface === "asphalt" && region.residentialCenter && width >= region.residentialCenterMinWidth,
    };
  }
  if (cls === "service" || cls === "alley" || cls === "driveway" || cls === "parking_aisle") {
    return { ...base, lanes: width >= 5 ? 2 : 1, laneW: width / (width >= 5 ? 2 : 1), oneway: width < 5 };
  }
  if (cls === "pedestrian") return { ...base, lanes: 0, laneW: width };
  return { ...base, lanes: width >= 5 ? 2 : 1, laneW: width / (width >= 5 ? 2 : 1) };
}

/** Anchos de sendas peatonales/ciclovías (m) y su color. */
export function pathStyle(cls: string, sub: string | undefined, surfaceTag: string | undefined): { width: number; color: RGB; lift: number; kind: "footway" | "cycleway" | "path" | "steps" | "crosswalk" } {
  const s = surfaceFrom(surfaceTag, cls);
  if (sub === "crosswalk" || cls === "crosswalk") return { width: 3, color: SURF.asphalt, lift: 0, kind: "crosswalk" };
  if (cls === "cycleway") return { width: 1.8, color: [0.52, 0.22, 0.19], lift: 0.03, kind: "cycleway" };
  if (cls === "steps") return { width: 1.6, color: [0.62, 0.61, 0.58], lift: 0.05, kind: "steps" };
  if (cls === "path" || cls === "bridleway") return { width: 1.2, color: s === "paving" || s === "asphalt" || s === "concrete" ? [0.55, 0.53, 0.5] : [0.5, 0.4, 0.3], lift: 0.04, kind: "path" };
  // footway / sidewalk
  return { width: sub === "sidewalk" || cls === "sidewalk" ? 1.7 : 1.9, color: s === "dirt" || s === "gravel" ? [0.55, 0.47, 0.36] : [0.68, 0.67, 0.64], lift: 0.04, kind: "footway" };
}

/** Calzada de un solo sentido (doble calzada detectada): sin eje, con divisiones de carril y bordes; sin aceras. */
export function asOneway(s: RoadSpec, width: number): RoadSpec {
  const lanes = Math.max(1, Math.round((width - 1.2) / s.laneW));
  return { ...s, oneway: true, lanes, shoulder: Math.max(0, (width - lanes * s.laneW) / 2), center: "none", edgeLines: true, laneLines: lanes > 1, sidewalk: 0, curb: 0 };
}
