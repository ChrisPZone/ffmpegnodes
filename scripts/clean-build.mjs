// Deletes app build output in src-tauri/target that no build has written for a while.
//
// Cargo keeps one folder per build configuration of a crate (target/<profile>/build/<crate>/<hash>)
// and never removes old ones: every toolchain update or new combination of features, profile or
// test/bin gives new folders, and the app crate's are large (.lib, .pdb, .rlib). Dependencies are
// left alone: their folders aren't rewritten while in use, so their age says nothing.
//
// Removed, per profile (debug, release):
// - build/ffmpegnodes/<hash>: when no file in it changed for --days (default 7)
// - incremental/<dir>: the same (incremental caches of this project's crates only)
// A configuration that is still used but wasn't rebuilt for that long just builds again.
//
// Usage: node scripts/clean-build.mjs [--days N] [--dry-run]
// Runs before every `pnpm tauri …` (the `pretauri` script). Does nothing while cargo or rustc runs.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const daysArg = args.indexOf("--days");
const days = daysArg >= 0 ? Number(args[daysArg + 1]) : 7;
if (!Number.isFinite(days) || days < 0) {
  console.error("--days needs a number");
  process.exit(1);
}

const target = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "target");
const cutoff = Date.now() - days * 86_400_000;

function cargoRunning() {
  const out =
    process.platform === "win32"
      ? execFileSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8" })
      : execFileSync("ps", ["-A", "-o", "comm="], { encoding: "utf8" });
  return /(^|[\\/",])(cargo|rustc)(\.exe)?"?$/im.test(out);
}

/**
 * Newest modification time and total size of the files under dir. Folder times don't count:
 * cargo touches them without building (`cargo clean -p` touched every incremental folder).
 */
function scan(dir) {
  let newest = 0;
  let size = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const s = statSync(join(e.parentPath, e.name));
    newest = Math.max(newest, s.mtimeMs);
    size += s.size;
  }
  return { newest: newest || statSync(dir).mtimeMs, size };
}

function subdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(dir, e.name));
}

if (!existsSync(target)) {
  console.log(`no build output in ${target}`);
  process.exit(0);
}
if (cargoRunning()) {
  console.log("cargo or rustc is running, nothing deleted");
  process.exit(0);
}

let freed = 0;
let count = 0;
for (const profile of ["debug", "release"]) {
  const candidates = [
    ...subdirs(join(target, profile, "build", "ffmpegnodes")),
    ...subdirs(join(target, profile, "incremental")),
  ];
  for (const dir of candidates) {
    const { newest, size } = scan(dir);
    if (newest >= cutoff) continue;
    if (!dryRun) rmSync(dir, { recursive: true, force: true });
    freed += size;
    count++;
  }
}

// Silent when there was nothing to delete: it runs before every `pnpm tauri …`.
if (count > 0 || dryRun) {
  const gib = (freed / 2 ** 30).toFixed(1);
  console.log(
    `clean-build: ${dryRun ? "would delete" : "deleted"} ${count} old build folders, ${gib} GiB (unused for ${days} days)`,
  );
}
