import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "frontend",
  plugins: [react()],
  resolve: {
    alias: { "@cozy/design-system": new URL("../../packages/design-system", import.meta.url).pathname },
  },
});
