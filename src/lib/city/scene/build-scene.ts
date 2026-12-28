import * as THREE from "three";
import { cfg } from "../core/config";
import type { CityData } from "../core/types";
import { buildingsGeometry } from "../buildings/building-geometry";
import { createWindowNormalMap, createWindowTexture } from "../buildings/window-textures";
import { flatTerrainGeometry, terrainGeometryFromGrid, heightAtFeature } from "../terrain/terrain-geometry";
import type { CityMeshes, BuildSceneOptions } from "./scene-types";
import type { FacadeMaterial } from "../core/facade-material";
import { getCityAssets } from "../data/prefetch";
import { createFacadeMaterial } from "../buildings/facade-materials";
import { buildWaterMesh } from "../nature/water";
import { analyzeVegetation } from "../nature/vegetation";
import { clipRoads, despikeGrid } from "../terrain/despike";
import { flattenTerrain, type FlattenStats, type RoadProfile } from "../terrain/flatten";
import type { Bridge } from "../roads/bridges";
import { buildRibbons } from "../roads/ribbons";
import { buildRoadSurfaces } from "../roads/road-surface";
import { applySlopeBlend } from "../terrain/terrain-material";
import { dlog, timed, timedAsync } from "@/lib/debug-log";
import { buildBridges, collectBridges } from "../roads/bridges";
import { buildTunnels, openCutRoads, planTunnels, type TunnelPlan, type TunnelHit } from "../roads/tunnels";
import { buildVegetation } from "../nature/vegetation-gl";
import type { SeaMaterial } from "../nature/water-material";
import { createRoofSampler } from "../buildings/roofs";
import { createStyleMaterial, parseStyleKey } from "../buildings/facade-styles";
import { getRegion, setActiveRegion } from "../core/region";
import { buildStreetProps } from "../props/street-props";
import { auditRoads } from "../roads/road-audit";

export type { CityMeshes, SceneDebug, BuildSceneOptions, RealisticOptions } from "./scene-types";

export async function buildCityMeshes(
  dataIn: CityData,
  options: BuildSceneOptions = {}
): Promise<CityMeshes> {
  // Las vías llegan sin recortar al bbox: fuera del terreno no hay malla que las sostenga.
  const clip = clipRoads(dataIn.roads, dataIn.extent);
  const data: CityData = clip.clipped || clip.dropped ? { ...dataIn, roads: clip.roads } : dataIn;
  if (clip.clipped || clip.dropped) dlog.info(`Vías recortadas al área: ${clip.clipped} recortadas, ${clip.dropped} descartadas (totalmente fuera)`);
  // Convenciones regionales (marcas viales, fachadas, postes, estación de los árboles) antes de generar nada.
  const region = setActiveRegion(data.origin.lat, data.origin.lon);
  dlog.info(`Región: ${region.id} · eje ${region.centerColor[0] > 0.9 && region.centerColor[2] > 0.5 ? "blanco" : "amarillo"} · árboles ${region.leafOff ? "sin hojas" : "con hojas"}`);
  const group = new THREE.Group();
  group.name = "CityGLB";

  const wantSatellite = Boolean(options.satellite);
  const onProgress = (fraction: number, label: string) => {
    dlog.stage(`[escena] ${(fraction * 100).toFixed(0)}% ${label}`);
    options.onProgress?.(fraction, label);
  };
  const realistic = options.realistic;

  // Elevación, cobertura y satélite dependen solo del bbox: normalmente ya se están
  // descargando desde que se pulsó "Generate" (ver prefetch.ts).
  const assets = getCityAssets(data.bbox, {
    satellite: wantSatellite,
    hdSatellite: Boolean(realistic?.hdSatellite),
    flatTerrain: Boolean(cfg.FLAT_TERRAIN),
    satMaxPx: options.satMaxPx,
  });
  const elevPromise = assets.elev;
  const satPromise = assets.sat;
  onProgress?.(0.1, "Loading terrain data…");

  const rawOriginal = await timedAsync("escena: esperar elevación/satélite", () => elevPromise);
  // Celdas basura del DEM (p. ej. −1857 m en plena ciudad) → fosos enormes tras densificar/aplanar.
  const { grid: rawGridMaybe, fixed: despiked } = despikeGrid(rawOriginal);
  const rawGrid = rawGridMaybe ?? null;
  if (despiked.length) dlog.warn(`DEM: ${despiked.length} celdas atípicas corregidas (mediana de vecinas): ${despiked.slice(0, 20).map((f) => `[${f.i},${f.j}] ${f.from.toFixed(0)}→${f.to.toFixed(0)}`).join(" ")}`);
  let roadProfiles: RoadProfile[] = [];
  let flattenStats: FlattenStats | undefined;
  let flattenError: string | undefined;
  let tunnelError: string | undefined;
  let bridgeList: Bridge[] = [];
  let gridW = rawGrid; // se reasigna (aplanado, túneles); luego se congela en `grid`
  if (rawGrid && cfg.FLATTEN_URBAN) {
    try {
      onProgress?.(0.3, "Flattening urban terrain…");
      const f = timed("flattenTerrain", () => flattenTerrain(rawGrid, data));
      gridW = f.grid;
      roadProfiles = f.profiles;
      flattenStats = f.stats;
      console.info("[flatten]", f.stats);
    } catch (e) {
      flattenError = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
      console.warn("Flatten failed; using raw terrain", e);
    }
  }
  let satCanvas: HTMLCanvasElement | null = null;
  onProgress?.(0.55, "Building terrain…");

  const buildingMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.86,
    metalness: 0.04,
    flatShading: true,
    color: 0xffffff,
  });
  if (cfg.ENABLE_WINDOWS) {
    try {
      buildingMat.map = createWindowTexture();
      buildingMat.normalMap = createWindowNormalMap();
      buildingMat.normalScale = new THREE.Vector2(0.6, 0.6);
      buildingMat.needsUpdate = true;
    } catch (e) {
      console.warn("Window texture failed", e);
    }
  }
  const roofMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.75,
    metalness: 0.02,
    flatShading: true,
    color: 0xffffff,
  });
  const terrainMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color().fromArray([...cfg.TERRAIN_COLOR]),
    roughness: 1,
    metalness: 0,
    flatShading: !wantSatellite,
    // FrontSide once normals are guaranteed +Y; avoids the dark "backface"
    // look when viewing the terrain from above with inverted lighting.
    side: THREE.DoubleSide,
  });
  applySlopeBlend(terrainMat);

  // Túneles: planifica rasante y talla las trincheras en la malla de alturas ANTES de crear el terreno
  let tunnelPlans: TunnelPlan[] = [];
  if (gridW && data.roads?.some((r) => r.tunnel)) {
    try {
      onProgress?.(0.5, "Planning tunnels…");
      const tp = timed("planTunnels", () => planTunnels(data, gridW!));
      gridW = tp.grid;
      tunnelPlans = tp.plans;
    } catch (e) {
      tunnelError = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
      console.warn("Tunnels planning failed", e);
    }
  }

  const grid = gridW;
  if (grid && roadProfiles.length) {
    const au = auditRoads(roadProfiles, (x, z) => heightAtFeature(grid, x, z), { extent: data.extent });
    const msg = `Calzadas: ${au.roads} perfiles · pendiente máx ${au.maxGradePct} % · cruces ${au.junctionPairs} (${au.junctionMismatch.length} con escalón) · enterradas ${au.buried.length} · terraplenes >8 m ${au.floating.length}`;
    if (au.ok) dlog.info(msg); else dlog.warn(msg);
  }
  const terrainGeo = grid
    ? terrainGeometryFromGrid(grid, data.extent)
    : flatTerrainGeometry(data);
  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.name = "terrain";
  terrainMesh.receiveShadow = true;
  group.add(terrainMesh);

  if (wantSatellite) {
    try {
      const canvas = await satPromise;
      if (canvas) {
        satCanvas = canvas;
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 16; // three lo limita al máximo de la GPU
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.userData.mimeType = "image/jpeg"; // foto: JPEG en el GLB (un PNG de 8192² pesaría ~100 MB)
        tex.needsUpdate = true;
        terrainMat.map = tex;
        terrainMat.color.set(0xffffff);
        terrainMat.roughness = 0.78;
        terrainMat.metalness = 0;
        terrainMat.emissiveMap = tex;
        terrainMat.emissive.setHex(0xffffff);
        terrainMat.emissiveIntensity = 0.28;
        terrainMat.flatShading = false;
        terrainMat.needsUpdate = true;
      }
    } catch (e) {
      console.warn("Satellite texture failed", e);
    }
  }

  onProgress?.(0.62, "Extruding buildings…");

  let vertices = terrainMesh.geometry.getAttribute("position").count;

  const buildingMeshes: THREE.Mesh[] = [];
  let roofsMesh: THREE.Mesh | undefined;

  const buildingsForMesh = data.buildings;

  const roofSampler = satCanvas ? createRoofSampler(satCanvas, data.extent) : null;
  const { walls: bGeo, roofs: roofGeo } = buildingsGeometry(buildingsForMesh, grid, roofSampler);
  for (const [kind, geo] of bGeo) {
    const sk = parseStyleKey(kind);
    const mat = kind === "default" ? buildingMat : sk ? createStyleMaterial(sk.id, sk.variant) : createFacadeMaterial(kind as FacadeMaterial);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = kind === "default" ? "buildings" : `buildings-${kind}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    buildingMeshes.push(mesh);
    vertices += geo.getAttribute("position").count;
  }
  if (roofGeo) {
    roofsMesh = new THREE.Mesh(roofGeo, roofMat);
    roofsMesh.name = "roofs";
    roofsMesh.castShadow = true;
    roofsMesh.receiveShadow = true;
    group.add(roofsMesh);
    vertices += roofGeo.getAttribute("position").count;
  }

  // Agua real y vegetación (cada una aislada: si falla, la escena sigue)
  const groundAt = grid ? (x: number, z: number) => heightAtFeature(grid, x, z) : null;
  let waterMesh: THREE.Mesh | undefined;
  let waterBodies = 0;
  if (data.water?.length) {
    try {
      onProgress?.(0.9, "Building water…");
      const w = buildWaterMesh(data.water, data.extent, groundAt ?? (() => 0), options.uniformWater ? null : roofSampler);
      if (w) {
        waterMesh = w.mesh;
        waterBodies = w.count;
        group.add(w.mesh);
        vertices += w.mesh.geometry.getAttribute("position").count;
      }
    } catch (e) {
      console.warn("Water failed", e);
    }
  }
  let ribbonsObj: THREE.Object3D | undefined;
  let ribbonAtFn: ((x: number, z: number) => number | null) | undefined;
  let roadAnchors: { x: number; z: number; y: number }[] = [];
  if (roadProfiles.length) {
    try {
      onProgress?.(0.9, "Leveling roads…");
      let rb: ReturnType<typeof buildRibbons> = null;
      if (cfg.PROCEDURAL_ROADS) {
        try {
          rb = timed("buildRoadSurfaces", () => buildRoadSurfaces(roadProfiles, data.roads ?? [], data.extent, terrainMat, groundAt));
        } catch (e) {
          console.warn("Procedural roads failed; using photo ribbons", e);
        }
      }
      if (!rb) rb = timed("buildRibbons", () => buildRibbons(roadProfiles, data.extent, terrainMat, groundAt));
      if (rb) {
        ribbonsObj = rb.group;
        ribbonAtFn = rb.ribbonAt;
        roadAnchors = rb.anchors ?? [];
        group.add(rb.group);
        rb.group.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) vertices += m.geometry.getAttribute("position").count;
        });
      }
    } catch (e) {
      console.warn("Road ribbons failed", e);
    }
  }
  let bridgesObj: THREE.Object3D | undefined;
  let deckAt: ((x: number, z: number) => number | null) | undefined;
  let bridgeCount = 0;
  if (data.roads?.length) {
    try {
      onProgress?.(0.92, "Building bridges…");
      bridgeList = collectBridges(data);
      const b = timed("buildBridges", () => buildBridges(bridgeList, groundAt, [...tunnelPlans.flatMap((pl) => [{ x: pl.P[0][0], z: pl.P[0][1], y: pl.f[0] + 0.03 }, { x: pl.P[pl.P.length - 1][0], z: pl.P[pl.P.length - 1][1], y: pl.f[pl.f.length - 1] + 0.03 }]), ...roadAnchors]));
      if (b) {
        bridgesObj = b.group;
        deckAt = b.deckAt;
        bridgeCount = b.count;
        group.add(b.group);
        vertices += (b.group.children[0] as THREE.Mesh).geometry.getAttribute("position").count;
      }
    } catch (e) {
      console.warn("Bridges failed", e);
    }
  }
  let tunnelsObj: THREE.Object3D | undefined;
  let tunnelFloorAt: ((x: number, z: number) => number | null) | undefined;
  let tunnelQuery: ((x: number, z: number, y: number) => TunnelHit | null) | undefined;
  let tunnelCount = 0;
  if (tunnelPlans.length) {
    try {
      onProgress?.(0.93, "Building tunnels…");
      const t = timed("buildTunnels", () => buildTunnels(tunnelPlans, { groundAt, extent: data.extent, terrainMat }));
      if (t) {
        tunnelsObj = t.group;
        tunnelFloorAt = t.floorAt;
        tunnelQuery = t.query;
        tunnelCount = t.count;
        group.add(t.group);
        t.group.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) vertices += m.geometry.getAttribute("position").count;
        });
      }
    } catch (e) {
      console.warn("Tunnels failed", e);
    }
  }
  // Mobiliario de calle: farolas, postes con cables, coches estacionados (según la región).
  let propsObj: THREE.Object3D | undefined;
  if (roadProfiles.length) {
    try {
      onProgress?.(0.935, "Placing street props…");
      const sp = timed("buildStreetProps", () => buildStreetProps(roadProfiles, data.buildings, data.extent, getRegion()));
      if (sp) {
        propsObj = sp.group;
        group.add(sp.group);
        sp.group.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) vertices += m.geometry.getAttribute("position").count;
        });
        dlog.info(`Mobiliario: ${sp.stats.lamps} farolas, ${sp.stats.poles} postes, ${sp.stats.cars} coches`);
      }
    } catch (e) {
      console.warn("Street props failed", e);
    }
  }
  let treesObj: THREE.Object3D | undefined;
  let grassObj: THREE.Object3D | undefined;
  let treeCount = 0;
  let treePoints: { x: number; z: number; r: number }[] = [];
  let treeModels = 0;
  let grassPatches = 0;
  let vegTick: ((t: number) => void) | undefined;
  // los árboles crecen SOBRE los túneles (no se apartan), pero no dentro de las trincheras abiertas
  const vegData: CityData = { ...data, roads: [...(data.roads ?? []).filter((r) => !r.tunnel), ...openCutRoads(tunnelPlans)] };
  if (satCanvas || data.osmTrees?.length) {
    try {
      onProgress?.(0.94, "Placing vegetation…");
      const veg = satCanvas
        ? timed("analyzeVegetation", () => analyzeVegetation(satCanvas, vegData, roofSampler))
        : { trees: [], grass: [], coverUsed: false };
      const built = await buildVegetation(veg.trees, veg.grass, groundAt, {
        x: (data.extent.minX + data.extent.maxX) / 2,
        z: (data.extent.minZ + data.extent.maxZ) / 2,
      });
      treeModels = built.treeModels;
      grassPatches = built.grassCount;
      vegTick = built.tick;
      if (built.trees) {
        treesObj = built.trees;
        treeCount = veg.trees.length;
        treePoints = veg.trees.map((t) => ({ x: t.x, z: t.z, r: t.r }));
        group.add(built.trees);
      }
      if (built.grass) {
        grassObj = built.grass;
        group.add(built.grass);
      }
      vertices += built.vertices;
    } catch (e) {
      console.warn("Vegetation failed", e);
    }
  }

  onProgress?.(0.99, "Finalizing…");

  return {
    group,
    buildings: buildingMeshes,
    roofs: roofsMesh,
    terrain: terrainMesh,
    water: waterMesh,
    trees: treesObj,
    treePoints,
    grass: grassObj,
    bridges: bridgesObj,
    deckAt,
    tunnels: tunnelsObj,
    tunnelAt: tunnelQuery,
    ribbonAt: ribbonAtFn,
    roads: ribbonsObj,
    props: propsObj,
    surfacesAt: (x, z) => {
      const out: number[] = [];
      const d = deckAt?.(x, z);
      if (d != null) out.push(d);
      const t = tunnelFloorAt?.(x, z);
      if (t != null) out.push(t);
      return out;
    },
    update: (t) => {
      if (waterMesh) (waterMesh.material as SeaMaterial).tick?.(t);
      vegTick?.(t);
    },
    configureWater: (c) => {
      if (waterMesh) (waterMesh.material as SeaMaterial).configure?.(c);
    },
    stats: {
      buildings: data.buildings.length,
      vertices,
      trees: treeCount,
      treeModels,
      grassPatches,
      waterBodies,
      bridges: bridgeCount,
      tunnels: tunnelCount,
    },
    heightGrid: grid,
    debug: {
      rawGrid: rawOriginal,
      despiked,
      roadsClipped: { clipped: clip.clipped, dropped: clip.dropped },
      flattenStats,
      flattenError,
      roadProfiles,
      bridges: bridgeList,
      tunnelPlans,
      tunnelError,
      satellite: {
        requested: wantSatellite,
        applied: Boolean(satCanvas),
        width: satCanvas?.width,
        height: satCanvas?.height,
      },
      options: { satellite: wantSatellite, realistic },
    },
  };
}

export function disposeCityMeshes(meshes: CityMeshes): void {
  // material.dispose() no libera texturas. Estas son propias de cada escena (satélite y calzadas);
  // las de fachadas y ventanas están cacheadas y se comparten, así que no se tocan.
  for (const root of [meshes.terrain, meshes.roads]) {
    root?.traverse((o) => {
      const m = (o as THREE.Mesh).material;
      for (const mat of Array.isArray(m) ? m : m ? [m] : []) (mat as THREE.MeshStandardMaterial).map?.dispose();
    });
  }
  meshes.group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mat = mesh.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else if (mat) mat.dispose();
  });
}
