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
                 Scan a whole volume or folder with one du pass and print its
                 biggest things, each labeled junk/unused/system/yours with a
                 reason and the last-used date. Options:
                 --top N (15)  --min-gb G (1)  --depth D (6)  --timeout S (900)
  [--root PATH ...] --check PATH ...
                 fix-storage's own verdict on removing each PATH: category,
                 label, why it cannot be removed (or null), and whether it
                 would be deleted for good (caches, Trash) or moved to the Trash.
`;

if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(HELP);
  process.exit(0);
}

const known = new Set(["--dry-run", "--demo", "--plain", "--json"]);
const valued = new Set(["--root", "--top", "--min-gb", "--depth", "--timeout"]);
const checkAt = args.indexOf("--check");
const options = checkAt >= 0 ? args.slice(0, checkAt) : args;
const unknown = options.find((arg, i) => !known.has(arg) && !valued.has(arg) && !valued.has(options[i - 1]));
if (unknown) {
  process.stderr.write(`fix-storage: unknown option ${unknown}\n\n${HELP}`);
  process.exit(2);
}

if (args.includes("--plain") || args.includes("--json") || checkAt >= 0 || !process.stdout.isTTY) {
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
