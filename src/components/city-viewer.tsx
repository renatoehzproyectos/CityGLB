import type { RealisticOptions } from "@/lib/city/build-scene";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CityData, CityStats } from "@/lib/city/types";
import { bboxSizeMeters } from "@/lib/city/geo";
import { cityFilename } from "@/lib/city/filename";
import {
  createVehicleController,
  updateFollowCamera,
  EMPTY_INPUT,
  type PlayMode,
  type VehicleController,
  type VehicleInput,
} from "@/lib/city/vehicle";
import { VehicleHud } from "@/components/vehicle-hud";
import { GameHud, type Telemetry } from "@/components/game-hud";
import { createMinimap, type Minimap } from "@/lib/city/minimap";
import { sampleHeight } from "@/lib/city/elevation";
import { cn } from "@/lib/utils";
import { useStudio } from "@/store/studio";
import { dlog } from "@/lib/debug-log";
import { toast } from "sonner";

type Layers = {
  buildings: boolean;
  terrain: boolean;
  water: boolean;
  vegetation: boolean;
};

type Props = {
  city: CityData | null;
  layers: Layers;
  satellite?: boolean;
  realistic?: RealisticOptions;
  onReady: (stats: CityStats) => void;
  onError: (message: string) => void;
  onExportReady: (exportFn: (() => Promise<void>) | null) => void;
  /** Descarga el volcado .txt completo; resuelve con el tamaño en bytes. */
  onDumpReady?: (dumpFn: (() => Promise<number>) | null) => void;
  className?: string;
};

export function CityViewer({
  city,
  layers,
  satellite = false,
  realistic,
  onReady,
  onError,
  onExportReady,
  onDumpReady,
  className,
}: Props) {
  const realisticRef = useRef(realistic);
  realisticRef.current = realistic;
  const realisticKey = realistic ? JSON.stringify(realistic) : "";
  const setMeshProgress = useStudio((s) => s.setMeshProgress);
  const hostRef = useRef<HTMLDivElement>(null);
  const layersRef = useRef(layers);
  const onReadyRef = useRef(onReady);
  const onErrorRef = useRef(onError);
  const onExportReadyRef = useRef(onExportReady);
  const onDumpReadyRef = useRef(onDumpReady);
  onDumpReadyRef.current = onDumpReady;
  layersRef.current = layers;
  onReadyRef.current = onReady;
  onErrorRef.current = onError;
  onExportReadyRef.current = onExportReady;

  const applyLayersRef = useRef<((l: Layers) => void) | null>(null);


  useEffect(() => {
    applyLayersRef.current?.(layers);
  }, [layers]);

  // Play mode lives outside the mesh-rebuild effect so switching car/plane
  // does not recreate the WebGL context.
  const [playMode, setPlayMode] = useState<PlayMode>("orbit");
  const [phase, setPhase] = useState<"pick" | "drive">("pick");
  const playModeRef = useRef<PlayMode>("orbit");
  const phaseRef = useRef<"pick" | "drive">("pick");
  const inputRef = useRef<VehicleInput>({ ...EMPTY_INPUT });
  const vehicleRef = useRef<VehicleController | null>(null);
  // --- demo «de juego»: telemetría, minimapa, hora del día y paquete para motores
  const telemetryRef = useRef<Telemetry>({ x: 0, z: 0, heading: 0, speed: 0, agl: 0, elev: 0 });
  const minimapRef = useRef<Minimap | null>(null);
  const timeOfDayRef = useRef<((h: number | null) => void) | null>(null);
  const gamePackRef = useRef<(() => Promise<void>) | null>(null);
  const [hour, setHour] = useState<number | null>(null);
  const hourRef = useRef<number | null>(null);
  hourRef.current = hour;
  useEffect(() => {
    timeOfDayRef.current?.(hour);
  }, [hour]);
  const sceneApiRef = useRef<{
    THREE: typeof import("three");
    scene: import("three").Scene;
    camera: import("three").PerspectiveCamera;
    orbit: import("three/addons/controls/OrbitControls.js").OrbitControls;
    renderer: import("three").WebGLRenderer;
    city: CityData;
    heightGrid: import("@/lib/city/elevation").HeightGrid | null | undefined;
    spawnMarker: import("three").Mesh | null;
  } | null>(null);

  playModeRef.current = playMode;
  phaseRef.current = phase;

  const handleMode = useCallback((m: PlayMode) => {
    setPlayMode(m);
    playModeRef.current = m;
    if (m === "orbit") {
      setPhase("pick");
      phaseRef.current = "pick";
      vehicleRef.current?.dispose();
      vehicleRef.current = null;
      const api = sceneApiRef.current;
      if (api) {
        api.orbit.enabled = true;
        if (api.spawnMarker) api.spawnMarker.visible = false;
      }
    } else {
      setPhase("pick");
      phaseRef.current = "pick";
      vehicleRef.current?.dispose();
      vehicleRef.current = null;
      const api = sceneApiRef.current;
      if (api) {
        api.orbit.enabled = true; // still orbit until spawn picked
        if (api.spawnMarker) api.spawnMarker.visible = true;
      }
    }
    inputRef.current = { ...EMPTY_INPUT };
  }, []);

  const handleInput = useCallback((input: VehicleInput) => {
    inputRef.current = input;
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !city) {
      onExportReadyRef.current(null);
      onDumpReadyRef.current?.(null);
      return;
    }

    let dead = false;
    let cleanup = () => {};

    (async () => {
      dlog.stage("[visor] arranca: cargando three/escena");
      const THREE = await import("three");
      const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
      const { buildCityMeshes, disposeCityMeshes } = await import("@/lib/city/build-scene");
      const { exportGroupToGlb, downloadBuffer } = await import("@/lib/city/export-glb");
      if (dead || !hostRef.current) return;

      dlog.stage("[visor] módulos listos");
      await new Promise((r) => setTimeout(r, 50));
      if (dead || !hostRef.current) return;

      const scene = new THREE.Scene();

      // Sky gradient (horizon haze → zenith blue) instead of a flat void, plus
      // matching fog color so distant geometry fades into the same atmosphere
      // rather than a black wall. Built once as a small vertical canvas.
      const skyCanvas = document.createElement("canvas");
      skyCanvas.width = 2;
      skyCanvas.height = 128;
      const skyCtx = skyCanvas.getContext("2d")!;
      const grad = skyCtx.createLinearGradient(0, 0, 0, 128);
      grad.addColorStop(0, "#3d6fb0"); // zenith
      grad.addColorStop(0.55, "#a8c7e0"); // mid sky
      grad.addColorStop(0.82, "#dbe8ee"); // haze near horizon
      grad.addColorStop(1, "#eef3f2"); // horizon
      skyCtx.fillStyle = grad;
      skyCtx.fillRect(0, 0, 2, 128);
      const atmosphere = Boolean(realisticRef.current?.atmosphere);
      let skyTex: import("three").Texture;
      if (atmosphere) {
        const { createSkyTexture } = await import("@/lib/city/sky");
        skyTex = createSkyTexture();
      } else {
        skyTex = new THREE.CanvasTexture(skyCanvas);
        skyTex.colorSpace = THREE.SRGBColorSpace;
      }
      const skyGeo = new THREE.SphereGeometry(6000, 24, 16);
      const skyMat = new THREE.MeshBasicMaterial({
        map: skyTex,
        side: THREE.BackSide,
        fog: false,
        depthWrite: false,
      });
      const skyMesh = new THREE.Mesh(skyGeo, skyMat);
      skyMesh.name = "sky";
      skyMesh.renderOrder = -10;
      scene.add(skyMesh);
      scene.background = new THREE.Color(0xdbe8ee);
      scene.fog = atmosphere ? new THREE.Fog(0xe2d8c6, 700, 6000) : new THREE.Fog(0xd7e6ea, 500, 3200);
      if (atmosphere) scene.background = new THREE.Color(0xe2d8c6);

      const camera = new THREE.PerspectiveCamera(50, 1, 0.5, 8000);
      const { width, depth } = bboxSizeMeters(city.bbox);
      const span = Math.max(width, depth, 80);
      camera.position.set(span * 0.55, span * 0.42, span * 0.7);

      const isMobile = host.clientWidth < 500 || /Android|iPhone|iPad/i.test(navigator.userAgent);
      const tryCreateRenderer = (opts: ConstructorParameters<typeof THREE.WebGLRenderer>[0]) => {
        try {
          const r = new THREE.WebGLRenderer(opts);
          if (!r.getContext()) {
            r.dispose();
            return null;
          }
          return r;
        } catch {
          return null;
        }
      };
      let renderer =
        tryCreateRenderer({
          antialias: !isMobile,
          alpha: false,
          powerPreference: isMobile ? "low-power" : "high-performance",
          failIfMajorPerformanceCaveat: false,
        }) ??
        tryCreateRenderer({
          antialias: false,
          alpha: false,
          powerPreference: "low-power",
          failIfMajorPerformanceCaveat: false,
        });
      if (!renderer) {
        onErrorRef.current(
          "WebGL failed to start (GPU context limit). Try a smaller area, turn off satellite, or reload the page.",
        );
        return;
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.25 : 2));
      renderer.setSize(host.clientWidth, host.clientHeight);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;
      renderer.shadowMap.enabled = !isMobile || atmosphere;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      host.appendChild(renderer.domElement);
      renderer.domElement.style.display = "block";
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = "100%";
      renderer.domElement.style.touchAction = "none";
      renderer.domElement.style.userSelect = "none";
      renderer.domElement.style.setProperty("-webkit-user-select", "none");
      renderer.domElement.style.setProperty("-webkit-touch-callout", "none");
      renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault());

      const hemi = atmosphere
        ? new THREE.HemisphereLight(0xb9d0e8, 0x7a6552, 0.8)
        : new THREE.HemisphereLight(0xcfe0ee, 0x3a342c, 0.9);
      scene.add(hemi);
      const dir = atmosphere
        ? new THREE.DirectionalLight(0xffe0b8, 2.1)
        : new THREE.DirectionalLight(0xfff1e0, 1.35);
      // Sol cálido y bajo (~30°) para sombras largas, como en el reel.
      if (atmosphere) dir.position.set(span * 0.75, span * 0.5, span * 0.35);
      else dir.position.set(span * 0.4, span * 0.9, span * 0.25);
      dir.target.position.set(0, 0, 0);
      scene.add(dir);
      scene.add(dir.target);
      if (renderer.shadowMap.enabled) {
        dir.castShadow = true;
        dir.shadow.mapSize.set(isMobile ? 1024 : 2048, isMobile ? 1024 : 2048);
        const shadowSpan = Math.min(span * 0.8, 1400);
        dir.shadow.camera.left = -shadowSpan;
        dir.shadow.camera.right = shadowSpan;
        dir.shadow.camera.top = shadowSpan;
        dir.shadow.camera.bottom = -shadowSpan;
        dir.shadow.camera.near = span * 0.05;
        dir.shadow.camera.far = span * 2.2;
        dir.shadow.bias = -0.0006;
        dir.shadow.normalBias = 0.4;
      }
      // Stronger ambient so satellite albedo stays readable from above
      // (ACES tone-mapping otherwise crushes photo textures into mud).
      const ambient = new THREE.AmbientLight(0xffffff, satellite ? 0.35 : 0.22);
      scene.add(ambient);
      if (satellite) {
        renderer.toneMappingExposure = 1.2;
      }

      let meshes: Awaited<ReturnType<typeof buildCityMeshes>>;
      try {
        meshes = await buildCityMeshes(city, {
          satellite,
          realistic: realisticRef.current,
          onProgress: (fraction, label) => setMeshProgress(fraction, label),
        });
      } catch (err) {
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
        onErrorRef.current(err instanceof Error ? err.message : "Mesh build failed.");
        return;
      }
      scene.add(meshes.group);
      // El agua refleja el cielo real de la escena y el sol
      meshes.configureWater?.({ sun: dir.position.clone().normalize(), sky: skyTex, atmosphere });

      const applyLayers = (l: Layers) => {
        for (const m of meshes.buildings) m.visible = l.buildings;
        if (meshes.water) meshes.water.visible = l.water;
        if (meshes.trees) meshes.trees.visible = l.vegetation;
        if (meshes.grass) meshes.grass.visible = l.vegetation;
        if (meshes.roofs) meshes.roofs.visible = l.buildings;
        meshes.terrain.visible = l.terrain;
      };
      applyLayers(layersRef.current);
      applyLayersRef.current = applyLayers;

      const orbit = new OrbitControls(camera, renderer.domElement);
      orbit.enableDamping = true;
      orbit.dampingFactor = 0.08;
      orbit.target.set(0, 8, 0);
      orbit.maxPolarAngle = Math.PI * 0.49;
      orbit.minDistance = 20;
      orbit.maxDistance = span * 4;
      orbit.autoRotate = false;

      // ---- Hora del día: mueve el sol y ajusta luz/cielo/niebla. null = iluminación original.
      const base = {
        sunPos: dir.position.clone(),
        sunColor: dir.color.clone(),
        sunI: dir.intensity,
        hemiI: hemi.intensity,
        hemiSky: hemi.color.clone(),
        hemiGround: hemi.groundColor.clone(),
        ambI: ambient.intensity,
        exposure: renderer.toneMappingExposure,
        skyColor: skyMat.color.clone(),
        fogColor: scene.fog ? (scene.fog as import("three").Fog).color.clone() : null,
      };
      const sunR = base.sunPos.length();
      const northernSun = city.origin.lat >= 0; // el sol de mediodía queda al sur en el hemisferio norte
      const smooth = (a: number, b: number, x: number) => {
        const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
        return t * t * (3 - 2 * t);
      };
      const setTimeOfDay = (h: number | null) => {
        if (h == null) {
          dir.position.copy(base.sunPos);
          dir.color.copy(base.sunColor);
          dir.intensity = base.sunI;
          hemi.intensity = base.hemiI;
          hemi.color.copy(base.hemiSky);
          hemi.groundColor.copy(base.hemiGround);
          ambient.intensity = base.ambI;
          renderer.toneMappingExposure = base.exposure;
          skyMat.color.copy(base.skyColor);
          if (base.fogColor) (scene.fog as import("three").Fog).color.copy(base.fogColor);
          return;
        }
        const t = (h - 6) / 12; // 0 = amanecer (06:00), 1 = atardecer (18:00)
        const el = Math.sin(Math.PI * t) * 1.15; // radianes (negativo = bajo el horizonte)
        const elDeg = (el * 180) / Math.PI;
        const horizon = Math.cos(Math.PI * t);
        const lift = Math.max(el, -0.2);
        dir.position.set(
          sunR * Math.cos(lift) * horizon,
          sunR * Math.sin(el >= 0 ? Math.max(el, 0.02) : 0.02),
          (northernSun ? 1 : -1) * sunR * Math.cos(lift) * Math.abs(Math.sin(Math.PI * t)) * 0.55,
        );
        const day = smooth(-3, 14, elDeg); // 0 noche · 1 día pleno
        const warm = 1 - smooth(4, 26, elDeg); // cerca del horizonte: tonos cálidos
        dir.color.setRGB(1, 0.95 - 0.33 * warm, 0.88 - 0.53 * warm);
        dir.intensity = base.sunI * day;
        hemi.intensity = base.hemiI * (0.16 + 0.84 * day);
        hemi.color.copy(base.hemiSky).lerp(new THREE.Color(0x16213f), 1 - day);
        hemi.groundColor.copy(base.hemiGround).multiplyScalar(0.25 + 0.75 * day);
        ambient.intensity = base.ambI * (0.25 + 0.75 * day);
        renderer.toneMappingExposure = base.exposure * (0.85 + 0.15 * day);
        const sky = new THREE.Color(1, 1, 1)
          .lerp(new THREE.Color(1, 0.7, 0.52), warm * day * 0.8)
          .lerp(new THREE.Color(0.05, 0.07, 0.16), 1 - day);
        skyMat.color.copy(base.skyColor).multiply(sky);
        if (base.fogColor) (scene.fog as import("three").Fog).color.copy(base.fogColor).multiply(sky);
        dir.castShadow = renderer.shadowMap.enabled && day > 0.05;
      };
      timeOfDayRef.current = setTimeOfDay;
      setTimeOfDay(hourRef.current);

      // ---- Minimapa y paquete de datos para motores de juego
      minimapRef.current = createMinimap(city);
      gamePackRef.current = async () => {
        const { buildGamePack } = await import("@/lib/city/game-pack");
        const zip = await buildGamePack(city, meshes.heightGrid, { sceneTreePoints: meshes.treePoints });
        const buf = zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) as ArrayBuffer;
        downloadBuffer(buf, cityFilename(city.placeName).replace(/\.glb$/, "-gamepack.zip"), "application/zip");
      };

      // ---- Teclado (escritorio): WASD / flechas, espacio = freno, Shift/Ctrl = potencia (avión)
      const keys = new Set<string>();
      let kbThrottle = 0, kbThrottleUsed = false;
      const onKeyDown = (e: KeyboardEvent) => {
        if ((e.target as HTMLElement | null)?.tagName === "INPUT") return;
        keys.add(e.code);
        if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.code) && phaseRef.current === "drive") e.preventDefault();
      };
      const onKeyUp = (e: KeyboardEvent) => keys.delete(e.code);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("keyup", onKeyUp);
      const keyboardInput = (dt: number, mode: "car" | "plane"): VehicleInput => {
        const inp = { ...inputRef.current };
        const k = (...c: string[]) => c.some((x) => keys.has(x));
        const steer = (k("KeyD", "ArrowRight") ? 1 : 0) - (k("KeyA", "ArrowLeft") ? 1 : 0);
        if (steer) inp.steer = steer;
        if (mode === "car") {
          const th = (k("KeyW", "ArrowUp") ? 1 : 0) - (k("KeyS", "ArrowDown") ? 1 : 0);
          if (th) inp.throttle = th;
          if (k("Space")) inp.brake = true;
        } else {
          const pitch = (k("KeyS", "ArrowDown") ? 1 : 0) - (k("KeyW", "ArrowUp") ? 1 : 0); // tirar hacia atrás = morro arriba
          if (pitch) inp.pitch = pitch;
          if (k("ShiftLeft", "ShiftRight")) { kbThrottle = Math.min(1, kbThrottle + dt * 0.6); kbThrottleUsed = true; }
          if (k("ControlLeft", "ControlRight")) { kbThrottle = Math.max(0, kbThrottle - dt * 0.6); kbThrottleUsed = true; }
          if (kbThrottleUsed) inp.throttle = kbThrottle;
        }
        return inp;
      };
      const fwd = new THREE.Vector3();

      // Spawn marker (visible in pick phase)
      const markerGeo = new THREE.SphereGeometry(1.2, 12, 12);
      const markerMat = new THREE.MeshStandardMaterial({
        color: 0xffcc33,
        emissive: 0xaa6600,
        emissiveIntensity: 0.4,
      });
      const spawnMarker = new THREE.Mesh(markerGeo, markerMat);
      spawnMarker.visible = false;
      spawnMarker.position.set(0, 2, 0);
      scene.add(spawnMarker);

      sceneApiRef.current = {
        THREE,
        scene,
        camera,
        orbit,
        renderer,
        city,
        heightGrid: meshes.heightGrid,
        spawnMarker,
      };

      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();

      const pickSpawn = (clientX: number, clientY: number) => {
        if (playModeRef.current === "orbit" || phaseRef.current !== "pick") return;
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
        pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointer, camera);
        const hits = raycaster.intersectObject(meshes.terrain, false);
        if (!hits.length) return;
        const p = hits[0].point;
        spawnMarker.position.set(p.x, p.y + 1.5, p.z);
        spawnMarker.visible = true;
        telemetryRef.current = { x: p.x, z: p.z, heading: 0, speed: 0, agl: 0, elev: p.y };

        // Start vehicle
        vehicleRef.current?.dispose();
        const mode = playModeRef.current as "car" | "plane";
        const vehicle = createVehicleController(mode, city, meshes.heightGrid, scene, {
          surfacesAt: meshes.surfacesAt,
          tunnelQuery: meshes.tunnelAt,
          ribbonAt: meshes.ribbonAt,
        });
        const y = mode === "car" ? p.y + 0.5 : p.y + 12;
        vehicle.spawnAt(p.x, y, p.z, 0);
        vehicleRef.current = vehicle;
        spawnMarker.visible = false;
        orbit.enabled = false;
        setPhase("drive");
        phaseRef.current = "drive";
        inputRef.current = { ...EMPTY_INPUT };
      };

      const onPointerUp = (e: PointerEvent) => {
        // Ignore UI taps (HUD is outside canvas, but safety: only canvas)
        if (e.target !== renderer.domElement) return;
        if (playModeRef.current === "orbit") return;
        if (phaseRef.current === "pick") {
          pickSpawn(e.clientX, e.clientY);
        }
      };
      renderer.domElement.addEventListener("pointerup", onPointerUp);

      const onResize = () => {
        if (!hostRef.current) return;
        const w = hostRef.current.clientWidth;
        const h = hostRef.current.clientHeight;
        camera.aspect = w / Math.max(h, 1);
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      };
      onResize();
      const ro = new ResizeObserver(onResize);
      ro.observe(host);

      const timer = new THREE.Timer();
      timer.connect(document);
      let raf = 0;
      let last = performance.now();
      const loop = () => {
        if (dead) return;
        raf = requestAnimationFrame(loop);
        timer.update();
        const now = performance.now();
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;

        const mode = playModeRef.current;
        if (mode !== "orbit" && phaseRef.current === "drive" && vehicleRef.current) {
          const veh = vehicleRef.current;
          const prev = telemetryRef.current;
          veh.update(dt, keys.size ? keyboardInput(dt, mode) : inputRef.current);
          updateFollowCamera(camera, veh.group, mode, dt, meshes.tunnelAt);
          // Telemetría para el HUD (heading: grados horarios desde el norte; norte = −z)
          const pos = veh.getPosition();
          fwd.set(0, 0, 1).applyQuaternion(veh.group.quaternion);
          const ground = meshes.heightGrid ? sampleHeight(meshes.heightGrid, pos.x, -pos.z) : 0;
          const inst = dt > 0 ? Math.hypot(pos.x - prev.x, pos.z - prev.z) / dt : 0;
          telemetryRef.current = {
            x: pos.x,
            z: pos.z,
            heading: (Math.atan2(fwd.x, -fwd.z) * 180) / Math.PI,
            speed: prev.speed * 0.8 + inst * 0.2, // suavizado
            agl: Math.max(0, pos.y - ground),
            elev: ground,
          };
        } else {
          orbit.update();
        }
        meshes.update?.(timer.getElapsed());
        renderer.render(scene, camera);
      };
      loop();

      if (dead) {
        cancelAnimationFrame(raf);
        ro.disconnect();
        timer.dispose();
        orbit.dispose();
        vehicleRef.current?.dispose();
        skyGeo.dispose();
        skyMat.dispose();
        skyTex.dispose();
        disposeCityMeshes(meshes);
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
        return;
      }

      onReadyRef.current(meshes.stats);
      const group = meshes.group;
      const filename = cityFilename(city.placeName);
      onExportReadyRef.current(async () => {
        const buf = await exportGroupToGlb(group);
        downloadBuffer(buf, filename);
      });
      onDumpReadyRef.current?.(async () => {
        const { buildCityDump, cityDumpFilename, downloadDump } = await import("@/lib/city/city-dump");
        const st = useStudio.getState();
        const lines = buildCityDump(city, meshes, {
          "capas visibles": layersRef.current,
          "satélite": st.satellite,
          "modo realista": st.realistic,
          "IA de edificios": st.aiBuildings,
          "colores de calle": st.streetColors,
          "tamaño de caja (m)": st.boxSizeM,
        });
        return downloadDump(lines, cityDumpFilename(city.placeName));
      });

      cleanup = () => {
        cancelAnimationFrame(raf);
        ro.disconnect();
        timer.dispose();
        orbit.dispose();
        renderer.domElement.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("keyup", onKeyUp);
        timeOfDayRef.current = null;
        gamePackRef.current = null;
        minimapRef.current = null;
        vehicleRef.current?.dispose();
        vehicleRef.current = null;
        sceneApiRef.current = null;
        applyLayersRef.current = null;
        markerGeo.dispose();
        markerMat.dispose();
        skyGeo.dispose();
        skyMat.dispose();
        skyTex.dispose();
        disposeCityMeshes(meshes);
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
      };
    })().catch((err) => {
      if (!dead) onErrorRef.current(err instanceof Error ? err.message : "Viewer failed to start.");
    });

    return () => {
      dead = true;
      onExportReadyRef.current(null);
      onDumpReadyRef.current?.(null);
      cleanup();
    };
  }, [city, satellite, realisticKey]);

  if (!city) {
    return (
      <div className={cn("flex h-full items-center justify-center bg-map text-sm text-muted", className)}>
        Generate a city to inspect the model.
      </div>
    );
  }

  return (
    <div
      className={cn("no-touch-callout relative h-full min-h-0 w-full bg-map", className)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div ref={hostRef} className="absolute inset-0" />
      <VehicleHud mode={playMode} phase={phase} onMode={handleMode} onInput={handleInput} />
      <GameHud
        mode={playMode}
        driving={playMode !== "orbit" && phase === "drive"}
        telemetryRef={telemetryRef}
        minimapRef={minimapRef}
        hour={hour}
        onHour={setHour}
        onExportPack={async () => {
          try {
            await gamePackRef.current?.();
          } catch (e) {
            toast.error(e instanceof Error ? e.message : "Game pack export failed.");
          }
        }}
      />
    </div>
  );
}
