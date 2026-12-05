/** Materiales de fachada que entiende el generador de edificios. */
export const FACADE_MATERIALS = ["brick", "concrete", "glass", "stucco", "stone", "metal", "wood"] as const;
export type FacadeMaterial = (typeof FACADE_MATERIALS)[number];
