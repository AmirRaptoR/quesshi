// The quality gate: measures the committed change against a base revision and writes quality-report.json.
// Usage: bun run quality [--base origin/main] [--lcov coverage/lcov.info] [--baseline <file>] [--out <file>] [--baseline-out <file>]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { architectureCheck } from "./architecture";
import { evaluateComplexity, isMeasured, measure, type ComplexityLimits } from "./complexity";
import { evaluateCoverage, missingLcov, parseLcov, totalCounts, type LineCounts } from "./coverage";
import { changedFiles, fileAt, mergeBase } from "./diff";
import { reportProblems, type Check, type CheckId, type Report } from "./report";
import { evaluateSuppressions, readExclusions } from "./suppressions";

interface Limits {
  complexity: ComplexityLimits;
  coverage: { changedLinesPercent: number };
}

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

function readLimits(): Limits {
  const parsed = JSON.parse(readFileSync(path.join(import.meta.dir, "limits.json"), "utf8"));
  const { cyclomaticComplexity, linesOfCode, parameters } = parsed?.complexity ?? {};
  const percent = parsed?.coverage?.changedLinesPercent;
  if (![cyclomaticComplexity, linesOfCode, parameters].every(isCount) || typeof percent !== "number" || percent < 0 || percent > 100) {
    throw new Error("scripts/quality/limits.json must hold complexity counts and a coverage percentage");
  }
  return { complexity: { cyclomaticComplexity, linesOfCode, parameters }, coverage: { changedLinesPercent: percent } };
}

function readBaseline(file: string): LineCounts {
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!isCount(parsed?.coveredLines) || !isCount(parsed?.executableLines) || parsed.coveredLines > parsed.executableLines) {
    throw new Error(`${file} must hold coveredLines and executableLines counts`);
  }
  return { coveredLines: parsed.coveredLines, executableLines: parsed.executableLines };
}

/** A check that could not run fails with the reason, so the report is still complete. */
async function safely(id: CheckId, title: string, run: () => Check | Promise<Check>): Promise<Check> {
  try {
    return await run();
  } catch (error) {
    return { id, title, status: "fail", summary: `Could not run: ${error instanceof Error ? error.message : String(error)}`, violations: [] };
  }
}

const readOrNull = (read: () => string): string | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

/** Runs the four checks for the committed change in `root` and writes the report. */
export async function runQuality(options: { root: string; base: string; lcov: string; baseline?: string; out: string; baselineOut?: string }): Promise<Report> {
  const { root } = options;
  const limits = readLimits();
  const baseCommit = mergeBase(root, options.base);
  const changes = changedFiles(root, baseCommit);
  const atHead = (file: string) => fileAt(root, "HEAD", file);

  const complexity = await safely("complexity", "Complexity of changed functions", async () => {
    const measured = changes.filter((change) => isMeasured(change.path));
    const head = await measure(measured.map((change) => ({ path: change.path, content: atHead(change.path) })));
    const base = await measure(measured.flatMap((change) => (change.basePath ? [{ path: change.basePath, content: fileAt(root, baseCommit, change.basePath) }] : [])));
    return evaluateComplexity({ changes: measured, head, base, limits: limits.complexity });
  });

  const lcovFile = path.resolve(root, options.lcov);
  const lcovName = path.relative(root, lcovFile);
  const coverage = await safely("coverage", "Coverage", () => {
    if (!existsSync(lcovFile)) return missingLcov(lcovName);
    const lcov = parseLcov(readFileSync(lcovFile, "utf8"));
    if (options.baselineOut) {
      mkdirSync(path.dirname(path.resolve(root, options.baselineOut)), { recursive: true });
      writeFileSync(path.resolve(root, options.baselineOut), `${JSON.stringify(totalCounts(lcov))}\n`);
    }
    const baseline = options.baseline ? readBaseline(path.resolve(root, options.baseline)) : null;
    return evaluateCoverage({ changes, lcov, lcovFile: lcovName, minimumChangedPercent: limits.coverage.changedLinesPercent, baseline, readHead: atHead });
  });

  const architecture = await safely("architecture", "Import boundaries", () => architectureCheck(root));

  const suppressions = await safely("suppressions", "Suppressions and exclusions", () =>
    evaluateSuppressions({
      changes,
      exclusions: { base: readExclusions((file) => readOrNull(() => fileAt(root, baseCommit, file))), head: readExclusions((file) => readOrNull(() => atHead(file))) },
    }),
  );

  const report: Report = { version: 1, checks: [complexity, coverage, architecture, suppressions] };
  const problems = reportProblems(report);
  if (problems.length > 0) throw new Error(`The quality report is malformed: ${problems.join("; ")}`);
  writeFileSync(path.resolve(root, options.out), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      base: { type: "string", default: "origin/main" },
      lcov: { type: "string", default: "coverage/lcov.info" },
      baseline: { type: "string" },
      out: { type: "string", default: "quality-report.json" },
      "baseline-out": { type: "string" },
    },
  });
  const report = await runQuality({
    root: process.cwd(),
    base: values.base,
    lcov: values.lcov,
    out: values.out,
    ...(values.baseline === undefined ? {} : { baseline: values.baseline }),
    ...(values["baseline-out"] === undefined ? {} : { baselineOut: values["baseline-out"] }),
  });
  for (const entry of report.checks) {
    console.log(`${entry.status === "pass" ? "pass" : "FAIL"}  ${entry.title}: ${entry.summary}`);
    for (const violation of entry.violations) console.log(`      ${violation.file}${violation.line === undefined ? "" : `:${violation.line}`} ${violation.message}`);
  }
  console.log(`Wrote ${values.out}`);
  if (report.checks.some((entry) => entry.status === "fail")) process.exit(1);
}
