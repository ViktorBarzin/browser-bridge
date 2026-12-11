import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Every test installs its own fake chrome global and its own fake clock,
    // so nothing here may share state across files.
    isolate: true,
    restoreMocks: true,
  },
});
