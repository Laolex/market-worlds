import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// The API normally runs on 3001. MW_API_PROXY_TARGET points the dev proxy at another
// API (for example a second, disposable stack used by browser checks).
const apiTarget = process.env.MW_API_PROXY_TARGET ?? "http://127.0.0.1:3001";
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": apiTarget,
      "/collaboration": {
        target: apiTarget.replace(/^http/, "ws"),
        ws: true
      }
    }
  }
});
