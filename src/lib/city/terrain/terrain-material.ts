/**
 * Mezcla por pendiente: la foto satelital es cenital, así que en caras empinadas (taludes, cortes, laderas) se
 * estira en "cascadas". Donde la superficie se inclina, el color de la foto se mezcla con roca/suelo procedural
 * (conserva el tono y la luminosidad de la foto, pero con grano en 3D). Las calzadas planas no se tocan.
 * Se aplica al material del terreno y a sus clones (calzadas, taludes de túnel).
 */
import * as THREE from "three";

export function applySlopeBlend(mat: THREE.MeshStandardMaterial): void {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vSbN;\nvarying vec3 vSbP;")
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nvSbN = normalize(mat3(modelMatrix) * normal);\nvSbP = (modelMatrix * vec4(position, 1.0)).xyz;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vSbN;
varying vec3 vSbP;
float sbSteep = 0.0;
float sbH(vec3 p){ return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float sbN(vec3 p){
  vec3 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(mix(sbH(i),sbH(i+vec3(1,0,0)),f.x), mix(sbH(i+vec3(0,1,0)),sbH(i+vec3(1,1,0)),f.x), f.y),
             mix(mix(sbH(i+vec3(0,0,1)),sbH(i+vec3(1,0,1)),f.x), mix(sbH(i+vec3(0,1,1)),sbH(i+vec3(1,1,1)),f.x), f.y), f.z);
}`,
      )
      .replace(
        "#include <map_fragment>",
        `#include <map_fragment>
{
  vec3 wn = normalize(vSbN);
  float up = wn.y;
  // Detalle de grano en espacio-mundo: la foto satelital se ve borrosa de cerca, esto devuelve textura.
  float dn = 0.6 * sbN(vSbP * 5.0) + 0.4 * sbN(vSbP * 17.0);
  diffuseColor.rgb *= 0.9 + 0.2 * dn;
  float steep = smoothstep(0.94, 0.70, up);          // empieza hacia ~20°, completo hacia ~45° (la foto ya se estira desde ~30°)
  sbSteep = steep;
  if (steep > 0.001) {
    // Mezcla triplanar: ruido muestreado en los tres ejes para que no se estire en ninguna cara.
    vec3 w3 = pow(abs(wn), vec3(4.0)); w3 /= (w3.x + w3.y + w3.z);
    float nx = 0.55 * sbN(vSbP.zyz * vec3(0.35, 0.35, 0.35)) + 0.30 * sbN(vSbP.zyz * 1.1) + 0.15 * sbN(vSbP.zyz * 3.3);
    float ny = 0.55 * sbN(vSbP.xzx * 0.35) + 0.30 * sbN(vSbP.xzx * 1.1) + 0.15 * sbN(vSbP.xzx * 3.3);
    float nz = 0.55 * sbN(vSbP.xyx * 0.35) + 0.30 * sbN(vSbP.xyx * 1.1) + 0.15 * sbN(vSbP.xyx * 3.3);
    float n = nx * w3.x + ny * w3.y + nz * w3.z;
    float strata = 0.5 + 0.5 * sin(vSbP.y * 2.1 + n * 4.0);              // vetas horizontales sutiles
    float lum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
    vec3 soil = vec3(0.54, 0.44, 0.33), rock = vec3(0.60, 0.54, 0.47);
    vec3 base = mix(soil, rock, smoothstep(0.35, 0.8, steep) * (0.6 + 0.4 * n));
    // Caras casi verticales (muros de contención / cortes de ladera): hormigón con juntas de encofrado.
    float wall = smoothstep(0.45, 0.12, up);
    float form = smoothstep(0.02, 0.0, abs(fract(vSbP.y * 0.62) - 0.5) - 0.485);
    vec3 conc = vec3(0.60, 0.58, 0.54) * (0.85 + 0.3 * n) * (1.0 - 0.18 * form);
    base = mix(base, conc, wall * 0.75);
    // Detalle fino y estrías de erosión (de cerca): sin esto la ladera es una mancha lisa y oscura.
    float dfar = 1.0 - smoothstep(70.0, 230.0, length(vViewPosition));
    float gully = sbN(vec3(vSbP.x * 0.9 + vSbP.z * 0.9, vSbP.y * 0.07, vSbP.x * 0.35 - vSbP.z * 0.35));
    float chip = 0.6 * sbN(vSbP * 6.5) + 0.4 * sbN(vSbP * 21.0);
    base *= 1.0 - 0.32 * smoothstep(0.52, 0.80, gully) * dfar;          // cárcavas / surcos de escorrentía
    base *= 1.0 + (smoothstep(0.25, 0.75, chip) - 0.5) * 0.55 * dfar;   // grava y lascas
    base *= 0.84 + 0.62 * n + 0.14 * strata;
    base *= 0.6 + 0.8 * lum;                                              // conserva la luminosidad de la foto
    base = mix(base, base * diffuseColor.rgb * 1.8, 0.2);                // y algo de su tono
    diffuseColor.rgb = mix(diffuseColor.rgb, base, steep * 0.97);
  }
}`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
// El mapa emisivo es la foto satelital sin mezclar: en pendientes se estira en "cascadas", se apaga.
totalEmissiveRadiance *= (1.0 - sbSteep * 0.97);`,
      );
  };
  mat.customProgramCacheKey = () => "slope-blend-v4";
  mat.needsUpdate = true;
}
