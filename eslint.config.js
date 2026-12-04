// @ts-check
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

export default tseslint.config(
  {
    ignores: [
      "node_modules", "dist", ".output", ".vercel", ".nitro", ".tanstack",
      "src/routeTree.gen.ts", "src/lib/city/nature/vegetation-assets.ts", "ml",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Ruido que no aporta en este proyecto: se vigila con tsc (--noUnusedLocals) y revisión.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "react-hooks/exhaustive-deps": "off", // el visor usa refs a propósito (ver ARCHITECTURE.md)
      "no-empty": ["error", { allowEmptyCatch: true }],
      "prefer-const": "warn",
    },
  },
  {
    files: ["scripts/**/*.mjs", "*.js", "*.config.ts"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
);
