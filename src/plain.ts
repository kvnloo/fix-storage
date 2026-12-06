import { CATEGORIES, TIER_LABEL } from "./core/categories";
import { startDemoScan } from "./core/demo";
import { capacity, gb, size, tilde } from "./core/format";
import { startScan, type ScanSnapshot } from "./core/scan";
import { homedir } from "node:os";
import { cannotRemove, deletesForGood } from "./core/browse";
import { classify } from "./core/classify";
import { ENGINES, resolveEngine, type EngineChoice } from "./core/engine";
import { browseFolder, categoryFor, displayPath, hasBuildManifest, holdsMedia, scanVolume } from "./core/volume";
import { lstatSync } from "node:fs";
import { basename } from "node:path";

/** Every value given for a repeatable option (`--root A --root B`). */
function values(args: string[], name: string): string[] {
  return args.flatMap((arg, i) => (arg === name && i + 1 < args.length ? [args[i + 1]] : []));
}

function number(args: string[], name: string): number | undefined {
  const value = values(args, name).pop();
  const n = value === undefined ? NaN : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function engineChoice(args: string[]): EngineChoice {
  if (!args.includes("--engine")) return "auto";
  const value = values(args, "--engine").pop();
  if (!ENGINES.includes(value as EngineChoice)) throw new Error(`--engine takes ${ENGINES.join(", ")}`);
  resolveEngine(value as EngineChoice);
  return value as EngineChoice;
}

/** What the usage date of an abandoned git pack is for: whether a git process may still be writing it. */
function packUsage(path: string) {
  if (!basename(path).startsWith("tmp_pack_")) return undefined;
  try {
    return { at: lstatSync(path).mtimeMs, kind: "changed" as const };
  } catch {
    return undefined;
  }
}

/**
 * `--json --root PATH`: whole-volume culprits, labeled. `--browse PATH`: one folder's contents, labeled.
 * `--check PATH...`: fix-storage's own verdict on removing each path (never removes it). All print JSON and
 * never delete anything.
 */
async function runVolume(args: string[]): Promise<void> {
  const rootPaths = values(args, "--root");
  const checkAt = args.indexOf("--check");
  if (checkAt >= 0) {
    const home = homedir();
    const extra = rootPaths.map(displayPath);
    const paths = args.slice(checkAt + 1).filter((p) => p.startsWith("/"));
    const rows = await Promise.all(paths.map(async (p) => {
      const path = displayPath(p);
      const category = categoryFor(path, home);
      let dir: boolean | undefined;
      try {
        dir = lstatSync(p).isDirectory();
      } catch {
        // Non-existent path: leave dir undefined so file-level pitfall rules still apply.
      }
      const isOut = basename(path).toLowerCase() === "out";
      const media = isOut && (await holdsMedia(path));
      const buildProject = isOut && !media ? await hasBuildManifest(p) : undefined;
      const label = classify({ path, size: 0, dir, media, buildProject }, category, packUsage(path));
      return {
        path,
        category,
        verdict: label.verdict,
        reason: label.reason,
        cannotRemove: cannotRemove(path, home, extra),
        deletesForGood: deletesForGood(category, path),
      };
    }));
    process.stdout.write(JSON.stringify({ checks: rows }, null, 2) + "\n");
    return;
  }
  const options = {
    engine: engineChoice(args),
    timeoutSecs: number(args, "--timeout"),
    minBytes: number(args, "--min-gb") !== undefined ? number(args, "--min-gb")! * 1e9 : undefined,
    top: number(args, "--top"),
  };
  if (args.includes("--browse")) {
    const folder = values(args, "--browse").pop();
    if (!folder || folder.startsWith("--")) throw new Error("--browse needs a folder");
    process.stdout.write(JSON.stringify({ browse: await browseFolder(folder, options) }, null, 2) + "\n");
    return;
  }
  if (rootPaths.length === 0) throw new Error("--fast and --engine need --root PATH or --browse PATH");
  // Roots are separate volumes or trees: walk them side by side.
  const scans = await Promise.all(
    rootPaths.map((root) => scanVolume(root, { ...options, depth: number(args, "--depth"), fast: args.includes("--fast") })),
  );
  process.stdout.write(JSON.stringify({ volumes: scans }, null, 2) + "\n");
}

const VOLUME_FLAGS = ["--root", "--check", "--browse", "--fast", "--engine"];

/** Text and JSON output, for terminals without graphics and for scripts. Never deletes anything. */
export async function runPlain(args: string[]): Promise<void> {
  if (VOLUME_FLAGS.some((flag) => args.includes(flag))) return runVolume(args);
  const json = args.includes("--json");
  const start = args.includes("--demo") ? startDemoScan : startScan;
  const live = process.stderr.isTTY === true;

  const handle = start((snapshot) => {
    if (!live || snapshot.phase === "done") return;
    const columns = process.stderr.columns ?? 80;
    const line = `Calculating ${gb(snapshot.used)}  ${tilde(snapshot.current)}`;
    process.stderr.write(`\r\x1b[2K${line.slice(0, columns - 1)}`);
  });
  process.on("SIGINT", () => {
    handle.cancel();
    if (live) process.stderr.write("\r\x1b[2K");
    process.exit(130);
  });

  const scan = await handle.done;
  if (live) process.stderr.write("\r\x1b[2K");
  process.stdout.write(json ? toJson(scan) : toText(scan));
}

function toJson(scan: ScanSnapshot): string {
  return (
    JSON.stringify(
      {
        total: scan.total,
        used: scan.used,
        available: scan.available,
        categories: CATEGORIES.map((c) => ({
          id: c.id,
          name: c.name,
          tier: c.tier,
          bytes: scan.sizes[c.id],
          largest: scan.items[c.id].slice(0, 5),
        })),
        blocked: scan.blocked,
      },
      null,
      2,
    ) + "\n"
  );
}

function toText(scan: ScanSnapshot): string {
  const lines: string[] = [];
  lines.push(`${gb(scan.used)} of ${capacity(scan.total)} used, ${gb(scan.available)} available`, "");

  const width = Math.max(...CATEGORIES.map((c) => c.name.length));
  for (const category of CATEGORIES) {
    const amount = gb(scan.sizes[category.id]).padStart(9);
    lines.push(`${category.name.padEnd(width)}  ${amount}  ${TIER_LABEL[category.tier]}`);
  }

  for (const category of CATEGORIES) {
    if (category.tier !== "safe" || scan.items[category.id].length === 0) continue;
    lines.push("", `${category.name}: ${category.blurb}`);
    for (const item of scan.items[category.id].slice(0, 5)) {
      lines.push(`  ${size(item.size).padStart(8)}  ${tilde(item.path)}`);
    }
  }

  if (scan.blocked.length > 0) {
    lines.push("", "Could not read (give your terminal Full Disk Access to include these):");
    for (const path of scan.blocked.slice(0, 8)) lines.push(`  ${tilde(path)}`);
    if (scan.blocked.length > 8) lines.push(`  and ${scan.blocked.length - 8} more`);
  }
  return lines.join("\n") + "\n";
}
