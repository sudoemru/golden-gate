/** The npm package name of the gate. The CLI command stays `opengate` (package.json `bin`). */
export const PACKAGE_NAME = "@sudoemru/open-gate";
/** The unscoped name used up to 0.9.0-beta.30 (npm refused it as too similar to an existing package). */
export const LEGACY_PACKAGE_NAME = "open-gate";
/** `npm pack` turns `@scope/name` into `scope-name`: the tarball file name prefix. */
export const TARBALL_PREFIX = "sudoemru-open-gate";
/** The registry document URL of the package (a scoped name needs its slash encoded). */
export const REGISTRY_URL = "https://registry.npmjs.org/@sudoemru%2fopen-gate";
