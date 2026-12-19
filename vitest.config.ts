import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // PGlite boots a full Postgres in WebAssembly; the first test in a file can take several seconds.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ["test/setup.ts"],
  },
});
