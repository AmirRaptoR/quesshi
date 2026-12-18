import { isMeasured } from "./complexity";
import type { FileChange } from "./diff";
import { check, type Check, type Violation } from "./report";

export interface LineCounts {
  coveredLines: number;
  executableLines: number;
}

/** Hits per executable line, per file, from an LCOV report. */
export type Lcov = Map<string, Map<number, number>>;

export function parseLcov(text: string): Lcov {
  const files: Lcov = new Map();
  let lines: Map<number, number> | null = null;
  for (const record of text.split("\n")) {
    if (record.startsWith("SF:")) files.set(record.slice(3), (lines = new Map()));
    else if (record.startsWith("DA:") && lines) {
      const [line, hits] = record.slice(3).split(",");
      lines.set(Number(line), Number(hits));
    } else if (record === "end_of_record") lines = null;
  }
  return files;
}

/** Covered and executable production lines in the report: the population a base total is taken from. */
export function totalCounts(lcov: Lcov): LineCounts {
  let coveredLines = 0;
  let executableLines = 0;
  for (const [file, lines] of lcov) {
    if (!isMeasured(file)) continue;
    for (const hits of lines.values()) {
      executableLines++;
      if (hits > 0) coveredLines++;
    }
  }
  return { coveredLines, executableLines };
}

/**
 * The lines Bun would count in a file no test loaded, so it is missing from the report: everything but
 * blank lines, comments, type-only imports and declarations, and lines of closing punctuation.
 */
export function estimatedExecutableLines(source: string): Set<number> {
  const executable = new Set<number>();
  let inComment = false;
  let typeDepth = 0;
  let inType = false;
  source.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (inComment) {
      if (line.includes("*/")) inComment = false;
      return;
    }
    if (line.startsWith("/*")) {
      inComment = !line.includes("*/");
      return;
    }
    if (inType || /^(export\s+)?(declare\s+)?(interface\s|type\s+\w+)/.test(line) || /^(import|export)\s+type\s/.test(line)) {
      typeDepth += (line.match(/[{[(]/g) ?? []).length - (line.match(/[}\])]/g) ?? []).length;
      inType = typeDepth > 0 || /[=|&,]$/.test(line);
      return;
    }
    if (line === "" || line.startsWith("//") || /^[{}()[\];,\s]+$/.test(line)) return;
    executable.add(index + 1);
  });
  return executable;
}

const percent = (part: number, whole: number, digits: number) => `${((part / whole) * 100).toFixed(digits)}%`;

/** Ranges such as "4-6, 9" for a sorted list of line numbers. */
function ranges(lines: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let j = i;
    while (lines[j + 1] === lines[j]! + 1) j++;
    parts.push(i === j ? `${lines[i]}` : `${lines[i]}-${lines[j]}`);
    i = j;
  }
  return parts.join(", ");
}

/**
 * Changed executable production lines must be covered up to the limit, and total coverage may not fall
 * below the base branch's. Both comparisons are exact: counts are compared, never rounded percentages.
 */
export function evaluateCoverage(input: { changes: FileChange[]; lcov: Lcov; lcovFile: string; minimumChangedPercent: number; baseline: LineCounts | null; readHead: (file: string) => string }): Check {
  const violations: Violation[] = [];
  let changedExecutable = 0;
  let changedCovered = 0;
  for (const change of input.changes) {
    if (!isMeasured(change.path)) continue;
    const reported = input.lcov.get(change.path);
    const executable = reported ? new Set(reported.keys()) : estimatedExecutableLines(input.readHead(change.path));
    const uncovered: number[] = [];
    for (const { line } of change.added) {
      if (!executable.has(line)) continue;
      changedExecutable++;
      if ((reported?.get(line) ?? 0) > 0) changedCovered++;
      else uncovered.push(line);
    }
    if (uncovered.length > 0) violations.push({ file: change.path, line: uncovered[0]!, message: `Changed ${uncovered.length === 1 ? "line" : "lines"} ${ranges(uncovered)} not covered by any test${reported ? "" : " (no test loads this file)"}` });
  }
  const changedPasses = changedCovered * 100 >= input.minimumChangedPercent * changedExecutable;
  if (changedPasses) violations.length = 0;

  const total = totalCounts(input.lcov);
  const parts = [
    changedExecutable === 0
      ? "No changed executable lines"
      : `Changed lines ${percent(changedCovered, changedExecutable, 1)} covered (${changedCovered} of ${changedExecutable}, limit ${input.minimumChangedPercent}%)`,
  ];
  if (input.baseline) {
    const { coveredLines, executableLines } = input.baseline;
    const totalText = `${percent(total.coveredLines, total.executableLines, 2)} (${total.coveredLines} of ${total.executableLines})`;
    const baseText = `${percent(coveredLines, executableLines, 2)} (${coveredLines} of ${executableLines})`;
    if (total.coveredLines * executableLines < coveredLines * total.executableLines) {
      violations.push({ file: input.lcovFile, message: `Total line coverage ${totalText} is below the base branch's ${baseText}` });
    }
    parts.push(`total ${totalText}, base ${baseText}`);
  } else {
    parts.push("no base total is available, so only changed-line coverage was checked");
  }
  return check("coverage", "Coverage", violations, parts.join("; "));
}

/** The coverage entry when there is no report to read. */
export const missingLcov = (lcovFile: string): Check =>
  check("coverage", "Coverage", [{ file: lcovFile, message: "No LCOV report: run the tests with --coverage --coverage-reporter=lcov first" }], `No LCOV report at ${lcovFile}`);
