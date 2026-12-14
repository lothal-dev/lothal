import { defineConfig } from "vite-plus";

// Repo-wide format and lint rules. Packages keep their own build and test config.
export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  lint: {
    plugins: ["typescript", "unicorn", "oxc"],
  },
  run: {
    cache: true,
  },
});
