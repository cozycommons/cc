import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { appManifest } from "./scripts/app-manifest.ts";

export default defineConfig({
  root: "frontend",
  plugins: [react(), appManifest()],
  resolve: {
    alias: { "@cozy/design-system": new URL("../../packages/design-system", import.meta.url).pathname },
  },
});
