import type { FileChange } from "./diff";
import { check, type Check, type Violation } from "./report";

const DIRECTIVES: { pattern: RegExp; kind: string }[] = [
  { pattern: /eslint-disable|biome-ignore|oxlint-disable|deno-lint-ignore/, kind: "a lint suppression" },
  { pattern: /# noqa/, kind: "a lint suppression" },
  { pattern: /\/\/ ignore:|\/\/ ignore_for_file:/, kind: "a lint suppression" },
  { pattern: /@ts-ignore|@ts-expect-error|@ts-nocheck/, kind: "a type or compiler warning suppression" },
  { pattern: /# type: ignore|#pragma warning disable/, kind: "a type or compiler warning suppression" },
  { pattern: /istanbul ignore|c8 ignore|v8 ignore|# pragma: no cover/, kind: "a coverage suppression" },
];

/** One entry of a tool's scope: a pattern it ignores, or a path it includes (losing one narrows the scope). */
export interface Exclusion {
  file: string;
  tool: string;
  setting: string;
  /** Whether the setting lists what the tool reads (include) rather than what it skips. */
  includes: boolean;
  value: string;
  line?: number;
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" ? [value] : []);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The entry with the line of the file that holds its value, when one does. */
function located(text: string, entry: Exclusion): Exclusion {
  const index = text.split("\n").findIndex((line) => line.includes(JSON.stringify(entry.value)));
  return index < 0 ? entry : { ...entry, line: index + 1 };
}

/** The scope settings of the repository's coverage (Bun) and type check (TypeScript), read through `read`. */
export function readExclusions(read: (file: string) => string | null): Exclusion[] {
  const found: Exclusion[] = [];
  const bunfig = read("bunfig.toml");
  if (bunfig !== null) {
    const parsed: unknown = Bun.TOML.parse(bunfig);
    const testSection = isObject(parsed) && isObject(parsed.test) ? parsed.test : {};
    for (const value of list(testSection.coveragePathIgnorePatterns)) found.push(located(bunfig, { file: "bunfig.toml", tool: "coverage", setting: "coveragePathIgnorePatterns", includes: false, value }));
  }
  const tsconfig = read("tsconfig.json");
  if (tsconfig !== null) {
    const parsed: unknown = Bun.JSONC.parse(tsconfig);
    const config = isObject(parsed) ? parsed : {};
    for (const value of list(config.include)) found.push(located(tsconfig, { file: "tsconfig.json", tool: "the type check", setting: "include", includes: true, value }));
    for (const value of list(config.exclude)) found.push(located(tsconfig, { file: "tsconfig.json", tool: "the type check", setting: "exclude", includes: false, value }));
  }
  return found;
}

const sameEntry = (a: Exclusion, b: Exclusion) => a.file === b.file && a.setting === b.setting && a.value === b.value;

/**
 * Code the directive scan reads. Prose may mention a directive, and the checker's own files spell them
 * out to recognise them; a change there is reviewed as a change to the gate itself.
 */
const isScanned = (file: string) => /\.(m?[jt]sx?|cjs)$/.test(file) && !file.startsWith("scripts/quality/");

/** No added line may suppress a lint, type or coverage finding, and no tool's scope may narrow. */
export function evaluateSuppressions(input: { changes: FileChange[]; exclusions: { base: Exclusion[]; head: Exclusion[] } }): Check {
  const violations: Violation[] = [];
  for (const change of input.changes.filter((change) => isScanned(change.path))) {
    for (const { line, text } of change.added) {
      const directive = DIRECTIVES.find(({ pattern }) => pattern.test(text));
      if (directive) violations.push({ file: change.path, line, message: `Adds ${directive.kind} (${directive.pattern.exec(text)![0]})` });
    }
  }
  const { base, head } = input.exclusions;
  const narrowed = [
    ...head.filter((entry) => !entry.includes && !base.some((old) => sameEntry(old, entry))).map((entry) => ({ entry, change: "gains" })),
    ...base.filter((entry) => entry.includes && !head.some((now) => sameEntry(now, entry))).map((entry) => ({ entry, change: "loses" })),
  ].sort((a, b) => Number(b.entry.includes) - Number(a.entry.includes));
  for (const { entry, change } of narrowed) {
    const line = change === "gains" ? entry.line : undefined;
    violations.push({ file: entry.file, ...(line === undefined ? {} : { line }), message: `Excludes more source from ${entry.tool}: ${entry.setting} ${change} ${JSON.stringify(entry.value)}` });
  }
  const summary = violations.length === 0 ? "No new suppressions or exclusions" : `${violations.length} new ${violations.length === 1 ? "suppression or exclusion" : "suppressions or exclusions"}`;
  return check("suppressions", "Suppressions and exclusions", violations, summary);
}
