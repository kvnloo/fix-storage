import { CATEGORIES, TIER_LABEL } from "./core/categories";
import { startDemoScan } from "./core/demo";
import { capacity, gb, size, tilde } from "./core/format";
import { startScan, type ScanSnapshot } from "./core/scan";
import { homedir } from "node:os";
import { cannotRemove, deletesForGood } from "./core/browse";
import { classify } from "./core/classify";
import { categoryFor, displayPath, scanVolume } from "./core/volume";

/** Every value given for a repeatable option (`--root A --root B`). */
function values(args: string[], name: string): string[] {
  return args.flatMap((arg, i) => (arg === name && i + 1 < args.length ? [args[i + 1]] : []));
}

function number(args: string[], name: string): number | undefined {
  const value = values(args, name).pop();
  const n = value === undefined ? NaN : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * `--json --root PATH`: whole-volume culprits, labeled. `--check PATH...`: fix-storage's own verdict on
 * removing each path (never removes it). Both print JSON and never delete anything.
 */
async function runVolume(args: string[]): Promise<void> {
  const rootPaths = values(args, "--root");
  const checkAt = args.indexOf("--check");
  if (checkAt >= 0) {
    const home = homedir();
    const extra = rootPaths.map(displayPath);
    const rows = args.slice(checkAt + 1).filter((p) => p.startsWith("/")).map((p) => {
      const path = displayPath(p);
      const category = categoryFor(path, home);
      const label = classify({ path, size: 0 }, category);
      return {
        path,
        category,
        verdict: label.verdict,
        reason: label.reason,
        cannotRemove: cannotRemove(path, home, extra),
        deletesForGood: deletesForGood(category),
      };
    });
    process.stdout.write(JSON.stringify({ checks: rows }, null, 2) + "\n");
    return;
  }
  const scans = [];
  for (const root of rootPaths) {
    scans.push(
      await scanVolume(root, {
        depth: number(args, "--depth"),
        timeoutSecs: number(args, "--timeout"),
        minBytes: number(args, "--min-gb") !== undefined ? number(args, "--min-gb")! * 1e9 : undefined,
        top: number(args, "--top"),
      }),
    );
  }
  process.stdout.write(JSON.stringify({ volumes: scans }, null, 2) + "\n");
}

/** Text and JSON output, for terminals without graphics and for scripts. Never deletes anything. */
export async function runPlain(args: string[]): Promise<void> {
  if (args.includes("--root") || args.includes("--check")) return runVolume(args);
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
