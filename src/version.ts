import { createRequire } from "node:module";

/**
 * The version that wrote a run. Read from `package.json` rather than typed twice, because
 * a constant that drifts from the manifest is worse than no constant: every journal would
 * then claim a version that never existed.
 *
 * `../package.json` resolves to the package root from both `src/` and `dist/`, which is
 * exactly the one-level-deep assumption this relies on.
 */
const require = createRequire(import.meta.url);

export const VERSION: string = (require("../package.json") as { version: string }).version;
