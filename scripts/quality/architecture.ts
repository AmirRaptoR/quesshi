import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { cruise, type IForbiddenRuleType } from "dependency-cruiser";

export interface ArchitectureViolation {
  /** Repository-relative file that holds the forbidden import. */
  file: string;
  /** 1-based line of the import, when it could be found in the file. */
  line?: number;
  /** Name of the violated rule. */
  rule: string;
  /** What the rule forbids. */
  description: string;
}

export interface ArchitectureEntry {
  id: "architecture";
  title: string;
  status: "pass" | "fail";
  summary: string;
  violations: ArchitectureViolation[];
}

const PRODUCTION = "^(server|client|features)/";
const TESTS = "(^|/)tests/|\\.test\\.tsx?$";

/** The import boundaries of AGENTS.md, rule 1 and the two hand-written feature lists. */
const RULES: IForbiddenRuleType[] = [
  {
    name: "server-no-feature-imports",
    comment: "The server never imports a feature; only server/main.ts imports the feature list features/index.ts.",
    severity: "error",
    from: { path: "^server/", pathNot: "^server/main\\.tsx?$" },
    to: { path: "^features/" },
  },
  {
    name: "server-main-only-imports-feature-list",
    comment: "server/main.ts may import the feature list only, never a feature implementation.",
    severity: "error",
    from: { path: "^server/main\\.tsx?$" },
    to: { path: "^features/", pathNot: "^features/index\\.tsx?$" },
  },
  {
    name: "client-no-feature-imports",
    comment: "The client never imports a feature; only client/features.ts does.",
    severity: "error",
    from: { path: "^client/", pathNot: "^client/features\\.tsx?$" },
    to: { path: "^features/" },
  },
  {
    name: "no-cross-feature-imports",
    comment: "A feature never imports another feature.",
    severity: "error",
    from: { path: "^features/([^/]+)/" },
    to: { path: "^features/[^/]+/", pathNot: "^features/$1/" },
  },
];

const failed = (summary: string): ArchitectureEntry => ({ id: "architecture", title: "Architecture", status: "fail", summary, violations: [] });

/** The 1-based line of the first import or export that names the specifier. */
async function lineOf(root: string, file: string, specifier: string): Promise<number | undefined> {
  const text = await readFile(path.join(root, file), "utf8").catch(() => null);
  if (text === null) return undefined;
  const quoted = [`"${specifier}"`, `'${specifier}'`];
  const index = text.split("\n").findIndex((line) => quoted.some((q) => line.includes(q)));
  return index < 0 ? undefined : index + 1;
}

/** Reports imports that cross the layer boundaries, using the real dependency graph of server/, client/ and features/. */
export async function checkArchitecture(root: string): Promise<ArchitectureEntry> {
  const previous = process.cwd();
  let result;
  try {
    process.chdir(root);
    result = await cruise(
      ["server", "client", "features"].filter((dir) => existsSync(path.join(root, dir))),
      {
        baseDir: root,
        includeOnly: PRODUCTION,
        exclude: { path: TESTS },
        tsPreCompilationDeps: true,
        validate: true,
        ruleSet: { forbidden: RULES },
      },
    );
  } finally {
    process.chdir(previous);
  }
  const output = result.output;
  if (typeof output === "string") return failed("The dependency graph could not be read.");
  const analysed = output.modules.filter((module) => /\.tsx?$/.test(module.source) && !module.couldNotResolve).length;
  if (analysed === 0) return failed("No production module was analysed: the TypeScript transpiler is unavailable or server/, client/ and features/ are empty.");

  const violations: ArchitectureViolation[] = [];
  for (const module of output.modules) {
    for (const dependency of module.dependencies) {
      for (const rule of dependency.rules ?? []) {
        const definition = RULES.find((candidate) => candidate.name === rule.name);
        violations.push({
          file: module.source,
          ...(await lineOf(root, module.source, dependency.module).then((line) => (line === undefined ? {} : { line }))),
          rule: rule.name,
          description: definition?.comment ?? rule.name,
        });
      }
    }
  }
  violations.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  const status = violations.length === 0 ? "pass" : "fail";
  const summary =
    status === "pass"
      ? `No forbidden imports in ${analysed} production modules.`
      : `${violations.length} forbidden import${violations.length === 1 ? "" : "s"} in ${analysed} production modules.`;
  return { id: "architecture", title: "Architecture", status, summary, violations };
}
