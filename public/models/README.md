# Modelos propios (ONNX)

Aquí va el modelo que entrenan ustedes (ver `ml/README.md`):

- `building-net.onnx` / `.json` — edificios
- `facade-net.onnx` / `.json` — fachadas
- `road-net.onnx` / `.json` — vías (RoadNet, entrenado con `ml/notebooks/roads.ipynb`: IoU 0.595, F1 0.746, umbral 0.6, Overture 2026-11-18.0)

Sin estos dos archivos, el interruptor "IA propia de edificios" avisa y la app sigue con los datos normales.

## Vegetación (árboles y césped 3D)
Los modelos van incrustados en `src/lib/city/nature/vegetation-assets.ts` (base64, carga diferida), así no dependen de que
los `.glb` se publiquen como archivos estáticos. Árbol: 3 variantes en 2 niveles de detalle; césped: un parche.
Salen de modelos originales (Draco/WebP/spec-gloss) convertidos a glTF estándar y simplificados.
