#!/usr/bin/env node
// Restores the executable bit on dist/main.js after every tsc run.
//
// Why this exists: package.json's `bin` entry points npm's global shim at
// `dist/main.js` DIRECTLY — there is no wrapper script, so the target file
// itself must be executable. tsc recreates it on every build with the default
// 0644, which silently leaves `/opt/homebrew/bin/meet` (a symlink to it) at
// EACCES. The menu bar app shells out to `meet bin-path` and gets exit 126, so
// Start shows "meet was not found" even though `meet` is on PATH. `dist/` is
// gitignored, so git cannot preserve the mode either — this is the only guard.
import { chmodSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "main.js");

if (existsSync(main)) chmodSync(main, 0o755);
