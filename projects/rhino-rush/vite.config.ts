import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, normalizePath } from "vite";

const path = (relative: string) => normalizePath(fileURLToPath(new URL(relative, import.meta.url)));

export default defineConfig({
  root: path("./frontend/"),
  plugins: [react()],
  resolve: {
    // The shared Commons files resolve their packages here, because CI installs only this project.
    dedupe: ["react", "react-dom", "@ui-sdk/core", "@ui-sdk/react"],
    alias: { "@commons": path("../commons/web/src") },
  },
});
