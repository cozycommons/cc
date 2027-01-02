import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "frontend",
  plugins: [react()],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@cozy/design-system": new URL("../../packages/design-system", import.meta.url).pathname,
      "@cozy/canvas/mount": new URL("../../packages/canvas/mount.jsx", import.meta.url).pathname,
      "@cozy/canvas": new URL("../../packages/canvas", import.meta.url).pathname,
    },
  },
});
