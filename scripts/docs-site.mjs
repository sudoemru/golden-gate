#!/usr/bin/env node
/** Render docs/ to docs-site/ (gitignored). Zero dependencies. */
import { ROOT, buildSite } from "./docs-lib.mjs";
const written = buildSite(ROOT);
console.log(`docs-site: ${written.length} pages in docs-site/`);
