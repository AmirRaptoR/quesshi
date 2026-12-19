// Entry point of `bun run quality`: runs the four checks and writes quality-report.json.
// Usage: bun scripts/quality/main.ts [--base <rev>] [--lcov <path>] [--base-total <percent>]
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkArchitecture } from "./architecture";
import { checkComplexity, gitComplexityIo, type ChangedFile } from "./complexity";
import { checkCoverage } from "./coverage";
import limits from "./limits.json";
import { checkSuppressions } from "./suppressions";

export const REPORT_FILE = "quality-report.json";

interface Violation {
  file: string;
  line?: number;
  message: string;
}

interface ReportEntry {
  id: "complexity" | "coverage" | "architecture" | "suppressions";
  title: string;
  status: "pass" | "fail";
  summary: string;
  violations: Violation[];
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, "-c", "core.quotepath=off", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, out, err: err.trim() };
}

/** Inclusive head line ranges added or changed per file, from a `--unified=0` diff. */
function changedFiles(diff: string): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  let current: ChangedFile | undefined;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) current = undefined;
    else if (!current && raw.startsWith("+++ ")) {
      const target = raw.slice(4);
      if (target !== "/dev/null") {
        current = { path: target.replace(/^b\//, ""), changedLines: [] };
        files.set(current.path, current);
      }
    } else if (current) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (!hunk) continue;
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) (current.changedLines as { start: number; end: number }[]).push({ start, end: start + count - 1 });
    }
  }
  return [...files.values()];
}

function parseArgs(argv: string[]): { base: string; lcov: string; baseTotal?: number } {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (!["--base", "--lcov", "--base-total"].includes(flag) || value === undefined) throw new Error(`Unknown or incomplete option: ${flag}`);
    values.set(flag, value);
  }
  const total = values.get("--base-total");
  if (total !== undefined && !Number.isFinite(Number(total))) throw new Error(`--base-total must be a number, got: ${total}`);
  return { base: values.get("--base") ?? "origin/main", lcov: values.get("--lcov") ?? "coverage/lcov.info", ...(total === undefined ? {} : { baseTotal: Number(total) }) };
}

const pct = (n: number): string => `${Number(n.toFixed(2))}%`;

async function guarded(id: ReportEntry["id"], title: string, run: () => Promise<ReportEntry>): Promise<ReportEntry> {
  try {
    return await run();
  } catch (error) {
    return { id, title, status: "fail", summary: `The ${id} check could not run: ${error instanceof Error ? error.message : String(error)}`, violations: [] };
  }
}

async function main(): Promise<number> {
  const cwd = process.cwd();
  const args = parseArgs(process.argv.slice(2));
  const reportPath = path.join(cwd, REPORT_FILE);

  const resolved = await git(cwd, ["rev-parse", "--verify", `${args.base}^{commit}`]);
  if (!resolved.ok) {
    await rm(reportPath, { force: true });
    console.error(`Cannot resolve base revision "${args.base}": ${resolved.err}`);
    return 2;
  }
  const mergeBase = await git(cwd, ["merge-base", resolved.out.trim(), "HEAD"]);
  const base = mergeBase.ok ? mergeBase.out.trim() : resolved.out.trim();
  const diffResult = await git(cwd, ["diff", "--no-color", "--no-renames", "--unified=0", base]);
  if (!diffResult.ok) {
    await rm(reportPath, { force: true });
    console.error(`Cannot diff against base revision "${args.base}": ${diffResult.err}`);
    return 2;
  }
  const diff = diffResult.out;
  const lcovFile = path.resolve(cwd, args.lcov);
  const lcovPath = path.relative(cwd, lcovFile).split(path.sep).join("/");

  const complexity = guarded("complexity", "Complexity of changed functions", async () => {
    const entry = await checkComplexity({ files: changedFiles(diff), io: gitComplexityIo(cwd, base) });
    return {
      ...entry,
      violations: entry.violations.map((v) => ({
        file: v.file,
        line: v.line,
        message: `${v.metric} ${v.value} exceeds the limit of ${v.limit}${v.base === undefined ? "" : ` (base ${v.base})`}`,
      })),
    };
  });

  const coverage = guarded("coverage", "Coverage", async () => {
    const lcov = await readFile(lcovFile, "utf8").catch(() => null);
    if (lcov === null) {
      return { id: "coverage", title: "Coverage", status: "fail", summary: `The LCOV file ${lcovPath} is missing or unreadable.`, violations: [{ file: lcovPath, message: `LCOV file ${lcovPath} is missing or unreadable; generate it with bun test --coverage --coverage-reporter=lcov` }] };
    }
    const entry = checkCoverage({ diff, lcov, lcovPath, threshold: limits.coverage.changedLines, baseTotal: args.baseTotal });
    const measured = /Changed-line coverage (\S+%)/.exec(entry.summary)?.[1];
    return {
      id: "coverage",
      title: "Coverage",
      status: entry.status,
      summary: entry.summary,
      violations: entry.violations.map((v) => ({
        file: v.file,
        ...(v.line === undefined ? {} : { line: v.line }),
        message: v.line !== undefined && measured ? `${v.message}: changed-line coverage ${measured} is below the ${pct(limits.coverage.changedLines)} minimum` : v.message,
      })),
    };
  });

  const architecture = guarded("architecture", "Architecture", async () => {
    const entry = await checkArchitecture(cwd);
    return {
      ...entry,
      violations: entry.violations.map((v) => ({ file: v.file, ...(v.line === undefined ? {} : { line: v.line }), message: `${v.rule}: ${v.description}` })),
    };
  });

  const suppressions = guarded("suppressions", "Suppressions", async () => {
    const entry = await checkSuppressions({ base, diff, cwd });
    return { ...entry, violations: entry.violations.map((v) => ({ file: v.file, message: v.message })) };
  });

  const checks = await Promise.all([complexity, coverage, architecture, suppressions]);
  await writeFile(reportPath, `${JSON.stringify({ version: 1, checks }, null, 2)}\n`);
  for (const check of checks) console.log(`${check.status === "pass" ? "PASS" : "FAIL"} ${check.id}: ${check.summary}`);
  return checks.every((c) => c.status === "pass") ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  },
);
