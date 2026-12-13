import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A no-op unless PENNY_FAKE_NOW is set. See test/helpers/fake-clock.mjs.
    setupFiles: ["test/helpers/fake-clock.mjs"],
  },
});
