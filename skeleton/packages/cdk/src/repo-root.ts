import { fileURLToPath } from "node:url";

/**
 * The repository root, for the Docker build, Lambda entries and the pnpm lockfile. Join other paths onto it
 * relative to the repository, e.g. `path.join(repoRoot, "packages/scale-to-zero/src/wake-lambda.ts")`.
 *
 * Resolved from this file's location (`packages/cdk/src` or `packages/cdk/dist`), which is the same depth either way.
 */
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
