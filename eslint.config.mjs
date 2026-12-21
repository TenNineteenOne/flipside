import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Stale agent worktrees shouldn't pollute CI.
    ".claude/**",
    // Committed snapshot checked into the repo; not application code.
    "data/genres.json.backup*",
  ]),
  {
    rules: {
      // `_arg` marks a parameter that is unused on purpose (test mocks).
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // The Feed queue has one owner (#288). Outside it: a manual script, and tests that seed the table.
    ignores: ["lib/feed-queue/**", "scripts/backfill-artist-genres.ts", "**/*.test.{ts,tsx}", "**/*.check.ts", "**/*-kit.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "Literal[value='recommendation_cache']", message: "Read and write the Feed queue through FeedQueue (lib/feed-queue)." },
      ],
    },
  },
]);

export default eslintConfig;
