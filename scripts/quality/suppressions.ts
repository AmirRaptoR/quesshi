import { readFile } from "node:fs/promises";
import path from "node:path";

export interface SuppressionViolation {
  /** Repository-relative path, without the diff's `a/` or `b/` prefix. */
  file: string;
  /** The added directive line, or the added exclusion pattern for a configuration change. */
  line: string;
  /** The prohibited change. */
  message: string;
}

export interface SuppressionsEntry {
  id: "suppressions";
  title: string;
  status: "pass" | "fail";
  summary: string;
  violations: SuppressionViolation[];
}

export interface SuppressionsInput {
  /** The selected base revision. */
  base: string;
  /** Unified diff from the base to the head. */
  diff: string;
  /** Root of the repository checked out at the head; defaults to the current directory. */
  cwd?: string;
}

type Category = "lint" | "type or compiler warning" | "coverage";

// Each pattern is anchored on the directive itself so that prose such as "disabled users" never matches.
const DIRECTIVES: ReadonlyArray<{ category: Category; pattern: RegExp }> = [
  { category: "lint", pattern: /\beslint-disable(?:-next-line|-line)?(?![\w-])/ },
  { category: "lint", pattern: /#\s*noqa\b/ },
  { category: "type or compiler warning", pattern: /@ts-(?:ignore|expect-error|nocheck)\b/ },
  { category: "type or compiler warning", pattern: /#\s*type:\s*ignore\b/ },
  { category: "type or compiler warning", pattern: /#\s*pragma\s+warning\s+disable\b/ },
  { category: "type or compiler warning", pattern: /\/\/\s*ignore:/ },
  { category: "coverage", pattern: /\b(?:istanbul|c8)\s+ignore\b/ },
  { category: "coverage", pattern: /#\s*pragma:\s*no\s+cover\b/ },
];

interface AddedLine {
  file: string;
  text: string;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** Collects only the lines a hunk adds. Hunk line counts tell content from headers, so an added `++ x` is not a file header. */
export function addedLines(diff: string): AddedLine[] {
  const added: AddedLine[] = [];
  let file: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0];
      if (mark === "+") {
        newLeft--;
        if (file !== null) added.push({ file, text: line.slice(1) });
        continue;
      }
      if (mark === "-") {
        oldLeft--;
        continue;
      }
      if (mark === " ") {
        oldLeft--;
        newLeft--;
        continue;
      }
      if (mark === "\\") continue;
      oldLeft = 0;
      newLeft = 0;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      file = target === "/dev/null" ? null : target.replace(/^b\//, "");
    }
  }
  return added;
}

async function gitShow(cwd: string, base: string, file: string): Promise<string | null> {
  const proc = Bun.spawn(["git", "show", `${base}:${file}`], { cwd, stdout: "pipe", stderr: "ignore" });
  const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 ? text : null;
}

async function readHead(cwd: string, file: string): Promise<string | null> {
  try {
    return await readFile(path.join(cwd, file), "utf8");
  } catch {
    return null;
  }
}

type Patterns = { ok: true; patterns: string[] } | { ok: false };

function bunfigPatterns(text: string | null): Patterns {
  if (text === null) return { ok: true, patterns: [] };
  try {
    const parsed = Bun.TOML.parse(text) as { test?: Record<string, unknown> } & Record<string, unknown>;
    const value = parsed.test?.coveragePathIgnorePatterns ?? parsed.coveragePathIgnorePatterns;
    const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
    return { ok: true, patterns: list.filter((item): item is string => typeof item === "string") };
  } catch {
    return { ok: false };
  }
}

/** ESLint flat configs are code, so the ignore globs are read as string literals instead of running the file. */
function eslintConfigPatterns(text: string | null): string[] {
  if (text === null) return [];
  const found: string[] = [];
  // Both the `ignores: [...]` property and ESLint 9's `globalIgnores([...])` call widen what lint skips.
  for (const start of text.matchAll(/\bignores\s*:\s*\[|\bglobalIgnores\s*\(\s*\[/g)) {
    let index = (start.index ?? 0) + start[0].length;
    // Quoted globs may contain `]`, so the closing bracket is only looked for outside string literals.
    while (index < text.length && text[index] !== "]") {
      const quote = text[index];
      if (quote === '"' || quote === "'" || quote === "`") {
        let value = "";
        index++;
        while (index < text.length && text[index] !== quote) {
          if (text[index] === "\\") index++;
          value += text[index] ?? "";
          index++;
        }
        found.push(value);
      }
      index++;
    }
  }
  return found;
}

function eslintIgnorePatterns(text: string | null): string[] {
  if (text === null) return [];
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

const ESLINT_CONFIGS = ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts"];

function newPatterns(base: string[], head: string[]): string[] {
  const known = new Set(base);
  return [...new Set(head)].filter((pattern) => !known.has(pattern));
}

async function configViolations(cwd: string, base: string): Promise<SuppressionViolation[]> {
  const violations: SuppressionViolation[] = [];
  const wider = (file: string, patterns: string[], kind: string) => {
    for (const pattern of patterns) violations.push({ file, line: pattern, message: `Wider ${kind} exclusion: ${file} now excludes ${pattern}, which the base did not.` });
  };

  const [bunBase, bunHead] = await Promise.all([gitShow(cwd, base, "bunfig.toml"), readHead(cwd, "bunfig.toml")]);
  const headCoverage = bunfigPatterns(bunHead);
  if (!headCoverage.ok) {
    if (bunHead !== bunBase) violations.push({ file: "bunfig.toml", line: "unparsable", message: "bunfig.toml could not be parsed, so its coverage exclusions cannot be compared with the base." });
  } else {
    const baseCoverage = bunfigPatterns(bunBase);
    wider("bunfig.toml", newPatterns(baseCoverage.ok ? baseCoverage.patterns : [], headCoverage.patterns), "coverage");
  }

  for (const file of ESLINT_CONFIGS) {
    const [before, after] = await Promise.all([gitShow(cwd, base, file), readHead(cwd, file)]);
    wider(file, newPatterns(eslintConfigPatterns(before), eslintConfigPatterns(after)), "lint");
  }

  const [ignoreBase, ignoreHead] = await Promise.all([gitShow(cwd, base, ".eslintignore"), readHead(cwd, ".eslintignore")]);
  wider(".eslintignore", newPatterns(eslintIgnorePatterns(ignoreBase), eslintIgnorePatterns(ignoreHead)), "lint");
  return violations;
}

/** Reports suppression directives the diff adds and exclusions the configuration widens compared with the base. */
export async function checkSuppressions(input: SuppressionsInput): Promise<SuppressionsEntry> {
  const violations: SuppressionViolation[] = [];
  for (const added of addedLines(input.diff)) {
    const categories = new Set(DIRECTIVES.filter(({ pattern }) => pattern.test(added.text)).map(({ category }) => category));
    for (const category of categories) violations.push({ file: added.file, line: added.text, message: `Added ${category} suppression in ${added.file}.` });
  }
  violations.push(...(await configViolations(input.cwd ?? process.cwd(), input.base)));

  const failed = violations.length > 0;
  return {
    id: "suppressions",
    title: "suppressions",
    status: failed ? "fail" : "pass",
    summary: failed ? `${violations.length} added suppression(s) or wider exclusion(s) found.` : "No suppressions were added and no exclusions were widened.",
    violations,
  };
}
