#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const args = process.argv.slice(2);
const appDir = path.resolve(__dirname, "..");

const HELP = `fix-storage: see what is filling your Mac's disk and clear what is safe to clear.

Usage: fix-storage [options]

  (no options)   Open the interactive view. Needs a terminal with kitty
                 graphics (Ghostty, kitty, iTerm2, WezTerm); other terminals
                 get a simpler character view.
  --dry-run      Interactive view, but clearing only pretends: nothing is deleted.
  --demo         Interactive view on a made-up disk. Reads and deletes nothing.
  --plain        Print a text summary and exit. Deletes nothing.
  --json         Print the summary as JSON and exit. Deletes nothing.
  -h, --help     Show this help.

For scripts and agents (JSON, never deletes):
  --json --root PATH [--root PATH ...]
                 Scan whole volumes or folders, side by side, and print their
                 biggest things, each labeled junk/unused/system/yours with a
                 reason and the last-used date. Options:
                 --top N (15)  --min-gb G (1)  --depth D (8)  --timeout S (900)
                 --fast     reuse the last --fast scan where nothing seems to
                            have moved; walk again the places agents and builds
                            churn in and folders whose date changed. Reused
                            sizes may be stale ("fast" in the output says how
                            much). Keeps its cache in ~/.cache/fix-storage.
  --browse PATH  Everything directly inside PATH, sized and labeled, biggest
                 first. Options: --top N (200)  --min-gb G (0)  --timeout S
  --engine auto|fastdu|du
                 What measures --root and --browse: the native walker (fastdu),
                 or standard du. auto (default) picks fastdu when built.
  [--root PATH ...] --check PATH ...
                 fix-storage's own verdict on removing each PATH: category,
                 label, why it cannot be removed (or null), and whether it
                 would be deleted for good (caches, Trash) or moved to the Trash.
`;

if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(HELP);
  process.exit(0);
}

const known = new Set(["--dry-run", "--demo", "--plain", "--json", "--fast"]);
const valued = new Set(["--root", "--top", "--min-gb", "--depth", "--timeout", "--engine", "--browse"]);
const checkAt = args.indexOf("--check");
const options = checkAt >= 0 ? args.slice(0, checkAt) : args;
const unknown = options.find((arg, i) => !known.has(arg) && !valued.has(arg) && !valued.has(options[i - 1]));
if (unknown) {
  process.stderr.write(`fix-storage: unknown option ${unknown}\n\n${HELP}`);
  process.exit(2);
}

const scripted = ["--plain", "--json", "--browse", "--fast", "--engine"].some((flag) => args.includes(flag));
if (scripted || checkAt >= 0 || !process.stdout.isTTY) {
  require(path.join(appDir, "dist", "plain.js"))
    .runPlain(args)
    .catch((error) => {
      process.stderr.write(`fix-storage: ${error && error.message ? error.message : error}\n`);
      process.exit(1);
    });
} else {
  const pixel = require.resolve("@zenbu-labs/pixel/package.json", { paths: [appDir] });
  const bin = path.join(path.dirname(pixel), "dist", "bin.js");
  const result = spawnSync(process.execPath, [bin, appDir, "--", ...args], { stdio: "inherit" });
  process.exit(result.status === null ? 1 : result.status);
}
