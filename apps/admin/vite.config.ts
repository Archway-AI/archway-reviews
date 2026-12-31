import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import {
  ADMIN_CLIENT_INDEX_FILE,
  ADMIN_CLIENT_OUT_DIR,
  ADMIN_DEFAULT_PORT,
} from "./src/studio/build-contract.ts";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: ADMIN_CLIENT_OUT_DIR,
    emptyOutDir: true,
    manifest: true,
    target: "es2023",
    rollupOptions: { input: ADMIN_CLIENT_INDEX_FILE },
  },
  server: {
    proxy: { "/api": `http://localhost:${ADMIN_DEFAULT_PORT}` },
  },
});
