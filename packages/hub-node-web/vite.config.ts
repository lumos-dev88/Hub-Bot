import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  build: {
    outDir: "dist",
    chunkSizeWarningLimit: 500,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /node_modules\/(react|react-dom|scheduler)\//,
              priority: 40,
            },
            {
              name: "vendor-radix",
              test: /node_modules\/(radix-ui|@radix-ui)\//,
              priority: 30,
            },
            {
              name: "vendor-icons",
              test: /node_modules\/lucide-react\//,
              priority: 20,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5174,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:9910",
        changeOrigin: true,
      },
      "/health": {
        target: "http://127.0.0.1:9910",
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://127.0.0.1:9910",
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
