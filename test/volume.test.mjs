// node --test test/  (after npm run build)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const volume = require("../dist/core/volume.js");
const { parseDu, pick, categoryFor, displayPath } = volume;
const { cannotRemove } = require("../dist/core/browse.js");

const GB = 1e9;
const HOME = "/Users/k";
const du = (rows) => parseDu(rows.map(([kb, p]) => `${kb}\t${p}`).join("\n"));
const kb = (gb) => Math.round((gb * GB) / 1024);

test("parseDu reads du -k lines as bytes", () => {
  const sizes = parseDu("4\t/a\n8\t/a/b\nnot a line\n");
  assert.equal(sizes.get("/a"), 4096);
  assert.equal(sizes.get("/a/b"), 8192);
  assert.equal(sizes.size, 2);
});

test("pick follows the dominant child and stops at node_modules", () => {
  const sizes = du([
    [kb(100), "/V"],
    [kb(80), "/V/proj"],
    [kb(70), "/V/proj/node_modules"],
    [kb(60), "/V/proj/node_modules/big"],
    [kb(15), "/V/other"],
  ]);
  const { chain, candidates } = pick(sizes, "/V", { minBytes: 1 * GB, home: HOME });
  assert.deepEqual(chain.map((c) => c.path), ["/V/proj", "/V/proj/node_modules"]);
  const paths = candidates.map((c) => c.path);
  assert.ok(paths.includes("/V/proj/node_modules"), "node_modules is one unit");
  assert.ok(!paths.includes("/V/proj/node_modules/big"), "never digs inside a unit");
  assert.ok(paths.includes("/V/other"), "a big folder nothing smaller explains is listed");
});

test("pick leaves out things under the size floor", () => {
  const sizes = du([
    [kb(3), "/V"],
    [kb(0.5), "/V/small"],
    [kb(2.5), "/V/big"],
  ]);
  const { candidates } = pick(sizes, "/V", { minBytes: 1 * GB, home: HOME });
  assert.deepEqual(candidates.map((c) => c.path), ["/V/big"]);
});

test("pickJunk finds rebuildable folders anywhere, small ones too, never one inside another", () => {
  const sizes = du([
    [kb(100), "/V"],
    [kb(90), "/V/Users/k/proj"],
    [kb(0.3), "/V/Users/k/proj/node_modules"],
    [kb(0.2), "/V/Users/k/proj/node_modules/x/node_modules"],
    [kb(0.25), "/V/Users/k/app/.next"],
    [kb(0.05), "/V/Users/k/tiny/__pycache__"],
    [kb(5), "/V/Users/k/photos"],
  ]);
  const out = volume.pickJunk(sizes, "/V", { minBytes: 0.1 * GB, home: HOME });
  assert.deepEqual(out.map((c) => c.path), ["/V/Users/k/proj/node_modules", "/V/Users/k/app/.next"]);
});

test("dedupe lists a folder that is mostly one file as that file, once", () => {
  const out = volume.dedupe([
    { path: "/V/clean", size: 6.2 * GB, dir: true },
    { path: "/V/clean/state.db", size: 6.1 * GB, dir: false },
    { path: "/V/spread", size: 5 * GB, dir: true },
    { path: "/V/spread/a.bin", size: 1.2 * GB, dir: false },
  ]);
  assert.deepEqual(out.map((i) => i.path), ["/V/clean/state.db", "/V/spread", "/V/spread/a.bin"]);
});

test("categoryFor uses the deepest fix-storage root, Data volume paths included", () => {
  assert.equal(categoryFor("/System/Volumes/Data/Users/k/Library/Caches/x", HOME), "caches");
  assert.equal(categoryFor("/Users/k/.Trash/old", HOME), "trash");
  assert.equal(categoryFor("/Users/k/.ollama/models", HOME), "developer");
  assert.equal(categoryFor("/Users/k/Movies/a.mov", HOME), "movies");
  assert.equal(categoryFor("/Volumes/Ephemeral/scratch/x", HOME), "documents");
  assert.equal(displayPath("/System/Volumes/Data/Users/k"), "/Users/k");
});

test("cannotRemove: a scanned root counts as looked at, but the root itself and system paths stay", () => {
  assert.equal(cannotRemove("/Volumes/Ephemeral/scratch/x", HOME), "Outside the folders this tool looks at.");
  assert.equal(cannotRemove("/Volumes/Ephemeral/scratch/x", HOME, ["/Volumes/Ephemeral"]), null);
  assert.notEqual(cannotRemove("/Volumes/Ephemeral", HOME, ["/Volumes/Ephemeral"]), null);
  assert.equal(cannotRemove("/System/Library/x", HOME, ["/"]), "macOS manages this.");
  assert.notEqual(cannotRemove("/Users/k/Library/Keychains", HOME, ["/"]), null);
  assert.equal(cannotRemove("/opt/data/x", HOME, ["/"]), null);
});
