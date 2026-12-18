/** The quality report Conveyor reads from CI (format version 1). */
export const CHECK_IDS = ["complexity", "coverage", "architecture", "suppressions"] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export interface Violation {
  file: string;
  line?: number;
  message: string;
}

export interface Check {
  id: CheckId;
  title: string;
  status: "pass" | "fail";
  summary: string;
  violations: Violation[];
}

export interface Report {
  version: 1;
  checks: Check[];
}

/** A check whose status follows from its violations. */
export function check(id: CheckId, title: string, violations: Violation[], summary: string): Check {
  return { id, title, status: violations.length === 0 ? "pass" : "fail", summary, violations };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));
const relativeFile = (file: unknown) => typeof file === "string" && file.length > 0 && !file.startsWith("/") && !file.split("/").includes("..");

/** The problems that make a value something other than a version 1 report; empty when it is one. */
export function reportProblems(value: unknown): string[] {
  if (!isObject(value) || !hasOnly(value, ["version", "checks"])) return ["the report must be an object with only version and checks"];
  if (value.version !== 1) return ["version must be 1"];
  if (!Array.isArray(value.checks)) return ["checks must be an array"];
  const problems: string[] = [];
  const ids = value.checks.map((entry) => (isObject(entry) ? entry.id : undefined));
  for (const id of CHECK_IDS) {
    const count = ids.filter((found) => found === id).length;
    if (count !== 1) problems.push(`checks must hold exactly one ${id} entry, found ${count}`);
  }
  value.checks.forEach((entry, index) => {
    const at = `checks[${index}]`;
    if (!isObject(entry) || !hasOnly(entry, ["id", "title", "status", "summary", "violations"])) return problems.push(`${at} must be an object with only id, title, status, summary and violations`);
    if (!CHECK_IDS.includes(entry.id as CheckId)) problems.push(`${at}.id is not a known check`);
    if (typeof entry.title !== "string" || entry.title === "") problems.push(`${at}.title must be text`);
    if (entry.status !== "pass" && entry.status !== "fail") problems.push(`${at}.status must be pass or fail`);
    if (typeof entry.summary !== "string" || entry.summary === "") problems.push(`${at}.summary must be text`);
    if (!Array.isArray(entry.violations)) return problems.push(`${at}.violations must be an array`);
    entry.violations.forEach((violation, v) => {
      const where = `${at}.violations[${v}]`;
      if (!isObject(violation) || !hasOnly(violation, ["file", "line", "message"])) return problems.push(`${where} must be an object with only file, line and message`);
      if (!relativeFile(violation.file)) problems.push(`${where}.file must be a repository-relative path`);
      if (violation.line !== undefined && !(Number.isInteger(violation.line) && (violation.line as number) > 0)) problems.push(`${where}.line must be a positive integer`);
      if (typeof violation.message !== "string" || violation.message === "") problems.push(`${where}.message must be text`);
    });
  });
  return problems;
}
