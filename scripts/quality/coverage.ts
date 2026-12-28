// Pure `coverage` quality check: the command supplies the diff, LCOV text and
// baseline; this module never touches git, the filesystem or the environment.

const MINIMUM_TOTAL_PERCENT = 80;

export type CoverageViolation = {
  file: string;
  line?: number;
  message: string;
};

export type CoverageEntry = {
  title: "coverage";
  status: "pass" | "fail";
  summary: string;
  violations: CoverageViolation[];
};

export type CoverageInput = {
  /** Unified Git diff from base to head. */
  diff: string;
  /** Contents of the Bun LCOV output. */
  lcov: string;
  /** Repository-relative path of the LCOV input, named by total violations. */
  lcovPath: string;
  /** Minimum changed-line coverage, in percent. */
  threshold: number;
  /** Total line coverage of the latest successful main run, in percent. */
  baseTotal?: number | undefined;
};

type FileCoverage = { hits: Map<number, number> };

const normalizePath = (path: string): string => path.replace(/^\.\//, "");

export function parseLcov(lcov: string): { files: Map<string, FileCoverage>; lf: number; lh: number } {
  const files = new Map<string, FileCoverage>();
  let current: FileCoverage | undefined;
  let lf = 0;
  let lh = 0;
  for (const raw of lcov.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const name = normalizePath(line.slice(3));
      current = files.get(name) ?? { hits: new Map() };
      files.set(name, current);
    } else if (line.startsWith("DA:") && current) {
      const [no, hits] = line.slice(3).split(",");
      current.hits.set(Number(no), Number(hits));
    } else if (line.startsWith("LF:")) {
      lf += Number(line.slice(3)) || 0;
    } else if (line.startsWith("LH:")) {
      lh += Number(line.slice(3)) || 0;
    }
  }
  return { files, lf, lh };
}

type ChangedLine = { file: string; line: number; text: string };

function parseDiff(diff: string): ChangedLine[] {
  const changed: ChangedLine[] = [];
  let file: string | undefined;
  let head = 0;
  let inHunk = false;
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) {
      file = undefined;
      inHunk = false;
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      const target = raw.slice(4).split("\t")[0] ?? "";
      file = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      head = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || file === undefined) continue;
    if (raw.startsWith("+")) {
      changed.push({ file, line: head, text: raw.slice(1) });
      head++;
    } else if (raw.startsWith(" ")) {
      head++;
    }
    // "-" lines and "\ No newline" markers do not exist at head.
  }
  return changed;
}

// Bun only instruments these; docs, SQL, JSON and YAML never appear in LCOV.
const INSTRUMENTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;

// Used only for files the test run never loaded, where no DA records exist.
function looksExecutable(file: string, text: string): boolean {
  if (!INSTRUMENTED.test(file)) return false;
  const t = text.trim();
  if (t === "") return false;
  if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) return false;
  return !/^[{}()[\];,]+$/.test(t);
}

function percent(covered: number, total: number): number {
  return (covered / total) * 100;
}

// Rounding is for display only; comparisons use the raw values.
const fmt = (n: number): string => `${Number(n.toFixed(2))}%`;

export function checkCoverage(input: CoverageInput): CoverageEntry {
  const { files, lf, lh } = parseLcov(input.lcov);
  const violations: CoverageViolation[] = [];
  let executable = 0;
  let covered = 0;

  for (const c of parseDiff(input.diff)) {
    const name = normalizePath(c.file);
    const cov = files.get(name);
    let isExec: boolean;
    let isCovered = false;
    if (cov) {
      const hits = cov.hits.get(c.line);
      isExec = hits !== undefined;
      isCovered = (hits ?? 0) > 0;
    } else {
      isExec = looksExecutable(name, c.text);
    }
    if (!isExec) continue;
    executable++;
    if (isCovered) covered++;
    else
      violations.push({
        file: name,
        line: c.line,
        message: cov ? "Changed line is not covered by tests" : "Changed line is in a file the test run never loaded",
      });
  }

  const parts: string[] = [];
  let failed = false;

  if (executable === 0) {
    parts.push("No changed executable lines, so changed-line coverage passes.");
  } else {
    const pct = percent(covered, executable);
    const ok = pct >= input.threshold;
    if (!ok) failed = true;
    // Uncovered lines are only reported when the comparison fails.
    else violations.length = 0;
    parts.push(
      `Changed-line coverage ${fmt(pct)} (${covered} / ${executable} lines) ${ok ? "meets" : "is below"} the ${fmt(input.threshold)} minimum.`,
    );
  }

  if (input.baseTotal === undefined) {
    parts.push("No base total was available, so only changed-line coverage was checked.");
  } else {
    const total = lf === 0 ? 100 : percent(lh, lf);
    // At or above the minimum the total may move freely; below it, it may not drop under the base.
    const ok = total >= Math.min(MINIMUM_TOTAL_PERCENT, input.baseTotal);
    if (!ok) {
      failed = true;
      violations.push({
        file: input.lcovPath,
        message: `Total line coverage ${fmt(total)} is below the base total ${fmt(input.baseTotal)}`,
      });
    }
    parts.push(`Total line coverage ${fmt(total)} ${ok ? "meets" : "is below"} the base total ${fmt(input.baseTotal)}.`);
  }

  return { title: "coverage", status: failed ? "fail" : "pass", summary: parts.join(" "), violations };
}
