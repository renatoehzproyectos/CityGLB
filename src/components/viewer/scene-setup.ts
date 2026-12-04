import type * as ThreeNS from "three";
type Three = typeof ThreeNS;
type Texture = ThreeNS.Texture;

/** Cielo (degradado o atmósfera realista), fondo y niebla. Devuelve lo que el visor libera/anima después. */
export async function createSky(THREE: Three, scene: ThreeNS.Scene, atmosphere: boolean) {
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
  let skyTex: Texture;
  if (atmosphere) {
    const { createSkyTexture } = await import("@/lib/city/nature/sky");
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
  return { skyTex, skyGeo, skyMat, skyMesh };
}

/** WebGLRenderer con reintento de baja potencia; null si el navegador no da contexto WebGL. */
export function createRenderer(THREE: Three, host: HTMLElement, o: { isMobile: boolean; atmosphere: boolean }) {
  const { isMobile, atmosphere } = o;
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
  const renderer =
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
  if (!renderer) return null;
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
  return renderer;
}

/** Luz hemisférica + sol direccional (con sombras si el renderer las admite) + ambiental. */
export function createLights(
  THREE: Three,
  scene: ThreeNS.Scene,
  renderer: ThreeNS.WebGLRenderer,
  o: { span: number; atmosphere: boolean; satellite: boolean; isMobile: boolean },
) {
  const { span, atmosphere, satellite, isMobile } = o;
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
  return { hemi, dir, ambient };
}
