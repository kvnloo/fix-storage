// Compiles native/fastdu.c into dist/bin/fastdu on macOS. Everywhere else, and without a compiler, there is
// nothing to do: fix-storage then measures with du.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "native", "fastdu.c");
const output = join(root, "dist", "bin", "fastdu");

if (process.platform !== "darwin") process.exit(0);
// Without the command line tools /usr/bin/clang only opens an install dialog.
if (spawnSync("/usr/bin/xcode-select", ["-p"]).status !== 0) {
  console.warn("fastdu: no command line tools (xcode-select --install); fix-storage will use du");
  process.exit(0);
}

mkdirSync(dirname(output), { recursive: true });
rmSync(output, { force: true });
const flags = ["-O2", "-pthread", "-Wall", "-Wextra", "-mmacosx-version-min=11.0", source, "-o", output];
const compile = (arch) => spawnSync("/usr/bin/clang", [...arch, ...flags], { encoding: "utf8" });
// Universal, so a package built on one kind of Mac runs on both; this machine's own kind if that fails.
let built = compile(["-arch", "arm64", "-arch", "x86_64"]);
if (built.status !== 0) built = compile([]);
if (built.stderr) process.stderr.write(built.stderr);
if (built.status !== 0) {
  rmSync(output, { force: true });
  console.warn("fastdu: did not compile; fix-storage will use du");
}
