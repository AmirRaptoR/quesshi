import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FileChange } from "./diff";
import { check, type Check, type Violation } from "./report";

/** The pinned Lizard this check runs, through uv so no Python environment has to be prepared. */
export const LIZARD = ["uvx", "--from", "lizard==1.26.2", "lizard"];

export interface ComplexityLimits {
  cyclomaticComplexity: number;
  linesOfCode: number;
  parameters: number;
}

export interface FunctionMetrics extends ComplexityLimits {
  name: string;
  /** Lizard's long name and its occurrence in the file, which pairs a function with its base version. */
  key: string;
  start: number;
  end: number;
}

const METRICS: { metric: keyof ComplexityLimits; label: string }[] = [
  { metric: "cyclomaticComplexity", label: "cyclomatic complexity" },
  { metric: "linesOfCode", label: "lines of code" },
  { metric: "parameters", label: "parameters" },
];

/** The production TypeScript the check measures. */
export const isMeasured = (file: string) => /^(server|client|features)\/.+\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file);

/**
 * A changed function may not go over a limit. One that was already over it on the base branch may stay
 * there, metric by metric, but may not get worse.
 */
export function evaluateComplexity(input: { changes: FileChange[]; head: Map<string, FunctionMetrics[]>; base: Map<string, FunctionMetrics[]>; limits: ComplexityLimits }): Check {
  const violations: Violation[] = [];
  let measured = 0;
  for (const change of input.changes) {
    const baseFunctions = new Map((change.basePath ? input.base.get(change.basePath) ?? [] : []).map((fn) => [fn.key, fn]));
    for (const fn of input.head.get(change.path) ?? []) {
      if (!change.added.some(({ line }) => line >= fn.start && line <= fn.end)) continue;
      measured++;
      const before = baseFunctions.get(fn.key);
      for (const { metric, label } of METRICS) {
        const value = fn[metric];
        const limit = input.limits[metric];
        if (value <= limit || (before !== undefined && value <= before[metric])) continue;
        const was = before === undefined ? "" : ` (${before[metric]} on the base branch)`;
        violations.push({ file: change.path, line: fn.start, message: `${fn.name}(): ${label} ${value}, limit ${limit}${was}` });
      }
    }
  }
  const summary = violations.length === 0
    ? `${measured} changed ${measured === 1 ? "function" : "functions"} within the limits`
    : `${new Set(violations.map((v) => `${v.file}:${v.line}`)).size} of ${measured} changed functions over a limit`;
  return check("complexity", "Complexity of changed functions", violations, summary);
}

/** Splits one CSV record, honouring quoted fields. */
function csvFields(record: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < record.length; i++) {
    const char = record[i];
    if (quoted && char === '"' && record[i + 1] === '"') field += record[++i];
    else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      fields.push(field);
      field = "";
    } else field += char;
  }
  fields.push(field);
  return fields;
}

/** Reads Lizard's CSV: NLOC, CCN, tokens, parameters, length, location, file, name, long name, start, end. */
export function parseLizardCsv(csv: string): Map<string, FunctionMetrics[]> {
  const byFile = new Map<string, FunctionMetrics[]>();
  const seen = new Map<string, number>();
  for (const record of csv.split("\n").filter((line) => line.trim() !== "")) {
    const [nloc, ccn, , params, , , file, name, longName, start, end] = csvFields(record);
    if (file === undefined || name === undefined || longName === undefined) throw new Error(`Unexpected Lizard output: ${record}`);
    const occurrence = `${file}\n${longName}`;
    const index = seen.get(occurrence) ?? 0;
    seen.set(occurrence, index + 1);
    const functions = byFile.get(file) ?? [];
    functions.push({ name, key: `${longName}#${index}`, start: Number(start), end: Number(end), cyclomaticComplexity: Number(ccn), linesOfCode: Number(nloc), parameters: Number(params) });
    byFile.set(file, functions);
  }
  return byFile;
}

/** Measures every function in the given files with Lizard, keyed by the files' relative paths. */
export async function measure(files: { path: string; content: string }[]): Promise<Map<string, FunctionMetrics[]>> {
  if (files.length === 0) return new Map();
  const dir = mkdtempSync(path.join(tmpdir(), "quesshi-lizard-"));
  try {
    for (const file of files) {
      mkdirSync(path.dirname(path.join(dir, file.path)), { recursive: true });
      writeFileSync(path.join(dir, file.path), file.content);
    }
    const run = Bun.spawn([...LIZARD, "--csv", ...files.map((file) => file.path)], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    if (exitCode !== 0) throw new Error(`Lizard failed: ${stderr.trim()}`);
    return parseLizardCsv(stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether the pinned Lizard can run here. */
export function lizardAvailable(): boolean {
  try {
    return Bun.spawnSync([...LIZARD, "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
}
