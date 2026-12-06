// node --test test/*.test.mjs  (after npm run build)
// Everything here works on throwaway trees in the temp folder.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const volume = require("../dist/core/volume.js");
const engine = require("../dist/core/engine.js");
const { classify, isWhole } = require("../dist/core/classify.js");

const CLI = fileURLToPath(new URL("../bin/fix-storage.cjs", import.meta.url));
const FASTDU = fileURLToPath(new URL("../dist/bin/fastdu", import.meta.url));
const native = process.platform === "darwin" && fs.existsSync(FASTDU);
const needsNative = { skip: native ? false : "no native walker on this machine" };

const made = [];
function temp(name) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), `fs-${name}-`)));
  made.push(dir);
  return dir;
}
after(() => {
  for (const dir of made) {
    spawnSync("chmod", ["-R", "u+rwX", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Writes a file of incompressible-enough bytes, making its folders. */
function write(root, path, bytes) {
  const full = join(root, path);
  fs.mkdirSync(join(full, ".."), { recursive: true });
  fs.writeFileSync(full, Buffer.alloc(bytes, 7));
  return full;
}

const du = (root, depth) =>
  volume.parseDu(
    spawnSync("du", ["-kx", "-d", String(depth), root], { encoding: "utf8", env: { ...process.env, LC_ALL: "en_US.UTF-8" } }).stdout,
  );

const fastdu = (args) => volume.parseDu(execFileSync(FASTDU, args, { encoding: "utf8" }));
const sorted = (map) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));

const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
function json(args, env) {
  const run = cli(args, env);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

function tree() {
  const root = temp("tree");
  write(root, "a/one.bin", 300_000);
  write(root, "a/deep/er/est/two.bin", 123_457);
  write(root, "b/three.bin", 1);
  write(root, "b/empty", 0);
  write(root, "naïve × dir/ünï.bin", 40_000);
  write(root, "top.bin", 70_000);
  fs.mkdirSync(join(root, "hollow"));
  // Hard links inside one folder, a symlink, and a sparse file.
  const linked = write(root, "same/original.bin", 500_000);
  fs.linkSync(linked, join(root, "same/again.bin"));
  fs.symlinkSync("../a", join(root, "b/to-a"));
  const sparse = fs.openSync(join(root, "b/sparse.img"), "w");
  fs.ftruncateSync(sparse, 50_000_000);
  fs.writeSync(sparse, Buffer.alloc(8192, 1), 0, 8192, 20_000_000);
  fs.closeSync(sparse);
  // More entries than one bulk read returns.
  for (let i = 0; i < 4000; i++) write(root, `many/file-with-a-reasonably-long-name-${i}.txt`, i % 7);
  return root;
}

test("fastdu matches du -kx line for line: subfolders, hard links, sparse files, symlinks, odd names", needsNative, () => {
  const root = tree();
  for (const depth of [0, 1, 2, 8]) assert.deepEqual(sorted(fastdu(["-d", String(depth), root])), sorted(du(root, depth)), `depth ${depth}`);
  for (const threads of [1, 3, 16])
    assert.deepEqual(sorted(fastdu(["--threads", String(threads), "-d", "8", root])), sorted(du(root, 8)));
});

test("fastdu counts a file hard linked across folders once, like du", needsNative, () => {
  const root = temp("links");
  const first = write(root, "one/big.bin", 900_000);
  for (const dir of ["two", "three/x"]) {
    fs.mkdirSync(join(root, dir), { recursive: true });
    fs.linkSync(first, join(root, dir, "big.bin"));
  }
  const mine = fastdu(["-d", "8", root]);
  const theirs = du(root, 8);
  assert.equal(mine.get(root), theirs.get(root));
  const spread = (m) => [...m].filter(([p]) => p !== root && p !== join(root, "three")).reduce((n, [, v]) => n + v, 0);
  assert.equal(spread(mine), spread(theirs));
  // Which folder gets it does not depend on thread timing.
  for (let i = 0; i < 5; i++) assert.deepEqual(sorted(fastdu(["-d", "8", root])), sorted(mine));
});

test("fastdu counts a folder it cannot read as du does, without failing", needsNative, () => {
  const root = temp("locked");
  write(root, "open/seen.bin", 50_000);
  write(root, "locked/secret.bin", 20_000);
  fs.chmodSync(join(root, "locked"), 0o000);
  assert.deepEqual(sorted(fastdu(["-d", "2", root])), sorted(du(root, 2)));
  fs.chmodSync(join(root, "locked"), 0o700);
});

test("fastdu goes past PATH_MAX, where macOS du gives up", needsNative, () => {
  const root = temp("long");
  const name = "d".repeat(100);
  // Made step by step: the full path is too long to hand to one call.
  execFileSync("/bin/sh", ["-c", `cd "$1" && for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14; do mkdir ${name} && cd ${name} || exit 1; done; head -c 90000 /dev/zero | tr '\\0' x > deep.bin`, "sh", root]);
  assert.ok(fastdu(["-d", "1", root]).get(root) >= 90_000);
  // fs.rm cannot remove it by full path either.
  execFileSync("/bin/rm", ["-rf", join(root, name)]);
});

test("fastdu --children lists loose files too; a missing root is an error", needsNative, () => {
  const root = tree();
  const out = fastdu(["--children", root]);
  assert.ok(out.get(join(root, "top.bin")) >= 70_000);
  assert.equal(out.get(join(root, "a")), du(root, 1).get(join(root, "a")));
  assert.ok(!out.has(join(root, "a/deep")));
  assert.equal(spawnSync(FASTDU, [join(root, "nope")]).status, 1);
  assert.equal(spawnSync(FASTDU, []).status, 2);
});

test("an out folder holding film is never build output, by path or by what is in it", () => {
  const label = (path, extra = {}) => classify({ path, size: 1, dir: true, ...extra }, "documents");
  for (const path of [
    "/Users/k/films/teaser/out",
    "/Volumes/E/renders/shot-4/out",
    "/Users/k/video-renders/q3/out",
    "/Users/k/videos/out",
    "/Users/k/movies/x/out",
    "/Users/k/export/x/out",
    "/Users/k/films/teaser/out/final/build",
  ]) {
    assert.deepEqual(label(path), { verdict: "yours", reason: "media output · keep unless backed up" }, path);
  }
  assert.equal(label("/Users/k/proj/out", { media: true }).verdict, "yours");
  assert.equal(classify({ path: "/Users/k/Movies/cut/out", size: 1, dir: true }, "movies").verdict, "yours");
  assert.match(label("/Users/k/proj/out").reason, /^build output/);
  assert.equal(label("/Users/k/sandbox/team/work/data-audit/out").verdict, "yours");
  assert.equal(label("/Users/k/app/out", { buildProject: false }).verdict, "yours");
  assert.match(label("/Users/k/app/out", { buildProject: true }).reason, /^build output/);
  assert.match(label("/Users/k/films/site/dist").reason, /^build output/);
});

test("holdsMedia sees video and frame sequences, not a web export's pictures", async () => {
  const root = temp("media");
  for (let i = 0; i < 60; i++) {
    write(root, `frames/out/seq/f${i}.png`, 1);
    write(root, `site/out/img/p${i}.png`, 1);
  }
  write(root, "site/out/index.html", 1);
  write(root, "cut/out/a/final.mp4", 1);
  write(root, "code/out/main.js", 1);
  assert.equal(await volume.holdsMedia(join(root, "frames/out")), true);
  assert.equal(await volume.holdsMedia(join(root, "cut/out")), true);
  assert.equal(await volume.holdsMedia(join(root, "site/out")), false);
  assert.equal(await volume.holdsMedia(join(root, "code/out")), false);
  const { checks } = json(["--root", root, "--check", join(root, "cut/out")]);
  assert.equal(checks[0].reason, "media output · keep unless backed up");
});

test("agentic pitfalls get their own labels", () => {
  const label = (path, dir = true, category = "documents", usage) => classify({ path, size: 1, dir }, category, usage);
  const pack = "/Users/k/repo/.git/objects/pack/tmp_pack_Ab12";
  assert.deepEqual(label(pack, false), { verdict: "junk", reason: "orphaned git tmp_pack · safe only if no git process holds it" });
  assert.equal(label("/Volumes/E/.wip-store.git/objects/pack/tmp_pack_x", false).verdict, "junk");
  assert.equal(label(pack, false, "documents", { at: Date.now() - 60_000, kind: "changed" }).verdict, "system");
  assert.notEqual(label("/Users/k/notes/tmp_pack_x", false).verdict, "junk");
  for (const path of ["/private/var/folders/a/T/pytest-of-k", "/private/tmp/pytest-of-k/pytest-3", "/Users/k/.cache/studio-disk-tests"])
    assert.deepEqual(label(path), { verdict: "junk", reason: "test runner temp · rebuilds on test run" }, path);
  for (const path of ["/Volumes/E/.wip-store.git", "/Volumes/E/.wip-store.git/objects", "/Users/k/wip-backup/rescue/x"])
    assert.deepEqual(label(path, true, "caches"), { verdict: "system", reason: "wip backup store · shrink via wip_backup/git gc, do not delete raw" }, path);
  for (const path of ["/Users/k/a/state.db", "/Users/k/a/sessions.db", "/Users/k/a/app.db", "/Users/k/a/state.db-wal"])
    assert.deepEqual(label(path, false), { verdict: "yours", reason: "sqlite database · inspect WAL/vacuum, do not delete raw" }, path);
  assert.equal(label("/Users/k/.cache/agent-state/state.db", false, "caches").verdict, "yours");
  assert.equal(label("/Users/k/Library/Caches/app/Cache.db", false, "caches").verdict, "junk");
  assert.deepEqual(label("/private/var/folders/a/X/com.google.Chrome.code_sign_clone"), {
    verdict: "system",
    reason: "chrome code-sign clone · APFS shared, restart Chrome to clear",
  });
  for (const path of ["/t/pytest-of-k", "/t/studio-disk-tests", "/t/.wip-store.git", "/t/wip-backup/rescue", "/t/com.google.Chrome.code_sign_clone"])
    assert.ok(isWhole(path), path);
});

function agentTree() {
  const root = temp("agent");
  write(root, "tmp/pytest-of-k/pytest-0/blob.bin", 600_000);
  const pack = write(root, "src/repo/.git/objects/pack/tmp_pack_dead", 700_000);
  const stored = write(root, "x/.wip-store.git/objects/pack/tmp_pack_inside", 400_000);
  write(root, "x/.wip-store.git/objects/pack/pack-1.pack", 900_000);
  write(root, "films/teaser/out/final.mp4", 800_000);
  write(root, "plain/cut/out/reel/final.mov", 500_000);
  write(root, "web/package.json", 32);
  write(root, "web/out/bundle.js", 500_000);
  write(root, "data-audit/out/part1.jsonl", 220_000);
  write(root, "data-audit/out/part2.jsonl", 220_000);
  write(root, "data-audit/out/part3.jsonl", 220_000);
  write(root, "svc/state.db", 650_000);
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  for (const file of [pack, stored]) fs.utimesSync(file, old, old);
  return root;
}

for (const choice of ["du", "fastdu"]) {
  test(`scanVolume surfaces pitfalls and never calls film junk or unused (--engine ${choice})`, choice === "fastdu" ? needsNative : {}, async () => {
    const root = agentTree();
    const scan = await volume.scanVolume(root, { engine: choice, minBytes: 200_000, junkMinBytes: 200_000, top: 50 });
    assert.equal(scan.engine, choice);
    assert.equal(scan.measured, du(root, 8).get(root));
    const junk = new Map(scan.junk.map((i) => [i.path, i]));
    assert.equal(junk.get(join(root, "tmp/pytest-of-k"))?.verdict, "junk");
    assert.equal(junk.get(join(root, "src/repo/.git/objects/pack/tmp_pack_dead"))?.dir, false);
    assert.ok(junk.has(join(root, "x/.wip-store.git/objects/pack/tmp_pack_inside")), "a leftover pack inside the store");
    assert.ok(!junk.has(join(root, "x/.wip-store.git")), "never the store itself");
    assert.ok(junk.size > 0 && [...junk.keys()].every((p) => !/\/(films|cut)\//.test(p)), "no film in junk");
    assert.ok(junk.has(join(root, "web/out")), "compiled output is still found");
    assert.ok(!junk.has(join(root, "data-audit/out")), "data/audit out folder is never marked junk or unused");
    const items = new Map(scan.items.map((i) => [i.path, i]));
    assert.equal(items.get(join(root, "data-audit/out"))?.verdict, "yours");
    assert.equal(items.get(join(root, "svc/state.db"))?.verdict, "yours");
    for (const item of scan.items.filter((i) => /\/(films|cut)\//.test(i.path))) assert.equal(item.verdict, "yours", item.path);
  });
}

test("--browse prints the folder's children as labeled JSON", () => {
  const root = agentTree();
  write(root, "loose.dmg", 90_000);
  write(root, "plain/cut/out/direct.mp4", 10);
  const engines = native ? ["du", "fastdu"] : ["du"];
  const seen = engines.map((choice) => {
    const { browse } = json(["--browse", root, "--engine", choice]);
    assert.equal(browse.engine, choice);
    assert.equal(browse.path, root);
    assert.equal(browse.total, du(root, 1).get(root));
    assert.equal(browse.count, fs.readdirSync(root).length);
    assert.deepEqual(browse.items.map((i) => i.size), [...browse.items.map((i) => i.size)].sort((a, b) => b - a));
    for (const item of browse.items)
      for (const key of ["path", "size", "dir", "category", "verdict", "reason", "lastUsed", "lastUsedKind"]) assert.ok(key in item, key);
    const dmg = browse.items.find((i) => i.path.endsWith("loose.dmg"));
    assert.equal(dmg.dir, false);
    assert.equal(dmg.verdict, "junk");
    assert.equal(typeof dmg.lastUsed, "number");
    return Object.fromEntries(browse.items.map((i) => [i.path, i.size]));
  });
  if (native) assert.deepEqual(seen[0], seen[1]);
  const cut = json(["--browse", join(root, "plain/cut")]).browse.items;
  assert.equal(cut[0].reason, "media output · keep unless backed up");
  assert.equal(json(["--browse", root, "--top", "2"]).browse.items.length, 2);
  assert.notEqual(cli(["--browse", join(root, "loose.dmg")]).status, 0);
  assert.notEqual(cli(["--browse"]).status, 0);
});

test("--engine picks the walker, falls back under auto, and rejects nonsense", () => {
  const root = tree();
  const args = ["--json", "--root", root, "--min-gb", "0"];
  const expected = du(root, 8).get(root);
  const viaDu = json([...args, "--engine", "du"]).volumes[0];
  assert.equal(viaDu.engine, "du");
  assert.equal(viaDu.measured, expected);
  const missing = { FIX_STORAGE_FASTDU: join(root, "no-such-walker") };
  assert.equal(json(args, missing).volumes[0].engine, "du");
  assert.notEqual(cli([...args, "--engine", "fastdu"], missing).status, 0);
  const broken = { FIX_STORAGE_FASTDU: "/usr/bin/false" };
  if (process.platform === "darwin") {
    const fallen = json(args, broken).volumes[0];
    assert.equal(fallen.engine, "du");
    assert.equal(fallen.measured, expected);
  }
  if (native) {
    const viaNative = json([...args, "--engine", "fastdu"]).volumes[0];
    assert.equal(viaNative.engine, "fastdu");
    assert.equal(viaNative.measured, expected);
    assert.equal(json(args).volumes[0].engine, "fastdu");
  }
  assert.notEqual(cli([...args, "--engine", "turbo"]).status, 0);
  assert.equal(cli([...args, "--nonsense"]).status, 2);
});

test("du fallback engine matches du -kx accurately including cross-subtree hardlinks", async () => {
  const root = tree();
  for (const depth of [0, 1, 2, 8]) {
    const mine = await engine.runPlainDu(root, { depth, timeoutSecs: 60 });
    assert.deepEqual(sorted(mine.sizes), sorted(du(root, depth)), `depth ${depth}`);
  }
  const linked = temp("du-links");
  const first = write(linked, "one/big.bin", 900_000);
  fs.mkdirSync(join(linked, "two"), { recursive: true });
  fs.linkSync(first, join(linked, "two/big.bin"));
  const measured = await engine.measureTree(linked, { depth: 8, timeoutSecs: 60, engine: "du" });
  assert.equal(measured.sizes.get(linked), du(linked, 8).get(linked));
});

test("several --root scans run side by side and come back in order", needsNative, () => {
  const one = tree();
  const two = agentTree();
  const marks = temp("marks");
  // A stand-in walker that will not start until both scans have: run one after the other, it fails.
  const gate = join(marks, "walker");
  fs.writeFileSync(
    gate,
    `#!/bin/sh
touch "${marks}/started.$$"
n=0
while [ "$(ls "${marks}" | grep -c started)" -lt 2 ]; do
  n=$((n+1)); [ $n -gt 200 ] && exit 9; sleep 0.05
done
exec "${FASTDU}" "$@"
`,
    { mode: 0o755 },
  );
  const out = json(["--json", "--root", one, "--root", two, "--min-gb", "0", "--engine", "fastdu"], { FIX_STORAGE_FASTDU: gate });
  assert.deepEqual(out.volumes.map((v) => v.root), [one, two]);
  assert.equal(out.volumes[0].measured, du(one, 8).get(one));
  assert.equal(out.volumes[1].measured, du(two, 8).get(two));
});

for (const choice of ["du", "fastdu"]) {
  test(`--fast reuses what did not move and walks what did (--engine ${choice})`, choice === "fastdu" ? needsNative : {}, () => {
    const root = temp("fast");
    write(root, "a/b/still/keep.bin", 11_000_000);
    write(root, "a/b/moving/one.bin", 200_000);
    write(root, "scratch/deep/er/still/hot.bin", 100_000);
    const past = new Date(Date.now() - 60_000);
    const age = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) age(join(dir, e.name));
      fs.utimesSync(dir, past, past);
    };
    age(root);
    const cache = temp("cache");
    const env = { FIX_STORAGE_CACHE_DIR: join(cache, "c") };
    const args = ["--json", "--root", root, "--min-gb", "0.001", "--fast", "--engine", choice];
    const first = json(args, env).volumes[0];
    assert.equal(first.fast.mode, "full");
    assert.equal(first.measured, du(root, 8).get(root));
    const saved = fs.readdirSync(env.FIX_STORAGE_CACHE_DIR);
    assert.equal(saved.length, 1);
    assert.equal(fs.statSync(join(env.FIX_STORAGE_CACHE_DIR, saved[0])).mode & 0o777, 0o600);
    assert.equal(fs.statSync(env.FIX_STORAGE_CACHE_DIR).mode & 0o777, 0o700);

    write(root, "a/b/moving/two.bin", 3_000_000); // its folder's date changes
    write(root, "a/top.bin", 400_000); // a shallow folder is always listed again
    write(root, "scratch/deep/er/still/more.bin", 2_000_000); // under a hot place
    write(root, "a/new/fresh.bin", 1_500_000);
    const second = json(args, env).volumes[0];
    assert.equal(second.fast.mode, "incremental");
    assert.ok(second.fast.reused >= 1 && second.fast.reusedBytes >= 11_000_000, JSON.stringify(second.fast));
    assert.equal(second.measured, du(root, 8).get(root));
    assert.ok(second.items.some((i) => i.path === join(root, "a/b/still/keep.bin") || i.path === join(root, "a/b/still")));

    fs.rmSync(join(root, "a/b/still"), { recursive: true });
    const third = json(args, env).volumes[0];
    assert.equal(third.measured, du(root, 8).get(root));
    assert.ok(third.items.every((i) => !i.path.includes("/still/keep.bin")));
    assert.equal(json(args, { ...env, FIX_STORAGE_CACHE_MAX_AGE: "0" }).volumes[0].fast.mode, "full");
    // Without --fast nothing is remembered or reused.
    assert.equal(json(args.filter((a) => a !== "--fast"), env).volumes[0].fast, undefined);
  });
}

test("--check applies file-level pitfall rules on both existing and missing file paths", () => {
  const root = temp("check-files");
  const liveDb = write(root, "Library/Caches/agent/state.db", 4096);
  const walDb = write(root, "Library/Caches/agent/sessions.db-wal", 4096);
  const pack = write(root, "repo/.git/objects/pack/tmp_pack_Old1", 4096);
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  fs.utimesSync(pack, old, old);
  const fakeHome = root;
  const homeMissingDb = join(fakeHome, ".cache/x/state.db");
  const missingPack = join(root, "other/.git/objects/pack/tmp_pack_Ab12");

  const { checks } = json(
    ["--check", liveDb, walDb, pack, homeMissingDb, missingPack],
    { HOME: fakeHome },
  );
  assert.equal(checks[0].verdict, "yours");
  assert.match(checks[0].reason, /sqlite/i);
  assert.equal(checks[1].verdict, "yours");
  assert.match(checks[1].reason, /sqlite/i);
  assert.equal(checks[2].verdict, "junk");
  assert.match(checks[2].reason, /tmp_pack/);
  assert.equal(checks[3].verdict, "yours");
  assert.match(checks[3].reason, /sqlite/i);
  assert.equal(checks[4].verdict, "junk");
  assert.match(checks[4].reason, /tmp_pack/);
});

test("--check marks actions-runner _work/_tmp and workspace cache/uv as junk + deletesForGood", () => {
  const root = temp("check-runner-uv");
  const runnerTmp = join(root, "actions-runner/home/_work/_tmp");
  const uvArchive = join(root, "workspace/cache/uv/archive-v0");
  fs.mkdirSync(runnerTmp, { recursive: true });
  fs.mkdirSync(uvArchive, { recursive: true });

  const { checks } = json(
    ["--root", root, "--check", runnerTmp, uvArchive],
    { HOME: root },
  );
  assert.equal(checks[0].verdict, "junk");
  assert.match(checks[0].reason, /runner temp/i);
  assert.equal(checks[0].deletesForGood, true);
  assert.equal(checks[1].verdict, "junk");
  assert.match(checks[1].reason, /uv package cache/i);
  assert.equal(checks[1].deletesForGood, true);
});
