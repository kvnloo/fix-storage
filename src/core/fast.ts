import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  displayPath,
  fastduPath,
  listing,
  measureTree,
  pool,
  resolveEngine,
  runFastdu,
  type FileSize,
  type Measurement,
  type MeasureOptions,
} from "./engine";

/**
 * `--fast`: reuse the last scan and walk only what is likely to have moved.
 *
 * The folders near the top of the tree are listed again. Below that, a folder is walked again when it is a
 * place agents and builds churn in (a "hot" root), or its modification time changed; otherwise its sizes come
 * from the cache. A folder's modification time only moves when something directly inside it is added, removed
 * or renamed, so growth deeper in a reused folder is not seen until the next full scan, which happens on its
 * own once the cache is older than the age limit. The result says how much was reused.
 */

export interface FastInfo {
  mode: "full" | "incremental";
  /** Why a full scan was needed. */
  why?: string;
  /** Seconds since the last full scan the reused sizes may date from. */
  cacheAgeSecs: number;
  /** Subtrees walked again. */
  rescanned: number;
  /** Subtrees taken from the cache, and their bytes: the part of the answer that may be stale. */
  reused: number;
  reusedBytes: number;
}

const VERSION = 1;
/** Folders above this level are always listed again. */
const CHECK_LEVEL = 3;
/** Folders deeper than CHECK_LEVEL are only remembered when at least this big. */
const KEEP_BYTES = 10e6;
const MAX_AGE_SECS = 6 * 3600;
const FANOUT = 256;
const ROOTS_PER_RUN = 400;

/** Where agents, builds and tests churn, relative to the home folder. */
const HOT_IN_HOME = [".cache", "workspace/wt", "workspace/sandbox/wt", ".claude", ".codex", ".hermes", ".t3"];
const HOT_ABSOLUTE = ["/private/tmp", "/private/var/folders"];
/** Folder names that are scratch space when they sit directly under the scanned root. */
const HOT_UNDER_ROOT = ["scratch", "tmp", "wt", "worktrees"];

interface Cache {
  version: number;
  root: string;
  depth: number;
  floor: number;
  fullScanAt: number;
  /** [path, bytes, mtimeMs or 0 when unknown or too fresh to trust]. */
  dirs: Array<[string, number, number]>;
  pitfalls: Array<[string, number]>;
}

export function cacheDir(): string {
  if (process.env.FIX_STORAGE_CACHE_DIR) return resolve(process.env.FIX_STORAGE_CACHE_DIR);
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "fix-storage");
}

function cacheFile(root: string): string {
  return join(cacheDir(), `scan-${createHash("sha256").update(root).digest("hex").slice(0, 16)}.json`);
}

export function hotRoots(root: string, home: string): string[] {
  const extra = (process.env.FIX_STORAGE_HOT ?? "").split(":").filter(Boolean);
  return [
    ...HOT_IN_HOME.map((p) => join(home, p)),
    ...HOT_ABSOLUTE,
    ...HOT_UNDER_ROOT.map((p) => join(displayPath(root), p)),
    ...extra,
  ].map((p) => resolve(p));
}

function isPackLeftover(path: string): boolean {
  return basename(path).startsWith("tmp_pack_") && dirname(path).endsWith("/objects/pack") && path.includes(".git");
}

function levelOf(root: string, path: string): number {
  const rest = relative(root, path);
  return rest === "" ? 0 : rest.split(sep).length;
}

async function load(root: string, depth: number, floor: number, maxAge: number, now: number): Promise<Cache | string> {
  let cache: Cache;
  try {
    cache = JSON.parse(await fsp.readFile(cacheFile(root), "utf8")) as Cache;
  } catch {
    return "no cache yet";
  }
  if (cache.version !== VERSION || cache.root !== root || !Array.isArray(cache.dirs)) return "cache is for something else";
  if (cache.depth < depth || cache.floor > floor) return "cache is too coarse for these options";
  if (now - cache.fullScanAt > maxAge * 1000) return "cache is too old";
  return cache;
}

async function save(
  root: string,
  depth: number,
  floor: number,
  fullScanAt: number,
  startedAt: number,
  measured: Measurement,
): Promise<void> {
  const entries = [...measured.sizes].filter(([path, size]) => size >= floor || levelOf(root, path) <= CHECK_LEVEL);
  const dirs: Cache["dirs"] = [];
  await pool(entries, 32, async ([path, size]) => {
    let mtime = 0;
    if (levelOf(root, path) <= CHECK_LEVEL) {
      try {
        const stat = await fsp.lstat(path);
        // Changed while we were measuring: do not vouch for it next time.
        if (stat.mtimeMs < startedAt - 1000) mtime = stat.mtimeMs;
      } catch {
        return;
      }
    }
    dirs.push([path, size, mtime]);
  });
  const cache: Cache = {
    version: VERSION,
    root,
    depth,
    floor,
    fullScanAt,
    dirs,
    pitfalls: measured.pitfalls.map((p) => [p.path, p.size]),
  };
  const file = cacheFile(root);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await fsp.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await fsp.writeFile(temp, JSON.stringify(cache), { mode: 0o600 });
    await fsp.rename(temp, file);
  } catch {
    // A cache that cannot be written only costs the next run its shortcut.
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

/** Walks many subtrees, each to `depth` levels below the scan root. */
async function walk(
  root: string,
  folders: string[],
  options: MeasureOptions,
  deadline: number,
): Promise<Measurement> {
  const out: Measurement = { sizes: new Map(), pitfalls: [], partial: false, engine: resolveEngine(options.engine) };
  const asked = new Set(folders);
  const add = (m: Measurement) => {
    for (const [path, size] of m.sizes) if (asked.has(path) || levelOf(root, path) <= options.depth) out.sizes.set(path, size);
    out.pitfalls.push(...m.pitfalls);
    out.partial ||= m.partial;
  };
  const left = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
  if (out.engine === "fastdu") {
    // One process for many roots, so files shared between them are counted once.
    for (let i = 0; i < folders.length; i += ROOTS_PER_RUN) {
      const batch = folders.slice(i, i + ROOTS_PER_RUN);
      try {
        add(await runFastdu(fastduPath()!, batch, { ...options, timeoutSecs: left() }));
      } catch (error) {
        if (options.engine === "fastdu") throw error;
        await pool(batch, 2, async (f) => add(await measureTree(f, { ...options, engine: "du", timeoutSecs: left() })));
      }
    }
  } else {
    await pool(folders, 4, async (folder) => {
      const depth = Math.max(0, options.depth - levelOf(root, folder));
      add(await measureTree(folder, { ...options, depth, timeoutSecs: left() }));
    });
  }
  return out;
}

async function refresh(root: string, cache: Cache, options: MeasureOptions, home: string) {
  const deadline = Date.now() + options.timeoutSecs * 1000;
  const cached = new Map(cache.dirs.map(([path, size, mtime]) => [path, { size, mtime }]));
  // Only hot places inside the root: a root that is itself inside one is judged by modification times alone.
  const top = displayPath(root);
  const inside = top.endsWith(sep) ? top : top + sep;
  const hot = hotRoots(root, home).filter((h) => h.startsWith(inside));
  const isHot = (path: string) => {
    const shown = displayPath(path);
    return hot.some((h) => shown === h || shown.startsWith(h + sep));
  };
  const holdsHot = (path: string) => {
    const shown = displayPath(path);
    const prefix = shown.endsWith(sep) ? shown : shown + sep;
    return hot.some((h) => h.startsWith(prefix));
  };

  interface Listed {
    path: string;
    level: number;
    bytes: number;
    parent: Listed | null;
  }
  const listed: Listed[] = [];
  const rescan: Array<{ path: string; parent: Listed }> = [];
  const reuse: Array<{ path: string; bytes: number; parent: Listed }> = [];
  const sizes = new Map<string, number>();
  const loosePacks: FileSize[] = [];
  const dev = (await fsp.lstat(root)).dev;

  const visit = async (path: string, level: number, parent: Listed | null): Promise<void> => {
    const known = cached.get(path);
    if (parent) {
      if (isHot(path) || !known) {
        rescan.push({ path, parent });
        return;
      }
      if (level >= CHECK_LEVEL && !holdsHot(path)) {
        let mtime = -1;
        try {
          mtime = (await fsp.lstat(path)).mtimeMs;
        } catch {
          return;
        }
        if (known.mtime !== 0 && mtime === known.mtime) reuse.push({ path, bytes: known.size, parent });
        else rescan.push({ path, parent });
        return;
      }
    }
    const seen = Date.now() < deadline ? await listing(path, dev) : null;
    if (!seen || (parent && seen.folders.length > FANOUT && !holdsHot(path))) {
      if (parent) rescan.push({ path, parent });
      return;
    }
    const node: Listed = { path, level, bytes: seen.own, parent };
    listed.push(node);
    const linked = new Set<string>();
    for (const file of seen.files) {
      if (file.id === null || !linked.has(file.id)) node.bytes += file.size;
      if (file.id !== null) linked.add(file.id);
      if (options.pitfallBytes !== undefined && file.size >= options.pitfallBytes && isPackLeftover(file.path))
        loosePacks.push({ path: file.path, size: file.size });
    }
    for (const mount of seen.foreign) {
      node.bytes += mount.size;
      sizes.set(mount.path, mount.size);
    }
    for (const folder of seen.folders) await visit(folder, level + 1, node);
  };
  await visit(root, 0, null);

  const walked = await walk(
    root,
    rescan.map((r) => r.path),
    options,
    deadline,
  );
  for (const [path, size] of walked.sizes) sizes.set(path, size);
  for (const r of rescan) r.parent.bytes += walked.sizes.get(r.path) ?? 0;

  const reused = new Set(reuse.map((r) => r.path));
  const under = (path: string) => {
    for (let up = path; up.length > root.length; up = dirname(up)) if (reused.has(up)) return true;
    return false;
  };
  for (const [path, size] of cache.dirs) if (levelOf(root, path) <= options.depth && under(path)) sizes.set(path, size);
  for (const r of reuse) r.parent.bytes += r.bytes;

  for (const node of [...listed].sort((a, b) => b.level - a.level)) {
    if (node.parent) node.parent.bytes += node.bytes;
    sizes.set(node.path, node.bytes);
  }

  for (const path of [...sizes.keys()]) if (levelOf(root, path) > options.depth) sizes.delete(path);

  const pitfalls: FileSize[] = [...walked.pitfalls, ...loosePacks];
  for (const [path, size] of cache.pitfalls) {
    if (!under(path)) continue;
    try {
      await fsp.lstat(path);
      pitfalls.push({ path, size });
    } catch {
      // gone since
    }
  }
  const measured: Measurement = {
    sizes,
    pitfalls,
    partial: walked.partial || Date.now() >= deadline,
    engine: walked.engine,
  };
  return { measured, rescanned: rescan.length, reused: reuse.length, reusedBytes: reuse.reduce((n, r) => n + r.bytes, 0) };
}

/** measureTree with the scan cache: incremental when there is a recent one, else a full scan that leaves one. */
export async function measureFast(
  root: string,
  options: MeasureOptions & { home: string; keepBytes?: number; maxAgeSecs?: number },
): Promise<{ measured: Measurement; fast: FastInfo }> {
  const target = resolve(root);
  const floor = Math.min(KEEP_BYTES, options.keepBytes ?? KEEP_BYTES);
  const env = Number(process.env.FIX_STORAGE_CACHE_MAX_AGE);
  // Remember pitfall files down to the floor, so a later run with a lower size limit still finds them.
  options = { ...options, pitfallBytes: floor };
  const maxAge = options.maxAgeSecs ?? (process.env.FIX_STORAGE_CACHE_MAX_AGE && Number.isFinite(env) ? env : MAX_AGE_SECS);
  const started = Date.now();
  let isFolder = false;
  try {
    isFolder = (await fsp.lstat(target)).isDirectory();
  } catch {
    // measured below, as nothing
  }
  const cache = isFolder ? await load(target, options.depth, floor, maxAge, started) : "not a folder";

  if (typeof cache !== "string") {
    const result = await refresh(target, cache, options, options.home);
    if (!result.measured.partial) await save(target, options.depth, floor, cache.fullScanAt, started, result.measured);
    return {
      measured: result.measured,
      fast: {
        mode: "incremental",
        cacheAgeSecs: Math.round((started - cache.fullScanAt) / 1000),
        rescanned: result.rescanned,
        reused: result.reused,
        reusedBytes: result.reusedBytes,
      },
    };
  }

  const measured = await measureTree(target, options);
  if (isFolder && !measured.partial) await save(target, options.depth, floor, started, started, measured);
  return { measured, fast: { mode: "full", why: cache, cacheAgeSecs: 0, rescanned: 1, reused: 0, reusedBytes: 0 } };
}
