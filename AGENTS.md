# CityGLB — guía de trabajo (léela primero)

Mantenedor único: Claude. Este archivo existe para retomar el proyecto en frío sin releer el código.
Mantenlo corto y verdadero: si cambias la estructura, actualiza esta página en el mismo commit.

**Qué es:** dado un bbox sobre un mapa, descarga edificios/vías/agua/elevación (Overture + OSM + DEM +
satélite), genera una ciudad 3D con three.js, la muestra (orbitar / conducir coche o avión) y la exporta a `.glb`.
Stack: TanStack Start + React 19 + Vite 8 + three + zustand + onnxruntime-web. Idioma de comentarios: español.

## Comandos (en este orden de uso)

| Comando | Para qué |
|---|---|
| `npm run verify` | **Antes de dar algo por terminado.** tsc + eslint + tests + escenas sintéticas + build (~35 s). `--fast` salta el build. |
| `npm run dev` | Servidor en `0.0.0.0:8080` (puerto fijo: contrato de la vista previa). |
| `npm run check:scenes` | Escenas sintéticas con invariantes de calidad (calles, puentes, túneles, árboles). Es la red de seguridad de la geometría. |
| `npm run prune-imports [ruta…]` | Quita imports sin uso (basado en tsc). Úsalo tras mover/extraer código. |
| `npm run test:ml` | Tests de datos de ML en Python (sin torch ni red). |
| `npm run lint:fix` | Autofix de eslint. |
| `npm run test:core` / `test:platform` | Tests del proyecto / tests de la plataforma (ver «Plataforma»). |

No hay navegador en el entorno de trabajo: **la UI/WebGL no se puede probar aquí**. Por eso las refactorizaciones de
componentes deben ser mecánicas (extraer sin cambiar lógica) y cubiertas por `tsc` + build. Dilo siempre al entregar.

## Mapa del código

```
src/
  routes/            __root.tsx (shell HTML, auth provider) · index.tsx → <StudioShell/>
  store/studio.ts    ÚNICO store (zustand): bbox, estado, ciudad, capas, opciones IA/realista, pipeline "Generate"
  components/
    studio-shell.tsx   layout: mapa ⇄ modelo + panel
    city-viewer.tsx    visor three.js (efecto grande, estado en refs a propósito) · usa viewer/scene-setup.ts
    viewer/            scene-setup.ts: createSky / createRenderer / createLights
    control-panel.tsx · map-picker.tsx (leaflet) · game-hud.tsx · vehicle-hud.tsx · ui/ (shadcn)
  lib/city/          TODO el dominio. Un directorio por responsabilidad (abajo)
  lib/debug-log.ts   dlog/timed/timedAsync + volcado de sesión (lo usa todo el pipeline)
ml/                  entrenamiento Python → public/models/*.onnx (ver ml/README.md)
  kit/                 base común: teselas con caché, trainer rápido (T4), export ONNX con paridad
  roads/               RoadNet: labels (Overture→máscara 3 estados), build (dataset), model
  veg/                 VegNet: labels (CHM+cobertura+edificios+vías), build (dataset), model (3 clases + altura)
  notebooks/           roads.ipynb, vegetation.ipynb (Colab) generados por make_notebook.py; tests/ = datos sin torch
scripts/             herramientas: verify, prune-imports + andamiaje de plataforma (abajo)
```

### `src/lib/city/` — flujo de datos y dónde vive cada cosa

```
data/      descarga y parseo      fetch-city (server fn) · overpass+parse-osm · fetch-overture+parse-overture
                                  duckdb-client · tiles (por teselas) · satellite · prefetch · land-data · mapillary(.server)
core/      sin dependencias       types · attachments (WeakMap: datos derivados NO serializables, p. ej. máscara de VegNet) · config (cfg: TODAS las constantes de ajuste) · geo · presets · simplify · height · filename
terrain/   relieve                elevation (DEM→HeightGrid) · despike · flatten (aplana calles/manzanas) · terrain-material · terrain-geometry
roads/     vías                   roads · road-spec · road-marks · road-surface · ribbons · bridges · tunnels
buildings/ edificios              building-geometry (extrusión, techos, color) · roofs · roof-data · facade-materials · window-textures
nature/    entorno                vegetation(+gl, +assets base64 de 500 KB, carga diferida) · water(+material) · sky
ai/        modelos ONNX           ai-schema (clases) · building-net · facade-net · ort-session · ai-enrich · street-enrich/select/color
scene/     ensamblado             build-scene (buildCityMeshes: orquesta todo) · scene-types · scene-checks (npm run check:scenes)
game/      demo jugable           vehicle · minimap · game-pack (export para motores)
export/    salidas                export-glb · city-dump (volcado .txt de depuración)
```

Pipeline: `store.generate()` → `data/*` (CityData: edificios, vías, agua, extent) → enriquecimiento IA opcional (`ai/*`)
→ `CityViewer` → `scene/build-scene.buildCityMeshes` (terreno → aplanado → vías/puentes/túneles → edificios → agua → vegetación)
→ `CityMeshes` (`scene-types.ts`) → render / `export/export-glb`.

**Convención de imports:** dentro de una carpeta `./x`; entre carpetas `../carpeta/x`; desde fuera de `city/`
`@/lib/city/<carpeta>/<archivo>`. Sin barrels (`index.ts`): rompen los imports dinámicos que parten el bundle
(`vegetation-assets`, `build-scene`, `export-glb`, `sky` se cargan en diferido; no los importes estáticamente desde el visor).

## Invariantes y trampas (lo que más duele olvidar)

- **Ejes:** coordenadas locales en metros. Los features usan `z = -norte`; `HeightGrid.zs` usa `+norte`.
  Para altura en un feature: `terrain-geometry.heightAtFeature(grid, x, zFeat)` (hace el signo por ti).
- **Sincronía TS ⇄ Python:** `ai/ai-schema.ts` ⇄ `ml/common.py` (clases); `ai/street-select.ts`+`street-color.ts` ⇄ `ml/street.py`;
  `OVERTURE_RELEASE` en `data/parse-overture.ts` ⇄ `ml/build_dataset.py`. Overture RETIRA releases: el visor (`resolveRelease`) y `ml/kit/overture.py` (roads/veg) descubren el más reciente que exista; `build_dataset.py`/`build_facade_dataset.py` (scripts antiguos) siguen con la constante fija.
- `ml/roads/labels.py` `road_width` ⇄ `roads/roads.ts` `roadWidth`; `ml/kit/config.py` OVERTURE_RELEASE ⇄ `parse-overture.ts`; `ml/roads/model.py` SIZE/M_PER_PX ⇄ `road-net.json` (el visor lee `input_size`/`m_per_px`/`threshold` del .json).
- `ml/veg/labels.py` COVER/H_SCALE ⇄ `nature/vegetation.ts` COVER y `ai/veg-net.ts` (canales de salida: clases del .json + altura en m; altura en uint8 = m×4).
- **`CityData` debe seguir siendo serializable** (lo devuelven server functions): nada de funciones dentro; usar `core/attachments.ts`.
- **Modelos:** `public/models/*.onnx|json` (building-net, facade-net, road-net, veg-net). Si `INPUT_SIZE`/`WINDOW_M` cambian hay que reentrenar (el visor los lee del `.json`).
- **Constantes de ajuste** van en `core/config.ts` (`cfg`), no dispersas. Nada de `localStorage` fuera de lo existente.
- **Server functions** (`createServerFn`): `fetch-city`, `fetch-overture`, `mapillary`. Los archivos `*.server.ts` no pueden importarse desde cliente.
- **Calidad de geometría:** tras tocar `terrain/`, `roads/` o `scene/`, corre `npm run check:scenes`; añade un escenario si arreglas un bug nuevo.
- `scene-checks.ts` se empaqueta con esbuild (devDependency); no lo importes desde la app.

## Plataforma (andamiaje heredado — no es el dominio)

Viene de la plantilla del constructor de apps y **no tiene relación con la ciudad**; tócalo solo si hace falta:
`scripts/{grok-pwa-*,brand-check,preview*,browser-*,with-app-env,app-env-plugin,write-atomic,check-auth-invariant,sign-out-plan,migrate,migration-plan}`,
`src/lib/{auth,app-data,db.ts,preview-host-bridge*,preview-embedder-origin.ts,og}`, `vite.config.ts` (plugins de PWA/auth/PGLite, nitro→vercel), `startup.sh`.

- `npm run test:platform` depende de archivos que **no venían en el zip** (`.grok/skills/og/`, `server/middleware/grok-pwa.ts`,
  `migrations/`, `AGENTS.md` de plantilla): hoy falla con 16 tests por ese motivo, no por código roto. `verify` solo usa `test:core`.
- `src/lib/multiplayer/` (`p2p.ts`) **no lo importa nadie** (código latente). Decide: integrarlo o borrarlo.
- La app no usa auth/DB en el flujo de ciudad; `__root.tsx` solo monta `AuthProvider`.

## Flujo de trabajo

1. `git status` limpio → trabajar en pasos pequeños; commit tras cada paso verde (`npm run verify --fast`).
2. Refactor de estructura: mover con script (imports reescritos), `npm run prune-imports`, `tsc`, `check:scenes`, `build`.
3. Cambios de comportamiento visual: no verificables aquí → pedir al usuario que lo mire y decirlo explícitamente.
4. Archivos > ~400 líneas son candidatos a dividir (hoy: `fetch-overture.ts` 708, `tunnels.ts` 562, `city-viewer.tsx` ~550).

## Modelos nuevos de IA (estado)

- **Vías (RoadNet) y vegetación (VegNet):** hechos de punta a punta. Notebook Colab → `.onnx/.json` → `ai/*-net.ts` → consumo
  (`roads/road-refine.ts`, `nature/vegetation.ts`), con reglas de seguridad probadas en `check:scenes`.
  VegNet es multitarea (suelo/árbol/baja + altura de dosel m); etiquetas = Meta/WRI CHM v1 (predicción, no campo) + Overture; ver `ml/veg/labels.py`.
  **El código de entrenamiento (`ml/kit/trainer.py`, `export.py`, `*/model.py`) y la lectura remota del CHM (`veg/build.ChmReader`) NO se han
  podido ejecutar en el entorno de trabajo (sin torch/GPU/S3)**: la primera corrida en Colab puede destapar errores; arreglarlos ahí.
- **Color/textura de edificios:** pendiente. Reutilizar `ml/kit` y el patrón de `ai/aerial.ts` + `veg-net.ts`.
