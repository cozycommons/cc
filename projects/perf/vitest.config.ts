import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "worker", include: ["tests/**/*.test.ts"] } },
      { test: { name: "frontend", environment: "jsdom", include: ["frontend/**/*.test.{ts,tsx}"] } },
    ],
  },
});
