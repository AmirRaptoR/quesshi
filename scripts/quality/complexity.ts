import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import limitsFile from "./limits.json";

export type ComplexityMetric = "cyclomatic complexity" | "lines of code" | "parameters";

export interface ComplexityLimits {
  ccn: number;
  nloc: number;
  params: number;
}

/** The limits of scripts/quality/limits.json; callers may override them. */
export const DEFAULT_COMPLEXITY_LIMITS: ComplexityLimits = limitsFile.complexity;

export interface FunctionMetrics {
  name: string;
  startLine: number;
  endLine: number;
  ccn: number;
  nloc: number;
  params: number;
}

export interface ChangedFile {
  /** Repository-relative path of the head file. */
  path: string;
  /** Inclusive, 1-based line ranges changed on the head. */
  changedLines: ReadonlyArray<{ start: number; end: number }>;
}

export interface ComplexityViolation {
  file: string;
  line: number;
  metric: ComplexityMetric;
  value: number;
  limit: number;
  base?: number;
}

export interface ComplexityEntry {
  id: "complexity";
  title: string;
  status: "pass" | "fail";
  summary: string;
  violations: ComplexityViolation[];
}

export interface ComplexityIo {
  /** Source of a file at the head, or null when absent. */
  readHead: (file: string) => Promise<string | null>;
  /** Source of a file at the base revision, or null when it does not exist there. */
  readBase: (file: string) => Promise<string | null>;
  /** Metrics of every function in the source. */
  measure: (source: string, file: string) => Promise<FunctionMetrics[]>;
}

export interface ComplexityInput {
  files: ReadonlyArray<ChangedFile>;
  limits?: ComplexityLimits;
  io: ComplexityIo;
}

const MEASURED = /^(server|client|features)\/.+\.(ts|tsx)$/;

const METRICS: ReadonlyArray<{ metric: ComplexityMetric; key: "ccn" | "nloc" | "params" }> = [
  { metric: "cyclomatic complexity", key: "ccn" },
  { metric: "lines of code", key: "nloc" },
  { metric: "parameters", key: "params" },
];

/** Reports added or modified functions whose metrics exceed a limit, unless the base was already as bad. */
export async function checkComplexity(input: ComplexityInput): Promise<ComplexityEntry> {
  const limits = input.limits ?? DEFAULT_COMPLEXITY_LIMITS;
  const violations: ComplexityViolation[] = [];
  let measured = 0;
  for (const file of input.files) {
    if (!MEASURED.test(file.path)) continue;
    const headSource = await input.io.readHead(file.path);
    if (headSource === null) continue;
    const head = await input.io.measure(headSource, file.path);
    const baseSource = await input.io.readBase(file.path);
    const base = baseSource === null ? [] : await input.io.measure(baseSource, file.path);
    const seen = new Map<string, number>();
    for (const fn of head) {
      const nth = seen.get(fn.name) ?? 0;
      seen.set(fn.name, nth + 1);
      if (!file.changedLines.some((r) => r.start <= fn.endLine && r.end >= fn.startLine)) continue;
      measured++;
      const before = base.filter((b) => b.name === fn.name)[nth];
      for (const { metric, key } of METRICS) {
        const value = fn[key];
        const limit = limits[key];
        if (value <= limit) continue;
        const baseValue = before?.[key];
        if (baseValue !== undefined && value <= baseValue) continue;
        const violation: ComplexityViolation = { file: file.path, line: fn.startLine, metric, value, limit };
        if (baseValue !== undefined) violation.base = baseValue;
        violations.push(violation);
      }
    }
  }
  const failed = violations.length > 0;
  return {
    id: "complexity",
    title: "Complexity of changed functions",
    status: failed ? "fail" : "pass",
    summary: failed
      ? `${violations.length} complexity violation(s) in ${measured} changed function(s).`
      : `${measured} changed function(s) within limits or no worse than the base.`,
    violations,
  };
}

/** Parses `lizard --csv` rows: NLOC,CCN,tokens,PARAM,length,"name@start-end@file",file,name,long,start,end. */
export function parseLizardCsv(csv: string): FunctionMetrics[] {
  const result: FunctionMetrics[] = [];
  for (const line of csv.split("\n")) {
    const match = /^(\d+),(\d+),\d+,(\d+),\d+,"(.+)@(\d+)-(\d+)@[^@]*"/.exec(line);
    if (!match) continue;
    result.push({ name: match[4]!, nloc: Number(match[1]), ccn: Number(match[2]), params: Number(match[3]), startLine: Number(match[5]), endLine: Number(match[6]) });
  }
  return result;
}

/** Runs the pinned Lizard (scripts/quality/requirements.txt) on a source text. */
export async function measureWithLizard(source: string, file: string): Promise<FunctionMetrics[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "quesshi-lizard-"));
  try {
    const target = path.join(dir, `source${path.extname(file)}`);
    await writeFile(target, source);
    const proc = Bun.spawn(["lizard", "--csv", target], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`lizard failed for ${file}: ${err.trim()}`);
    return parseLizardCsv(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Real I/O: head files from the working tree under `repo`, base files from `git show <rev>:<path>`. */
export function gitComplexityIo(repo: string, baseRev: string): ComplexityIo {
  return {
    readHead: async (file) => {
      try {
        return await readFile(path.join(repo, file), "utf8");
      } catch {
        return null;
      }
    },
    readBase: async (file) => {
      const proc = Bun.spawn(["git", "-C", repo, "show", `${baseRev}:${file}`], { stdout: "pipe", stderr: "pipe" });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return code === 0 ? out : null;
    },
    measure: measureWithLizard,
  };
}
