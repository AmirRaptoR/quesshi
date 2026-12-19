// Release helper for the coverage baseline shared with the pull-request job:
// a JSON object {coveredLines, executableLines} published as artifact `coverage-baseline`.
//   fetch   --repo <owner/name> --current-run <id> --out <file>   latest earlier successful Release run on main
//   percent --baseline <file>                                      prints the baseline as a full-precision percent
//   write   --lcov <path> --out <file>                             writes the baseline from an LCOV file
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseLcov } from "../quality/coverage";

export const ARTIFACT = "coverage-baseline";

export type Baseline = { coveredLines: number; executableLines: number };

export function parseBaseline(text: string, source: string): Baseline {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`Baseline ${source} is not valid JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`Baseline ${source} must be a JSON object`);
  const { coveredLines, executableLines } = value as Record<string, unknown>;
  for (const [name, n] of [["coveredLines", coveredLines], ["executableLines", executableLines]] as const) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw new Error(`Baseline ${source}: ${name} must be a non-negative integer`);
  }
  const covered = coveredLines as number;
  const executable = executableLines as number;
  if (executable === 0) throw new Error(`Baseline ${source}: executableLines must be greater than 0`);
  if (covered > executable) throw new Error(`Baseline ${source}: coveredLines exceeds executableLines`);
  return { coveredLines: covered, executableLines: executable };
}

export function baselinePercent(baseline: Baseline): number {
  return (baseline.coveredLines / baseline.executableLines) * 100;
}

async function gh(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (exit ${code}): ${err.trim()}`);
  return out;
}

/** Returns the previous baseline, or undefined when its absence is verified. */
export async function fetchBaseline(repo: string, currentRun: number): Promise<Baseline | undefined> {
  const runs = JSON.parse(
    await gh(["run", "list", "--repo", repo, "--workflow", "Release", "--branch", "main", "--status", "success", "--event", "push", "--limit", "50", "--json", "databaseId"]),
  ) as { databaseId: number }[];
  const earlier = runs.map((r) => r.databaseId).filter((id) => id !== currentRun).sort((a, b) => b - a);
  const latest = earlier[0];
  if (latest === undefined) return undefined;
  const listing = JSON.parse(await gh(["api", `repos/${repo}/actions/runs/${latest}/artifacts?per_page=100`])) as { artifacts: { name: string; expired: boolean }[] };
  if (!listing.artifacts.some((a) => a.name === ARTIFACT && !a.expired)) return undefined;
  const dir = await mkdtemp(path.join(tmpdir(), "coverage-baseline-"));
  try {
    await gh(["run", "download", String(latest), "--repo", repo, "--name", ARTIFACT, "--dir", dir]);
    const file = path.join(dir, `${ARTIFACT}.json`);
    return parseBaseline(await readFile(file, "utf8"), `from run ${latest}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function baselineFromLcov(lcov: string, source: string): Baseline {
  const { lf, lh } = parseLcov(lcov);
  if (lf === 0) throw new Error(`LCOV ${source} has no executable lines (no LF records)`);
  return { coveredLines: lh, executableLines: lf };
}

function options(argv: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!argv[i]!.startsWith("--") || value === undefined) throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    values.set(argv[i]!, value);
  }
  return values;
}

function required(values: Map<string, string>, name: string): string {
  const v = values.get(name);
  if (v === undefined) throw new Error(`Missing option ${name}`);
  return v;
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const opts = options(rest);
  if (command === "fetch") {
    const currentRun = Number(required(opts, "--current-run"));
    if (!Number.isInteger(currentRun)) throw new Error("--current-run must be an integer run id");
    const out = required(opts, "--out");
    const baseline = await fetchBaseline(required(opts, "--repo"), currentRun);
    if (baseline === undefined) console.log("No earlier coverage baseline; continuing without a base total.");
    else await writeFile(out, `${JSON.stringify(baseline)}\n`);
  } else if (command === "percent") {
    const file = required(opts, "--baseline");
    console.log(String(baselinePercent(parseBaseline(await readFile(file, "utf8"), file))));
  } else if (command === "write") {
    const lcovPath = required(opts, "--lcov");
    const lcov = await readFile(lcovPath, "utf8").catch(() => {
      throw new Error(`LCOV file ${lcovPath} is missing or unreadable`);
    });
    const baseline = baselineFromLcov(lcov, lcovPath);
    await writeFile(required(opts, "--out"), `${JSON.stringify(baseline)}\n`);
  } else {
    throw new Error("Usage: coverage-baseline.ts fetch|percent|write ...");
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
