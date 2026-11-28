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
  float up = normalize(vSbN).y;
  float steep = smoothstep(0.86, 0.58, up);          // empieza hacia ~30°, completo hacia ~55°
  if (steep > 0.001) {
    float n = 0.55 * sbN(vSbP * 0.35) + 0.30 * sbN(vSbP * 1.1) + 0.15 * sbN(vSbP * 3.3);
    float strata = 0.5 + 0.5 * sin(vSbP.y * 2.1 + n * 4.0);              // vetas horizontales sutiles
    float lum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
    vec3 soil = vec3(0.43, 0.36, 0.28), rock = vec3(0.50, 0.46, 0.41);
    vec3 base = mix(soil, rock, smoothstep(0.35, 0.8, steep) * (0.6 + 0.4 * n));
    base *= 0.62 + 0.55 * n + 0.12 * strata;
    base *= 0.55 + 0.9 * lum;                                             // conserva la luminosidad de la foto
    base = mix(base, base * diffuseColor.rgb * 1.8, 0.25);               // y algo de su tono
    diffuseColor.rgb = mix(diffuseColor.rgb, base, steep * 0.9);
  }
}`,
      );
  };
  mat.customProgramCacheKey = () => "slope-blend-v1";
  mat.needsUpdate = true;
}
