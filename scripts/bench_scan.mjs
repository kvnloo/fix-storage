// Paired benchmark of the volume walkers. Read-only on everything it measures.
//
//   A  serial `du -kx -d 8`, one root after another (the baseline)
//   B  parallel subtree du, roots side by side        (--engine du)
//   C  native/fastdu, roots side by side              (--engine fastdu)
//
// Arms run interleaved and counterbalanced (A B C, then C B A, ...), so drift on a live disk and a warming
// file cache fall on all of them. Wall clock, peak resident memory of the whole process tree, and byte parity
// against arm A of the same round. Results go to one JSON file; nothing else is kept.
//
//   node scripts/bench_scan.mjs [--rounds 3] [--full-rounds 2] [--only subtree|full|verdict] [--full-roots A,B]
//                               [--out FILE] [--base REF]

import { execFile, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { cpus, homedir, loadavg, release, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(HERE), "..");
const require = createRequire(import.meta.url);

const DEPTH = 8;
const PARITY_PCT = 2;
const SAMPLE_MS = 100;
const ARMS = { A: "serial du (baseline)", B: "parallel subtree du", C: "fastdu getattrlistbulk" };

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);

// ---- one arm over some roots, in its own process ---------------------------

async function work(arm, roots) {
  const engine = require(join(REPO, "dist/core/engine.js"));
  const { parseDu } = require(join(REPO, "dist/core/volume.js"));
  const options = { depth: DEPTH, timeoutSecs: 3600 };
  const serial = (root) =>
    new Promise((done, fail) => {
      const child = spawn("du", ["-kx", "-d", String(DEPTH), root], {
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "en_US.UTF-8" },
      });
      const chunks = [];
      child.stdout.on("data", (c) => chunks.push(c));
      child.on("error", fail);
      child.on("close", () => done(parseDu(Buffer.concat(chunks).toString())));
    });
  let maps;
  if (arm === "A") {
    maps = [];
    for (const root of roots) maps.push(await serial(root));
  } else {
    maps = await Promise.all(
      roots.map(async (root) => (await engine.measureTree(root, { ...options, engine: arm === "B" ? "du" : "fastdu" })).sizes),
    );
  }
  const result = roots.map((root, i) => {
    const sizes = maps[i];
    const top = Object.fromEntries([...sizes].filter(([p]) => dirname(p) === root));
    return { root, bytes: sizes.get(root) ?? 0, folders: sizes.size, top };
  });
  process.stdout.write(JSON.stringify(result));
}

// ---- timing and memory -----------------------------------------------------

/** Builds scripts/rsswatch.c into a temp folder; null when it cannot be built. */
function buildSampler() {
  const dir = fs.mkdtempSync(join(tmpdir(), "fix-storage-rss-"));
  try {
    execFileSync("/usr/bin/clang", ["-O2", "-Wall", "-o", join(dir, "rsswatch"), join(REPO, "scripts/rsswatch.c")]);
    return join(dir, "rsswatch");
  } catch (error) {
    say(`no memory sampler: ${error.message}`);
    return null;
  }
}

let sampler = null;

/** Watches the process tree under `pid`; the returned function stops watching and gives the peak in bytes. */
function watchRss(pid) {
  if (!sampler) return async () => 0;
  const child = spawn(sampler, [String(pid), String(SAMPLE_MS)], { stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  const closed = new Promise((done) => child.on("close", done).on("error", done));
  return async () => {
    child.stdin.on("error", () => {});
    child.stdin.end("stop\n");
    await closed;
    return Number(out.trim()) || 0;
  };
}

function timed(command, argv, env = {}) {
  return new Promise((done, fail) => {
    const load = loadavg()[0];
    const started = process.hrtime.bigint();
    const child = spawn(command, argv, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    const peakRss = watchRss(child.pid);
    const out = [];
    let err = "";
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => (err = (err + c).slice(-2000)));
    child.on("error", fail);
    child.on("close", async (code) => {
      const secs = Number(process.hrtime.bigint() - started) / 1e9;
      const peak = await peakRss();
      if (code !== 0) return fail(new Error(`${command} ${argv.join(" ")} exited ${code}: ${err}`));
      done({ secs: round(secs, 2), peakRssMB: round(peak / 1048576, 1), load1: round(load, 1), stdout: Buffer.concat(out).toString() });
    });
  });
}

/** The largest single process of a command, as the kernel accounts it (`/usr/bin/time -l`). */
function maxRssMB(argv) {
  return new Promise((done) => {
    execFile("/usr/bin/time", ["-l", ...argv], { maxBuffer: 1 << 28 }, (_error, _stdout, stderr) => {
      const found = /(\d+)\s+maximum resident set size/.exec(stderr);
      done(found ? round(Number(found[1]) / 1048576, 1) : null);
    });
  });
}

const round = (n, places = 2) => Math.round(n * 10 ** places) / 10 ** places;
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** Parity: this arm's bytes as a percentage of the baseline's. */
const parity = (mine, base) => (base === 0 ? (mine === 0 ? 100 : 0) : round((mine / base) * 100, 4));
const orderFor = (i, arms) => (i % 2 === 0 ? arms : [...arms].reverse());

function summarize(rounds, arms) {
  const out = {};
  for (const arm of arms) {
    const runs = rounds.map((r) => r[arm]);
    const speedups = rounds.map((r) => r.A.secs / r[arm].secs);
    const off = Math.max(...runs.map((r) => Math.abs(r.parityPct - 100)));
    const wins = arm === "A" || speedups.every((s) => s > 1.1);
    const even = off <= PARITY_PCT;
    out[arm] = {
      name: ARMS[arm] ?? arm,
      secs: runs.map((r) => r.secs),
      medianSecs: round(median(runs.map((r) => r.secs))),
      speedupVsA: round(median(speedups)),
      worstPairSpeedup: round(Math.min(...speedups)),
      parityPct: runs.map((r) => r.parityPct),
      worstParityOffPct: round(off, 4),
      peakTreeRssMB: Math.max(...runs.map((r) => r.peakRssMB)),
      kept: arm === "A" ? "baseline" : wins && even,
      ...(arm !== "A" && !(wins && even)
        ? { dropped: [wins ? null : "did not beat the baseline in every pair", even ? null : "byte parity outside ±2%"].filter(Boolean) }
        : {}),
    };
  }
  return out;
}

/** An arm is a clean winner only if it was kept on every workload it ran. */
function verdict(results) {
  const sections = Object.entries({ ...results.subtrees, ...(results.endToEnd ? { endToEnd: results.endToEnd } : {}) });
  const out = {};
  for (const [name, section] of sections) {
    for (const [arm, row] of Object.entries(section.summary ?? {})) {
      if (arm === "A") continue;
      out[arm] ??= { name: row.name, wonOn: [], lostOn: [], worstParityOffPct: 0 };
      out[arm][row.kept ? "wonOn" : "lostOn"].push(`${name} (${row.speedupVsA}x)`);
      out[arm].worstParityOffPct = Math.max(out[arm].worstParityOffPct, row.worstParityOffPct);
    }
  }
  for (const row of Object.values(out)) row.cleanWinner = row.lostOn.length === 0;
  return out;
}

// ---- results file ----------------------------------------------------------

const outFile = resolve(option("--out", process.env.FIX_STORAGE_BENCH_OUT || join(REPO, "bench-results.json")));

function persist(results) {
  fs.mkdirSync(dirname(outFile), { recursive: true, mode: 0o700 });
  fs.chmodSync(dirname(outFile), 0o700);
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(outFile, 0o600);
}

const say = (text) => process.stderr.write(`bench: ${text}\n`);

// ---- walker-only: representative subtrees ----------------------------------

async function subtree(name, roots, rounds, results) {
  say(`${name}: warm-up`);
  await timed(process.execPath, [HERE, "--worker", "C", ...roots]);
  const runs = [];
  for (let i = 0; i < rounds; i++) {
    const pass = {};
    for (const arm of orderFor(i, ["A", "B", "C"])) {
      const run = await timed(process.execPath, [HERE, "--worker", arm, ...roots]);
      pass[arm] = { secs: run.secs, peakRssMB: run.peakRssMB, load1: run.load1, roots: JSON.parse(run.stdout) };
      say(`${name} round ${i + 1} ${arm}: ${run.secs}s, ${run.peakRssMB} MB`);
    }
    for (const arm of ["A", "B", "C"]) {
      const mine = pass[arm].roots;
      const base = pass.A.roots;
      const total = (list) => list.reduce((n, r) => n + r.bytes, 0);
      pass[arm].bytes = total(mine);
      pass[arm].folders = mine.reduce((n, r) => n + r.folders, 0);
      pass[arm].parityPct = parity(total(mine), total(base));
      pass[arm].perRootParityPct = mine.map((r, j) => parity(r.bytes, base[j].bytes));
      // The biggest folders one level down, where a drill-down would show a difference.
      const offs = base.flatMap((r, j) =>
        Object.entries(r.top)
          .filter(([, bytes]) => bytes >= 1e9)
          .map(([path, bytes]) => Math.abs(parity(mine[j].top[path] ?? 0, bytes) - 100)),
      );
      pass[arm].topFoldersOver1GB = offs.length;
      pass[arm].worstTopFolderOffPct = offs.length ? round(Math.max(...offs), 4) : 0;
    }
    for (const arm of ["A", "B", "C"]) delete pass[arm].roots;
    runs.push(pass);
    results.subtrees[name] = { roots, depth: DEPTH, rounds: runs, summary: summarize(runs, ["A", "B", "C"]) };
    persist(results);
  }
  const maxRss = {
    A_du: await maxRssMB(["du", "-kx", "-d", String(DEPTH), roots[0]]),
    C_fastdu: await maxRssMB([join(REPO, "dist/bin/fastdu"), "-d", String(DEPTH), roots[0]]),
  };
  results.subtrees[name].singleProcessMaxRssMB = { root: roots[0], ...maxRss };
  persist(results);
}

// ---- end to end: the command a script or agent runs ------------------------

/** Builds the unchanged program from git into a temp folder. */
function baseline(ref) {
  const dir = fs.mkdtempSync(join(tmpdir(), "fix-storage-base-"));
  const tar = execFileSync("git", ["-C", REPO, "archive", ref, "bin", "src", "package.json", "tsconfig.json"], { maxBuffer: 1 << 26 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  fs.symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
  execFileSync(process.execPath, [join(REPO, "node_modules/typescript/bin/tsc"), "-p", join(dir, "tsconfig.json")]);
  return dir;
}

function digest(stdout) {
  const { volumes } = JSON.parse(stdout);
  return volumes.map((v) => ({
    root: v.root,
    measured: v.measured,
    used: v.used,
    secs: v.secs,
    partial: v.partial,
    engine: v.engine ?? "du (original)",
    ...(v.fast ? { fast: v.fast } : {}),
    items: v.items.length,
    junk: v.junk.length,
    itemSizes: Object.fromEntries(v.items.map((i) => [i.path, i.size])),
  }));
}

async function full(roots, rounds, base, results) {
  const dir = baseline(base);
  const cache = fs.mkdtempSync(join(tmpdir(), "fix-storage-cache-"));
  const query = ["--json", ...roots.flatMap((r) => ["--root", r]), "--top", "15", "--min-gb", "1"];
  const commands = {
    A: [join(dir, "bin/fix-storage.cjs"), ...query],
    B: [join(REPO, "bin/fix-storage.cjs"), ...query, "--engine", "du"],
    C: [join(REPO, "bin/fix-storage.cjs"), ...query, "--engine", "fastdu"],
  };
  const env = { FIX_STORAGE_CACHE_DIR: cache };
  const names = { ...ARMS, A: "original fix-storage (serial roots, serial du)", F: "--fast incremental (fastdu)" };
  try {
    const runs = [];
    const section = {
      command: `fix-storage ${query.join(" ")}`,
      baselineRef: base,
      depth: DEPTH,
      rounds: runs,
    };
    results.endToEnd = section;
    say("end to end: priming the --fast cache with one full scan");
    const primed = await timed(process.execPath, [...commands.C, "--fast"], env);
    section.fastPriming = { secs: primed.secs, peakRssMB: primed.peakRssMB, volumes: digest(primed.stdout).map(({ itemSizes, ...v }) => v) };
    for (let i = 0; i < rounds; i++) {
      const pass = {};
      for (const arm of orderFor(i, ["A", "B", "C", "F"])) {
        const run = await timed(process.execPath, arm === "F" ? [...commands.C, "--fast"] : commands[arm], env);
        pass[arm] = { secs: run.secs, peakRssMB: run.peakRssMB, load1: run.load1, volumes: digest(run.stdout) };
        say(`end to end round ${i + 1} ${arm}: ${run.secs}s, ${run.peakRssMB} MB`);
      }
      for (const arm of ["A", "B", "C", "F"]) {
        const mine = pass[arm].volumes;
        const theirs = pass.A.volumes;
        const total = (list) => list.reduce((n, v) => n + v.measured, 0);
        pass[arm].bytes = total(mine);
        pass[arm].parityPct = parity(total(mine), total(theirs));
        pass[arm].perRootParityPct = mine.map((v, j) => parity(v.measured, theirs[j].measured));
        const shared = theirs.flatMap((v, j) =>
          Object.entries(v.itemSizes)
            .filter(([path]) => path in mine[j].itemSizes)
            .map(([path, size]) => Math.abs(parity(mine[j].itemSizes[path], size) - 100)),
        );
        pass[arm].itemsAlsoInBaseline = shared.length;
        pass[arm].medianSharedItemOffPct = shared.length ? round(median(shared), 4) : null;
        pass[arm].worstSharedItemOffPct = shared.length ? round(Math.max(...shared), 4) : null;
      }
      // Paths stay out of the results file.
      for (const arm of ["A", "B", "C", "F"]) pass[arm].volumes = pass[arm].volumes.map(({ itemSizes, ...v }) => v);
      runs.push(pass);
      section.summary = summarize(runs, ["A", "B", "C", "F"]);
      for (const [arm, row] of Object.entries(section.summary)) row.name = names[arm];
      persist(results);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

// ---- main ------------------------------------------------------------------

async function measure(only, rounds, fullRounds, base, results) {
  const exists = (list) => list.filter((p) => fs.existsSync(p)).map((p) => fs.realpathSync(p));
  if (only !== "full") {
    const ephemeral = exists(["<private:volume-path>"]);
    const homeTrees = exists([join(homedir(), "workspace/wt"), join(homedir(), ".cache")]);
    if (ephemeral.length) await subtree("ephemeral", ephemeral, rounds, results);
    if (homeTrees.length) await subtree("worktrees+cache", homeTrees, rounds, results);
  }
  if (only !== "subtree") {
    const roots = option("--full-roots", "/System/Volumes/Data,<private:volume-path>").split(",").filter((p) => fs.existsSync(p));
    await full(roots, fullRounds, base, results);
  }
}

async function main() {
  if (!fs.existsSync(join(REPO, "dist/bin/fastdu"))) throw new Error("run `npm run build` first (dist/bin/fastdu is missing)");
  const only = option("--only", null);
  // Redo the verdict of an earlier run without measuring anything.
  if (only === "verdict") {
    const earlier = JSON.parse(fs.readFileSync(outFile, "utf8"));
    persist({ ...earlier, verdict: verdict(earlier) });
    return;
  }
  const rounds = Number(option("--rounds", 3));
  const fullRounds = Number(option("--full-rounds", 2));
  sampler = buildSampler();
  const base = execFileSync("git", ["-C", REPO, "rev-parse", option("--base", "origin/main")], { encoding: "utf8" }).trim();
  let previous = {};
  if (only) {
    try {
      previous = JSON.parse(fs.readFileSync(outFile, "utf8"));
    } catch {
      // first run
    }
  }
  const results = {
    ...previous,
    benchmark: "fix-storage volume scan, ABAB stage C (interleaved, counterbalanced pairs)",
    startedAt: new Date().toISOString(),
    host: { os: `darwin ${release()}`, cpu: cpus()[0]?.model, cores: cpus().length, memoryGB: round(totalmem() / 1e9, 0), node: process.version },
    method: {
      arms: ARMS,
      order: "A B C (F), then reversed, alternating per round",
      parity: `bytes as % of arm A in the same round; an arm is kept only if it beats A by >1.1x in every pair and stays within ±${PARITY_PCT}%`,
      peakRss: `sum of resident memory over the process tree, sampled every ${SAMPLE_MS} ms with libproc (node runner included)`,
      caveat: "live disk with other agents writing, warm-ish file cache; no cache purge (needs root)",
    },
    subtrees: previous.subtrees ?? {},
  };
  try {
    await measure(only, rounds, fullRounds, base, results);
  } finally {
    if (sampler) fs.rmSync(dirname(sampler), { recursive: true, force: true });
  }
  results.finishedAt = new Date().toISOString();
  results.verdict = verdict(results);
  persist(results);
  say(`wrote ${outFile}`);
  const lines = Object.entries({ ...results.subtrees, ...(results.endToEnd ? { "end to end": results.endToEnd } : {}) });
  for (const [name, section] of lines) {
    process.stdout.write(`\n${name}\n`);
    for (const [arm, row] of Object.entries(section.summary ?? {})) {
      process.stdout.write(
        `  ${arm} ${row.name}: median ${row.medianSecs}s [${row.secs.join(", ")}] · ${row.speedupVsA}x · ` +
          `parity off ≤${row.worstParityOffPct}% · peak ${row.peakTreeRssMB} MB · kept ${row.kept}\n`,
      );
    }
  }
}

if (args[0] === "--worker") await work(args[1], args.slice(2));
else await main();
