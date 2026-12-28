/**
 * Detalle procedural «fotorrealista» del asfalto y la pintura vial. Todo en espacio-mundo (sin texturas nuevas ni
 * geometría extra) y con desvanecimiento por distancia para que NO parpadee/brille de lejos:
 *  · variación macro de tono (repavimentados, tramos desgastados)       · parches de bacheo con borde nítido
 *  · grietas finas (curvas de nivel de un ruido)                         · manchas de aceite / goma
 *  · charcos tenues con brillo especular (rugosidad baja)                · grano de árido con relieve (normal)
 *  · pintura vial descascarada                                           · fresnel/brillo rasante del asfalto
 */
import type * as THREE from "three";

const NOISE = `
varying vec3 vAsP;
float asH(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float asN(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(asH(i), asH(i+vec2(1.0,0.0)), f.x), mix(asH(i+vec2(0.0,1.0)), asH(i+vec2(1.0,1.0)), f.x), f.y);
}
float asWet = 0.0;
`;

const VERT = (s: string) =>
  s.replace("#include <common>", "#include <common>\nvarying vec3 vAsP;")
   .replace("#include <begin_vertex>", "#include <begin_vertex>\nvAsP = (modelMatrix * vec4(position, 1.0)).xyz;");

export function applyAsphaltDetail(mat: THREE.MeshStandardMaterial): void {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = VERT(shader.vertexShader);
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\n" + NOISE)
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
{
  vec2 w = vAsP.xz;
  float dist = length(vViewPosition);
  float near = 1.0 - smoothstep(45.0, 190.0, dist);   // detalle fino: solo de cerca (evita parpadeo lejano)
  float macro = asN(w * 0.045) * 0.6 + asN(w * 0.13) * 0.4;
  diffuseColor.rgb *= 0.88 + 0.24 * macro;               // repavimentados / desgaste a gran escala
  float asPatch = smoothstep(0.66, 0.675, asN(w * 0.12 + 7.3));
  diffuseColor.rgb *= 1.0 - 0.16 * asPatch;                // parches de bacheo
  float stain = smoothstep(0.72, 0.92, asN(w * 0.33 + 11.0));
  diffuseColor.rgb *= 1.0 - 0.28 * stain;                // manchas de aceite y goma
  asWet = smoothstep(0.76, 0.84, asN(w * 0.09 + 3.0)) * (1.0 - 0.5 * asPatch);
  diffuseColor.rgb *= 1.0 - 0.22 * asWet;                // charcos: más oscuros
  if (near > 0.01) {
    float cr = asN(w * 1.25 + 3.1) * 0.65 + asN(w * 3.4) * 0.35;
    float crack = 1.0 - smoothstep(0.0, 0.011, abs(cr - 0.5));
    crack *= smoothstep(0.45, 0.62, asN(w * 0.21 + 5.0));   // solo en algunas zonas
    diffuseColor.rgb *= 1.0 - 0.45 * crack * near;
    float grit = asN(w * 40.0);
    diffuseColor.rgb *= 1.0 + (grit - 0.5) * 0.16 * near;   // grano de árido
  }
}`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.22, asWet * 0.85);   // charcos reflejan el cielo`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        `#include <normal_fragment_maps>
{
  float nr = 1.0 - smoothstep(30.0, 120.0, length(vViewPosition));
  if (nr > 0.01) {
    vec2 w = vAsP.xz; const float e = 0.012;
    float h0 = asN(w * 22.0) * 0.6 + asN(w * 61.0) * 0.4;
    float hx = asN((w + vec2(e, 0.0)) * 22.0) * 0.6 + asN((w + vec2(e, 0.0)) * 61.0) * 0.4;
    float hz = asN((w + vec2(0.0, e)) * 22.0) * 0.6 + asN((w + vec2(0.0, e)) * 61.0) * 0.4;
    vec3 gv = (viewMatrix * vec4(hx - h0, 0.0, hz - h0, 0.0)).xyz;
    normal = normalize(normal - gv * (0.9 * nr * (1.0 - asWet)));   // relieve del grano (charcos lisos)
  }
}`,
      );
  };
  mat.customProgramCacheKey = () => "asphalt-detail-v1";
  mat.needsUpdate = true;
}

/** Pintura vial descascarada (desaparece a trozos, como la real). Solo de cerca; de lejos, pintura intacta. */
export function applyMarkingWear(mat: THREE.MeshStandardMaterial): void {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = VERT(shader.vertexShader);
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\n" + NOISE)
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
{
  float d = length(vViewPosition);
  float k = 1.0 - smoothstep(40.0, 130.0, d);
  float wear = asN(vAsP.xz * 4.5) * 0.55 + asN(vAsP.xz * 17.0) * 0.45;
  if (k > 0.01 && wear > 0.80) discard;
  diffuseColor.rgb *= 0.9 + 0.1 * asN(vAsP.xz * 9.0);
}`,
      );
  };
  mat.customProgramCacheKey = () => "marking-wear-v1";
  mat.needsUpdate = true;
}
