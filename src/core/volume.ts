import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { roots, type CategoryId } from "./categories";
import { classify, isWhole, type Usage, type Verdict } from "./classify";
import { usage } from "./browse";

/**
 * Whole-volume mode, for scripts and agents: one `du` pass over a volume (or any folder), then the
 * biggest things in it, each with a label, a reason and when it was last used. Never deletes anything.
 *
 *   fix-storage --json --root /System/Volumes/Data --root /Volumes/Ephemeral
 */

/** The Data volume is firmlinked onto `/`: `/System/Volumes/Data/Users/x` is `/Users/x`. */
const DATA = "/System/Volumes/Data";

export function displayPath(path: string): string {
  return path === DATA ? "/" : path.startsWith(DATA + "/") ? path.slice(DATA.length) : path;
}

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
  /** Bytes du measured under the root (less than used when folders could not be read). */
  measured: number;
  /** Folders, each holding most of the one before it: where the space is. */
  chain: Array<{ path: string; size: number }>;
  /** The biggest labeled things, largest first. */
  items: VolumeItem[];
  /** The biggest things fix-storage labels junk or unused by name (rebuildable), down to junkMinBytes. */
  junk: VolumeItem[];
  scannedAt: number;
  secs: number;
  /** True when du was stopped by the time limit, so sizes are a lower bound. */
  partial: boolean;
}

export interface VolumeOptions {
  /** du depth. Deeper finds smaller culprits but prints more lines. */
  depth?: number;
  /** Stop du after this many seconds and report what it measured. */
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
  options: { minBytes: number; home: string },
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
    const label = classify({ path: displayPath(path), size, dir: true }, categoryFor(path, options.home));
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
export function pickJunk(sizes: Map<string, number>, root: string, options: { minBytes: number; home: string }): Candidate[] {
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
    const label = classify({ path: shown, size, dir: true }, categoryFor(path, options.home));
    if ((label.verdict === "junk" || label.verdict === "unused") && label.reason !== "") {
      chosen.add(path);
      out.push({ path, size, dir: true });
    }
  }
  return out.sort((a, b) => b.size - a.size);
}

function runDu(root: string, depth: number, timeoutSecs: number): Promise<{ sizes: Map<string, number>; partial: boolean }> {
  return new Promise((done) => {
    const child = spawn("du", ["-kx", "-d", String(depth), root], { stdio: ["ignore", "pipe", "ignore"] });
    const sizes = new Map<string, number>();
    let buffer = "";
    let partial = false;
    const take = (text: string) => {
      for (const [path, bytes] of parseDu(text)) sizes.set(path, bytes);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const cut = buffer.lastIndexOf("\n");
      if (cut < 0) return;
      take(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 1);
    });
    const timer = setTimeout(() => {
      partial = true;
      child.kill();
    }, timeoutSecs * 1000);
    const finish = () => {
      clearTimeout(timer);
      if (buffer) take(buffer);
      done({ sizes, partial });
    };
    child.on("close", finish);
    child.on("error", finish);
  });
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
  const { sizes, partial } = await runDu(target, options.depth ?? 8, options.timeoutSecs ?? 900);
  const { chain, candidates } = pick(sizes, target, { minBytes, home });

  // Loose files the du pass cannot see: look inside the folders that ended up on the list.
  const files: Candidate[] = [];
  for (const c of [...candidates].sort((a, b) => b.size - a.size).slice(0, 40)) {
    if (!isWhole(c.path)) files.push(...(await bigFiles(c.path, minBytes)));
  }
  const chosen = dedupe([...candidates, ...files]).slice(0, top);
  const junk = pickJunk(sizes, target, { minBytes: options.junkMinBytes ?? 1e8, home }).slice(0, top);

  const all = [...chosen, ...junk];
  const used = await usage([...new Set(all.map((c) => displayPath(c.path)))]);
  const now = options.now ?? Date.now();
  const label = (c: Candidate): VolumeItem => {
    const path = displayPath(c.path);
    const category = categoryFor(path, home);
    const u = used.get(path);
    const l = classify({ path, size: c.size, dir: c.dir }, category, u, now);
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
  return {
    root: target,
    total,
    available,
    used: total - available,
    measured: sizes.get(target) ?? 0,
    chain: chain.map((c) => ({ path: displayPath(c.path), size: c.size })),
    items: chosen.map(label),
    junk: junk.map(label),
    scannedAt: started,
    secs: Math.round((Date.now() - started) / 100) / 10,
    partial,
  };
}
