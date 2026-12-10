import { defineConfig } from "vite"

// Relative base so the build works from any GitHub Pages path.
export default defineConfig({ base: "./", build: { outDir: "dist", target: "es2022" } })