import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: "/dumpbox/",
  plugins: [react()],
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
      },
    },
  },
  server: {
    host: "0.0.0.0",
    port: 3070,
    proxy: {
      // The SPA is built with base "/dumpbox/" and calls "/dumpbox/api/...".
      // Strip the prefix so the dev backend sees the same routes as production.
      "/dumpbox/api": {
        target: "http://127.0.0.1:3007",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/dumpbox/, "")
      },
      // Keep direct /api calls working for tools that bypass the SPA base.
      "/api": {
        target: "http://127.0.0.1:3007",
        changeOrigin: true
      }
    }
  }
});
