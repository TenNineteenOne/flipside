// Database checks: `fv test` (or `npm run check`) runs these against the verify stack's own database.
// Only *.check.ts under the app's own folders: `npm test` and `npm run build` use vitest.config.ts, which
// collects *.test.ts(x) and never these, and .claude/ (verify-flipside-decisions has its own config) is out.
import { defineConfig } from "vitest/config"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  test: {
    environment: "node",
    include: ["**/*.check.ts"],
    exclude: ["node_modules", ".next", ".claude/**"],
    setupFiles: ["lib/feed-queue/check-setup.ts"],
    allowOnly: false, // a stray .only must fail the run, not silently skip the rest
    fileParallelism: false, // one database, and the nightly checks touch every user's rows
    testTimeout: 30_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(here, "./"),
      "server-only": path.resolve(here, "node_modules/next/dist/compiled/server-only/empty.js"),
    },
  },
})
