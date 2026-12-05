/**
 * Datos derivados que NO son serializables (funciones) y por tanto no pueden ir dentro de `CityData`
 * (lo devuelven las funciones de servidor). Se asocian al objeto de datos con un WeakMap:
 * si los datos se clonan, la máscara simplemente no viaja y se usa el detector clásico (degradación segura).
 */
import type { CityData, VegMask } from "./types";

const vegMasks = new WeakMap<object, VegMask>();

/** Clasificación de vegetación por IA (ai/veg-enrich) → la consume nature/vegetation.ts. */
export const setVegMask = (data: CityData, mask: VegMask) => void vegMasks.set(data, mask);
export const getVegMask = (data: CityData): VegMask | undefined => vegMasks.get(data);
