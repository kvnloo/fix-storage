import { promises as fsp, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { roots, type CategoryId } from "./categories";
import { BUILD_MANIFESTS, classify, IMAGE_FILE, IMAGE_SEQUENCE, isWhole, MEDIA_FILE, type Usage, type Verdict } from "./classify";
import { usage } from "./browse";
import { displayPath, measureTree, pool, type EngineChoice, type EngineName, type FileSize } from "./engine";
import { measureFast, type FastInfo } from "./fast";

export { displayPath };

/**
 * Whole-volume mode, for scripts and agents: one walk over a volume (or any folder), then the biggest things
 * in it, each with a label, a reason and when it was last used. Never deletes anything.
 *
 *   fix-storage --json --root /System/Volumes/Data --root <private:volume-path>
 */

export interface VolumeItem {
  path: string;
  size: number;
  dir: boolean;
  category: CategoryId;
  verdict: Verdict;
  reason: string;
  /** Milliseconds since epoch, from Spotlight's last-opened date, else the modification time. */
  lastUsed: number | null;
  lastUsedKind: Usage["kind"] | null;
}

export interface VolumeScan {
  root: string;
  total: number;
  available: number;
  used: number;
  /** Bytes measured under the root (less than used when folders could not be read). */
  measured: number;
  /** Folders, each holding most of the one before it: where the space is. */
  chain: Array<{ path: string; size: number }>;
  /** The biggest labeled things, largest first. */
  items: VolumeItem[];
  /** The biggest things fix-storage labels junk or unused by name (rebuildable), down to junkMinBytes. */
  junk: VolumeItem[];
  scannedAt: number;
  secs: number;
  /** True when the walk was stopped by the time limit, so sizes are a lower bound. */
  partial: boolean;
  /** What measured it: the native walker or du. */
  engine: EngineName;
  /** Present with `fast`: how much of this answer came from the last scan. */
  fast?: FastInfo;
}

export interface VolumeOptions {
  engine?: EngineChoice;
  /** Reuse the last scan of this root where nothing seems to have moved (see fast.ts). */
  fast?: boolean;
  /** du depth. Deeper finds smaller culprits but prints more lines. */
  depth?: number;
  /** Stop the walk after this many seconds and report what it measured. */
  timeoutSecs?: number;
  /** Items smaller than this are not listed. */
  minBytes?: number;
  /** Smallest junk/unused folder listed under `junk`. */
  junkMinBytes?: number;
  top?: number;
  home?: string;
  now?: number;
}

/** `du -k` output ("<kb>\t<path>" per line) to {path: bytes}. */
export function parseDu(text: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const kb = Number.parseInt(line.slice(0, tab), 10);
    if (Number.isFinite(kb)) sizes.set(line.slice(tab + 1), kb * 1024);
  }
  return sizes;
}

/** Which fix-storage category a path counts toward: the deepest scan root that holds it. */
export function categoryFor(path: string, home: string = homedir()): CategoryId {
  const target = resolve(displayPath(path));
  if (/\/\.Trash(es)?(\/|$)/.test(target)) return "trash";
  let best: { length: number; category: CategoryId } | null = null;
  for (const root of roots(home)) {
    const base = resolve(root.path);
    if (target !== base && !target.startsWith(base + sep)) continue;
    if (best && best.length >= base.length) continue;
    const first = relative(base, target).split(sep)[0] ?? "";
    best = { length: base.length, category: root.hidden && first.startsWith(".") ? root.hidden : root.category };
  }
  if (best) return best.category;
  if (/\/(Caches|\.cache|cache)(\/|$)/.test(target)) return "caches";
  return "documents";
}

interface Candidate {
  path: string;
  size: number;
  dir: boolean;
}

/**
 * From one du map, picks what to show: follows the dominant child down for the chain, and walks the tree
 * for the biggest things that are one unit to the user (node_modules, an .app, a cache, a build folder) or
 * that nothing smaller explains.
 */
export function pick(
  sizes: Map<string, number>,
  root: string,
  options: { minBytes: number; home: string; media?: Set<string>; buildOuts?: Set<string> },
): { chain: Candidate[]; candidates: Candidate[] } {
  const kids = new Map<string, Candidate[]>();
  for (const [path, size] of sizes) {
    if (path === root) continue;
    const parent = dirname(path);
    const list = kids.get(parent) ?? [];
    list.push({ path, size, dir: true });
    kids.set(parent, list);
  }
  for (const list of kids.values()) list.sort((a, b) => b.size - a.size);

  const chain: Candidate[] = [];
  let current = root;
  let currentSize = sizes.get(root) ?? 0;
  for (let depth = 0; depth < 32; depth++) {
    const best = (kids.get(current) ?? [])[0];
    if (!best || best.size < currentSize * 0.5) break;
    chain.push(best);
    current = best.path;
    currentSize = best.size;
    if (isWhole(best.path)) break;
  }

  const candidates: Candidate[] = [];
  const walk = (path: string) => {
    const size = sizes.get(path) ?? 0;
    if (size < options.minBytes) return;
    const item = { path, size, dir: true };
    const label = classify(
      {
        path: displayPath(path),
        size,
        dir: true,
        media: options.media?.has(path),
        buildProject: options.buildOuts ? options.buildOuts.has(path) : undefined,
      },
      categoryFor(path, options.home),
    );
    const unit = isWhole(path) || (label.verdict !== "yours" && label.reason !== "");
    const big = (kids.get(path) ?? []).filter((k) => k.size >= options.minBytes);
    if (path !== root && (unit || big.length === 0)) {
      candidates.push(item);
      return;
    }
    for (const k of big) walk(k.path);
    // Space no single child explains stays on the folder itself.
    const explained = big.reduce((sum, k) => sum + k.size, 0);
    if (path !== root && size - explained >= options.minBytes && size - explained >= size * 0.5) candidates.push(item);
  };
  walk(root);
  return { chain, candidates };
}

/**
 * Every folder fix-storage would label junk or unused by its name alone (node_modules, .next, a cache, build
 * output), at any depth and down to `minBytes`, largest first. One inside another counts once, as the outer one.
 * The scan's own roots (~/Library/Caches itself) are left out: their contents are the items.
 */
export function pickJunk(
  sizes: Map<string, number>,
  root: string,
  options: { minBytes: number; home: string; media?: Set<string>; buildOuts?: Set<string> },
): Candidate[] {
  const rootPaths = new Set(roots(options.home).map((r) => resolve(r.path)));
  const chosen = new Set<string>();
  const out: Candidate[] = [];
  const paths = [...sizes.keys()].filter((p) => p !== root && (sizes.get(p) ?? 0) >= options.minBytes);
  paths.sort((a, b) => a.length - b.length);
  for (const path of paths) {
    const shown = displayPath(path);
    if (rootPaths.has(shown)) continue;
    let up = dirname(path);
    let inside = false;
    while (up.length > 1 && up !== root) {
      if (chosen.has(up)) {
        inside = true;
        break;
      }
      up = dirname(up);
    }
    if (inside) continue;
    const size = sizes.get(path) ?? 0;
    const label = classify(
      { path: shown, size, dir: true, media: options.media?.has(path), buildProject: options.buildOuts ? options.buildOuts.has(path) : undefined },
      categoryFor(path, options.home),
    );
    if ((label.verdict === "junk" || label.verdict === "unused") && label.reason !== "") {
      chosen.add(path);
      out.push({ path, size, dir: true });
    }
  }
  return out.sort((a, b) => b.size - a.size);
}

/**
 * True when a folder holds media: video or audio, or a long run of pictures that is not a web page's assets,
 * in it or one level down. Names only; nothing is opened.
 */
export async function holdsMedia(path: string): Promise<boolean> {
  let website = false;
  const look = async (dir: string, deeper: boolean): Promise<boolean> => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    if (entries.some((e) => e.isFile() && MEDIA_FILE.test(e.name))) return true;
    if (deeper) website = entries.some((e) => e.name === "index.html");
    if (!website && entries.filter((e) => e.isFile() && IMAGE_FILE.test(e.name)).length >= IMAGE_SEQUENCE) return true;
    if (!deeper) return false;
    for (const entry of entries.filter((e) => e.isDirectory()).slice(0, 32))
      if (await look(join(dir, entry.name), false)) return true;
    return false;
  };
  return look(path, true);
}

/** True when `outDir`'s parent contains a known software build manifest. */
export async function hasBuildManifest(outDir: string): Promise<boolean> {
  const parent = dirname(outDir);
  let names: Set<string>;
  try {
    names = new Set(await fsp.readdir(parent));
  } catch {
    return false;
  }
  return BUILD_MANIFESTS.some((manifest) => names.has(manifest));
}

/** The `out` folders worth labeling that turn out to hold media, and those backed by a build manifest. */
async function inspectOutFolders(
  sizes: Map<string, number>,
  minBytes: number,
): Promise<{ media: Set<string>; buildOuts: Set<string> }> {
  const media = new Set<string>();
  const buildOuts = new Set<string>();
  const outs = [...sizes].filter(([path, size]) => size >= minBytes && basename(path).toLowerCase() === "out");
  await pool(outs, 8, async ([path]) => {
    const [isMedia, hasManifest] = await Promise.all([holdsMedia(path), hasBuildManifest(path)]);
    if (isMedia) media.add(path);
    else if (hasManifest) buildOuts.add(path);
  });
  return { media, buildOuts };
}

/** Whether `path` or a folder above it (below `root`) is in `set`. */
function within(path: string, set: Set<string>, root: string): boolean {
  for (let up = path; up.length > 1 && up !== root; up = dirname(up)) if (set.has(up)) return true;
  return false;
}

/** Files directly inside a folder, biggest first: a lone video or disk image is often the real answer. */
async function bigFiles(path: string, minBytes: number): Promise<Candidate[]> {
  let entries;
  try {
    entries = await fsp.readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      const stat = await fsp.lstat(join(path, entry.name));
      const size = stat.blocks * 512;
      if (size >= minBytes) out.push({ path: join(path, entry.name), size, dir: false });
    } catch {
      // vanished
    }
  }
  return out;
}

/**
 * Largest first, and a folder that is mostly one file inside it is listed as that file: the 6 GB state.db, not
 * the 6.2 GB folder around it and then the file again.
 */
export function dedupe(items: Candidate[]): Candidate[] {
  const files = items.filter((i) => !i.dir);
  return items
    .filter((i) => !i.dir || !files.some((f) => f.path.startsWith(i.path + "/") && f.size >= i.size * 0.5))
    .sort((a, b) => b.size - a.size);
}

export async function scanVolume(root: string, options: VolumeOptions = {}): Promise<VolumeScan> {
  const started = Date.now();
  const home = options.home ?? homedir();
  const minBytes = options.minBytes ?? 1e9;
  const top = options.top ?? 15;
  const target = resolve(root);
  let total = 0;
  let available = 0;
  try {
    const s = await fsp.statfs(target);
    total = s.blocks * s.bsize;
    available = s.bavail * s.bsize;
  } catch {
    // not mounted
  }
  const junkMinBytes = options.junkMinBytes ?? 1e8;
  const measure = {
    depth: options.depth ?? 8,
    timeoutSecs: options.timeoutSecs ?? 900,
    engine: options.engine,
    pitfallBytes: Math.min(junkMinBytes, minBytes),
  };
  let fast: FastInfo | undefined;
  let measured;
  if (options.fast) ({ measured, fast } = await measureFast(target, { ...measure, home, keepBytes: measure.pitfallBytes }));
  else measured = await measureTree(target, measure);
  const { sizes, partial, engine } = measured;
  const { media, buildOuts } = await inspectOutFolders(sizes, Math.min(junkMinBytes, minBytes));
  const { chain, candidates } = pick(sizes, target, { minBytes, home, media, buildOuts });

  // Loose files the folder walk cannot see: look inside the folders that ended up on the list.
  const files: Candidate[] = [];
  for (const c of [...candidates].sort((a, b) => b.size - a.size).slice(0, 40)) {
    if (!isWhole(c.path)) files.push(...(await bigFiles(c.path, minBytes)));
  }
  const folderJunk = pickJunk(sizes, target, { minBytes: junkMinBytes, home, media, buildOuts });
  // Abandoned git packs: files, so only named here. One inside a folder already called junk counts with it.
  const junkPaths = new Set(folderJunk.map((c) => c.path));
  const packs: Candidate[] = (measured.pitfalls as FileSize[])
    .filter((p) => !within(p.path, junkPaths, target))
    .map((p) => ({ path: p.path, size: p.size, dir: false }));
  const known = new Set([...candidates, ...files].map((c) => c.path));
  const extra = packs.filter((p) => p.size >= minBytes && !known.has(p.path));
  const junk = [...folderJunk, ...packs.filter((p) => p.size >= junkMinBytes)].sort((a, b) => b.size - a.size).slice(0, top);
  // A reused part of a cached scan can name things that are gone by now.
  const listed = dedupe([...candidates, ...files, ...extra]);
  const chosen = (options.fast ? await present(listed, top) : listed).slice(0, top);
  const shownJunk = options.fast ? await present(junk, top) : junk;

  const all = [...chosen, ...shownJunk];
  const label = await labeler(all, { home, media, buildOuts, now: options.now });
  return {
    root: target,
    total,
    available,
    used: total - available,
    measured: sizes.get(target) ?? 0,
    chain: chain.map((c) => ({ path: displayPath(c.path), size: c.size })),
    items: chosen.map(label),
    junk: shownJunk.map(label),
    scannedAt: started,
    secs: Math.round((Date.now() - started) / 100) / 10,
    partial,
    engine,
    ...(fast ? { fast } : {}),
  };
}

async function present(items: Candidate[], enough: number): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const item of items) {
    if (out.length >= enough) break;
    try {
      await fsp.lstat(item.path);
      out.push(item);
    } catch {
      // removed since the cached scan
    }
  }
  return out;
}

/** Looks up when each candidate was last used, and returns what turns one into a labeled item. */
async function labeler(
  candidates: Candidate[],
  options: { home: string; media: Set<string>; buildOuts?: Set<string>; now?: number },
): Promise<(c: Candidate) => VolumeItem> {
  const used = await usage([...new Set(candidates.map((c) => displayPath(c.path)))]);
  const now = options.now ?? Date.now();
  // A git pack's freshness is what makes it safe or not, so go by when it was written, never "opened".
  for (const c of candidates) {
    if (c.dir || !basename(c.path).startsWith("tmp_pack_")) continue;
    try {
      used.set(displayPath(c.path), { at: (await fsp.lstat(c.path)).mtimeMs, kind: "changed" });
    } catch {
      // gone
    }
  }
  return (c) => {
    const path = displayPath(c.path);
    const category = categoryFor(path, options.home);
    const u: Usage | undefined = used.get(path);
    const l = classify(
      {
        path,
        size: c.size,
        dir: c.dir,
        media: options.media.has(c.path),
        buildProject: options.buildOuts ? options.buildOuts.has(c.path) : undefined,
      },
      category,
      u,
      now,
    );
    return {
      path,
      size: c.size,
      dir: c.dir,
      category,
      verdict: l.verdict,
      reason: l.reason,
      lastUsed: u ? u.at : null,
      lastUsedKind: u ? u.kind : null,
    };
  };
}

export interface FolderListing {
  path: string;
  /** Bytes under the folder. */
  total: number;
  /** Entries directly inside, before `top` and `minBytes` cut the list. */
  count: number;
  items: VolumeItem[];
  /** True when macOS would not let the folder be listed. */
  blocked: boolean;
  engine: EngineName;
  partial: boolean;
  scannedAt: number;
  secs: number;
}

/** `--browse PATH`: everything directly inside one folder, sized and labeled, biggest first. */
export async function browseFolder(
  folder: string,
  options: Pick<VolumeOptions, "engine" | "timeoutSecs" | "minBytes" | "top" | "home" | "now"> = {},
): Promise<FolderListing> {
  const started = Date.now();
  const home = options.home ?? homedir();
  const target = resolve(folder);
  if (!(await fsp.lstat(target)).isDirectory()) throw new Error(`not a folder: ${folder}`);
  let entries: Dirent[];
  let blocked = false;
  try {
    entries = await fsp.readdir(target, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    entries = [];
    blocked = true;
  }
  const measured = await measureTree(target, {
    depth: 1,
    children: true,
    timeoutSecs: options.timeoutSecs ?? 900,
    engine: options.engine,
  });
  const all: Candidate[] = entries.map((entry) => {
    const path = join(target, entry.name);
    return { path, size: measured.sizes.get(path) ?? 0, dir: entry.isDirectory() };
  });
  const list = all
    .filter((c) => c.size >= (options.minBytes ?? 0))
    .sort((a, b) => b.size - a.size || a.path.localeCompare(b.path))
    .slice(0, options.top ?? 200);
  const media = new Set<string>();
  const buildOuts = new Set<string>();
  await pool(list, 8, async (c) => {
    if (!c.dir || basename(c.path).toLowerCase() !== "out") return;
    if (await holdsMedia(c.path)) media.add(c.path);
    else if (await hasBuildManifest(c.path)) buildOuts.add(c.path);
  });
  const label = await labeler(list, { home, media, buildOuts, now: options.now });
  return {
    path: displayPath(target),
    total: measured.sizes.get(target) ?? 0,
    count: all.length,
    items: list.map(label),
    blocked,
    engine: measured.engine,
    partial: measured.partial,
    scannedAt: started,
    secs: Math.round((Date.now() - started) / 100) / 10,
  };
}
