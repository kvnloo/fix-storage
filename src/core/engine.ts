import { execFile, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, promises as fsp } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Measures folder trees. Two engines, same answer shape ({path: bytes}, as `du -kx -d N` would report):
 *
 *   fastdu  the native walker in native/fastdu.c: getattrlistbulk on a work-stealing thread pool
 *   du      macOS `du -kx` per volume (concurrent across separate `--root`s, accurate hardlinks)
 *
 * Neither ever writes to what it measures.
 */

export type EngineChoice = "auto" | "fastdu" | "du";
export type EngineName = "fastdu" | "du";

export const ENGINES: EngineChoice[] = ["auto", "fastdu", "du"];

/** The Data volume is firmlinked onto `/`: `/System/Volumes/Data/Users/x` is `<private:local-path>`. */
const DATA = "/System/Volumes/Data";

export function displayPath(path: string): string {
  return path === DATA ? "/" : path.startsWith(DATA + "/") ? path.slice(DATA.length) : path;
}

export interface FileSize {
  path: string;
  size: number;
}

export interface Measurement {
  sizes: Map<string, number>;
  /** Abandoned git packs (tmp_pack_*) of at least `pitfallBytes`, which a folder-only walk cannot name. */
  pitfalls: FileSize[];
  /** True when the time limit stopped the walk, so sizes are lower bounds. */
  partial: boolean;
  engine: EngineName;
}

export interface MeasureOptions {
  depth: number;
  timeoutSecs: number;
  engine?: EngineChoice;
  pitfallBytes?: number;
  /** Also list the loose files directly inside the root (implies depth 1). */
  children?: boolean;
}

/** Where `npm run build` puts the native walker, or null when there is none for this machine. */
export function fastduPath(): string | null {
  if (process.platform !== "darwin") return null;
  const path = process.env.FIX_STORAGE_FASTDU ?? join(__dirname, "..", "bin", "fastdu");
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

/** Without a UTF-8 locale macOS du rewrites non-ASCII names ("×" comes out as a lone byte). */
function duEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "en_US.UTF-8" };
}

/** Reads "<kb>\t<path>" lines ("!"-prefixed ones are pitfall files) as a child process prints them. */
function collect(child: ChildProcess, sizes: Map<string, number>, pitfalls: FileSize[]): () => void {
  let buffer = "";
  const take = (line: string) => {
    const tab = line.indexOf("\t");
    if (tab < 0) return;
    const pitfall = line.startsWith("!");
    const kb = Number.parseInt(line.slice(pitfall ? 1 : 0, tab), 10);
    if (!Number.isFinite(kb)) return;
    if (pitfall) pitfalls.push({ path: line.slice(tab + 1), size: kb * 1024 });
    else sizes.set(line.slice(tab + 1), kb * 1024);
  };
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) take(line);
  });
  return () => {
    if (buffer) take(buffer);
    buffer = "";
  };
}

/**
 * Runs the native walker over one or more roots in a single process, so a file hard linked across them is
 * counted once. Rejects when it cannot do the job, so the caller can fall back.
 */
export function runFastdu(binary: string, roots: string[], options: MeasureOptions): Promise<Measurement> {
  const args = ["--timeout", String(options.timeoutSecs)];
  if (options.children) args.push("--children");
  else args.push("-d", String(options.depth));
  if (options.pitfallBytes !== undefined) args.push("--pitfalls", String(Math.ceil(options.pitfallBytes)));
  args.push("--", ...roots);
  return new Promise((done, fail) => {
    const sizes = new Map<string, number>();
    const pitfalls: FileSize[] = [];
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "ignore"] });
    const flush = collect(child, sizes, pitfalls);
    // It stops itself at --timeout; this only covers a walker that cannot even do that.
    const timer = setTimeout(() => child.kill("SIGKILL"), (options.timeoutSecs + 30) * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      flush();
      // 1 with output: some root was missing but the rest were measured.
      if (code === 0 || code === 3 || (code === 1 && sizes.size > 0))
        done({ sizes, pitfalls, partial: code === 3, engine: "fastdu" });
      else fail(new Error(`fastdu exited with ${code ?? child.signalCode}`));
    });
  });
}

// ---- du ------------------------------------------------------------------

const STALL_CHECK_MS = 5000;

interface Deadline {
  at: number;
  hit: boolean;
}

/**
 * CPU time a process has used, or null when it cannot be asked. `ps` is setuid, and a sandbox that refuses to
 * run it makes execFile throw on the spot instead of calling back.
 */
function cpuTime(pid: number): Promise<string | null> {
  return new Promise((done) => {
    try {
      execFile("ps", ["-o", "cputime=", "-p", String(pid)], (error, stdout) => done(error ? null : stdout.trim() || null));
    } catch {
      done(null);
    }
  });
}

/**
 * One `du` process into `sizes`. Killed at the deadline, or when it has used no CPU between two checks:
 * that is du waiting on a macOS privacy prompt that may never be answered. Where CPU time cannot be read,
 * only the deadline applies.
 */
function du(args: string[], sizes: Map<string, number>, deadline: Deadline): Promise<void> {
  return new Promise((done) => {
    const left = deadline.at - Date.now();
    if (left <= 0) {
      deadline.hit = true;
      return done();
    }
    const child = spawn("du", args, { stdio: ["ignore", "pipe", "ignore"], env: duEnv() });
    const flush = collect(child, sizes, []);
    const timer = setTimeout(() => {
      deadline.hit = true;
      child.kill();
    }, left);
    let lastCpu = "";
    const watchdog = setInterval(async () => {
      if (child.pid === undefined) return;
      const cpu = await cpuTime(child.pid);
      if (cpu === null) return;
      if (cpu === lastCpu) {
        deadline.hit = true;
        child.kill();
      }
      lastCpu = cpu;
    }, STALL_CHECK_MS);
    const finish = () => {
      clearTimeout(timer);
      clearInterval(watchdog);
      flush();
      done();
    };
    child.on("close", finish);
    child.on("error", finish);
  });
}

export async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}

export interface Listing {
  /** Bytes of the folder itself. */
  own: number;
  /** Subfolders on the same device, still to be measured. */
  folders: string[];
  /** Mount points and firmlinks onto another device: du -x counts the folder and stays out. */
  foreign: FileSize[];
  /** Everything else directly inside; `id` identifies a file with more than one hard link. */
  files: Array<FileSize & { id: string | null }>;
}

/** One folder's direct contents, or null when it cannot be read. */
export async function listing(path: string, dev: number): Promise<Listing | null> {
  let entries;
  let own = 0;
  try {
    const stat = await fsp.lstat(path);
    own = stat.blocks * 512;
    entries = await fsp.readdir(path, { withFileTypes: true });
  } catch {
    return null;
  }
  const folders: string[] = [];
  const foreign: FileSize[] = [];
  const files: Array<FileSize & { id: string | null }> = [];
  await pool(entries, 32, async (entry) => {
    const child = join(path, entry.name);
    try {
      const stat = await fsp.lstat(child);
      if (!stat.isDirectory()) files.push({ path: child, size: stat.blocks * 512, id: stat.nlink > 1 ? `${stat.dev}:${stat.ino}` : null });
      else if (stat.dev !== dev) foreign.push({ path: child, size: stat.blocks * 512 });
      else folders.push(child);
    } catch {
      // vanished
    }
  });
  return { own, folders, foreign, files };
}

/**
 * `du -kx -d depth root` on one root (with loose child files when `--browse` asks for them).
 * Replaced the subtree-splitting parallel `du` fallback after ABAB Stage-C benchmarking showed subtree splitting
 * slowed worktree walks (0.79x) and double-counted cross-subtree hardlinks. Multiple `--root`s still run concurrently.
 */
export async function runPlainDu(root: string, options: MeasureOptions): Promise<Measurement> {
  const depth = options.children ? 1 : options.depth;
  const deadline: Deadline = { at: Date.now() + options.timeoutSecs * 1000, hit: false };
  const sizes = new Map<string, number>();
  const result = (): Measurement => ({ sizes, pitfalls: [], partial: deadline.hit, engine: "du" });

  let stat;
  try {
    stat = await fsp.lstat(root);
    if (!stat.isDirectory()) {
      sizes.set(root, stat.blocks * 512);
      return result();
    }
  } catch {
    return result();
  }

  await du(["-kx", "-d", String(depth), root], sizes, deadline);
  if (options.children) {
    const seen = await listing(root, stat.dev);
    if (seen) for (const file of seen.files) sizes.set(file.path, file.size);
  }
  return result();
}

/** Abandoned git packs under the pack folders a folder-only walk saw. */
export async function packLeftovers(sizes: Map<string, number>, minBytes: number): Promise<FileSize[]> {
  const out: FileSize[] = [];
  const packs = [...sizes].filter(([path, size]) => size >= minBytes && path.endsWith("/objects/pack") && path.includes(".git"));
  for (const [dir] of packs) {
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith("tmp_pack_")) continue;
      try {
        const size = (await fsp.lstat(join(dir, name))).blocks * 512;
        if (size >= minBytes) out.push({ path: join(dir, name), size });
      } catch {
        // git finished with it
      }
    }
  }
  return out;
}

/** The engine a choice means on this machine. Throws when fastdu was asked for by name and there is none. */
export function resolveEngine(choice: EngineChoice = "auto"): EngineName {
  if (choice === "du") return "du";
  if (fastduPath()) return "fastdu";
  if (choice === "fastdu") throw new Error("fastdu is not built for this machine (npm run build:native), or use --engine du");
  return "du";
}

/** Measures one folder tree with the chosen engine. `auto` falls back to du if the native walker fails. */
export async function measureTree(root: string, options: MeasureOptions): Promise<Measurement> {
  const target = resolve(root);
  if (resolveEngine(options.engine) === "fastdu") {
    try {
      return await runFastdu(fastduPath()!, [target], options);
    } catch (error) {
      if (options.engine === "fastdu") throw error;
    }
  }
  const measured = await runPlainDu(target, options);
  if (options.pitfallBytes !== undefined) measured.pitfalls = await packLeftovers(measured.sizes, options.pitfallBytes);
  return measured;
}
