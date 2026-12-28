/** Streaming experimental (nivel cercano): se activa añadiendo ?stream=1 a la URL. */
import type * as THREE from "three";
import { fetchCityTiled } from "../data/tiles";
import { fetchLandLayersFn, fetchOvertureLayerFn } from "../data/fetch-overture";
import { attachLandData } from "../data/land-data";
import { bboxSizeMeters, unproject } from "../core/geo";
import type { CityData } from "../core/types";
import { buildCityMeshes, disposeCityMeshes } from "../scene/build-scene";
import type { BuildSceneOptions, CityMeshes } from "../scene/scene-types";
import { TileManager } from "./tile-manager";
import { tileBBox, tileKey, tilePlacement } from "./tile-grid";

export function startCityStream(
  scene: THREE.Scene,
  base: THREE.Group,
  origin: { lon: number; lat: number },
  target: THREE.Vector3,
  options: BuildSceneOptions,
  onMeshes: (m: CityMeshes) => void,
) {
  const live = new Map<string, CityMeshes>();

  const manager = new TileManager<CityMeshes>({
    radii: [600, 600, 600], // de momento solo el nivel cercano
    concurrency: 1, // no saturar los servidores de datos
    load: async (id, _lod, signal) => {
      const bbox = tileBBox(id);
      const size = bboxSizeMeters(bbox);
      const [data, land] = await Promise.all([
        fetchCityTiled(
          (tile) => fetchOvertureLayerFn({ data: { ...bbox, placeName: tileKey(id), layer: "tile", tile } }) as Promise<CityData>,
          Math.max(size.width, size.depth),
        ),
        fetchLandLayersFn({ data: bbox }),
      ]);
      signal.throwIfAborted();
      attachLandData(data, land);
      const meshes = await buildCityMeshes(data, { ...options, onProgress: undefined, satMaxPx: 2048 });
      if (signal.aborted) {
        disposeCityMeshes(meshes);
        signal.throwIfAborted();
      }
      const p = tilePlacement(id, origin);
      meshes.group.position.set(p.x, 0, p.z);
      meshes.group.scale.x = p.scaleX;
      onMeshes(meshes);
      scene.add(meshes.group);
      base.visible = false; // la escena original se oculta al llegar la primera tesela
      live.set(tileKey(id), meshes);
      return meshes;
    },
    unload: (meshes, id) => {
      scene.remove(meshes.group);
      disposeCityMeshes(meshes);
      if (live.get(tileKey(id)) === meshes) live.delete(tileKey(id));
    },
  });

  const tick = () => {
    const [lon, lat] = unproject(target.x, target.z, origin.lon, origin.lat);
    manager.update({ lon, lat });
  };
  tick();
  const timer = setInterval(tick, 500);

  return {
    update: (t: number) => live.forEach((m) => m.update?.(t)),
    dispose: () => {
      clearInterval(timer);
      manager.dispose();
      base.visible = true;
    },
  };
}
