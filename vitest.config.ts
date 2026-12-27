import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Not dist/: after a build the compiled copies would run too.
    include: ["test/**/*.test.ts"],
    // PGlite boots a full Postgres in WebAssembly; the first test in a file can take several seconds.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ["test/setup.ts"],
  },
});
