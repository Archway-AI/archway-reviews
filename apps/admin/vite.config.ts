import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
    manifest: true,
    target: "es2023",
    rollupOptions: { input: "index.html" },
  },
  server: {
    proxy: { "/api": "http://localhost:4420" },
  },
});
