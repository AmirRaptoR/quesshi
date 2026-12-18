import { readFileSync } from "node:fs";
import path from "node:path";
import { cruise, type ICruiseResult, type IForbiddenRuleType } from "dependency-cruiser";
import { check, type Check, type Violation } from "./report";

/** The import rules in AGENTS.md: the core never imports a feature, a feature never imports another. */
export const RULES: (IForbiddenRuleType & { name: string; comment: string })[] = [
  {
    name: "core-imports-feature",
    comment: "the core never imports a feature",
    severity: "error",
    from: { path: "^server/" },
    to: { path: "^features/[^/]+/" },
  },
  {
    name: "core-imports-feature-list",
    comment: "only server/main.ts imports the server feature list",
    severity: "error",
    from: { path: "^server/", pathNot: "^server/main\\.ts$" },
    to: { path: "^features/index\\.ts$" },
  },
  {
    name: "client-imports-feature",
    comment: "only client/features.ts lists the features",
    severity: "error",
    from: { path: "^client/", pathNot: "^client/features\\.ts$" },
    to: { path: "^features/" },
  },
  {
    name: "feature-imports-feature",
    comment: "a feature never imports another",
    severity: "error",
    from: { path: "^features/([^/]+)/" },
    to: { path: "^features/", pathNot: "^features/$1/" },
  },
];

/** Every production module, named one by one: without a TypeScript compiler API, dependency-cruiser finds no TypeScript in a folder. */
const productionModules = (root: string) =>
  [...new Bun.Glob("{server,client,features}/**/*.{ts,tsx}").scanSync(root)].filter((file) => !/\.test\.tsx?$/.test(file)).sort();

/** The line of the import that names this specifier, when it can be found. */
function importLine(root: string, file: string, specifier: string): number | undefined {
  const lines = readFileSync(path.join(root, file), "utf8").split("\n");
  const index = lines.findIndex((line) => line.includes(`"${specifier}"`) || line.includes(`'${specifier}'`));
  return index < 0 ? undefined : index + 1;
}

/** Cruises the production modules under the root and reports every import that breaks a rule. */
export async function architectureCheck(root: string): Promise<Check> {
  const files = productionModules(root);
  const { output } = await cruise(
    files,
    {
      baseDir: root,
      validate: true,
      ruleSet: { forbidden: RULES },
      tsPreCompilationDeps: true,
      exclude: { path: "\\.test\\.tsx?$" },
      doNotFollow: { path: "node_modules" },
    },
    { extensions: [".ts", ".tsx", ".js"] },
  );
  const result = output as ICruiseResult;
  const cruised = new Set(result.modules.map((module) => module.source));
  const missed = files.filter((file) => !cruised.has(file));
  if (missed.length > 0) {
    return check("architecture", "Import boundaries", missed.map((file) => ({ file, message: "dependency-cruiser did not read this module, so its imports were not checked" })), `${missed.length} production modules could not be read`);
  }
  const comments = new Map(RULES.map((rule) => [rule.name, rule.comment]));
  const violations: Violation[] = [];
  for (const module of result.modules) {
    for (const dependency of module.dependencies) {
      for (const rule of dependency.rules ?? []) {
        const line = importLine(root, module.source, dependency.module);
        violations.push({ file: module.source, ...(line === undefined ? {} : { line }), message: `imports ${dependency.resolved}: ${comments.get(rule.name)} (${rule.name})` });
      }
    }
  }
    const summary = violations.length === 0 ? `${files.length} production modules follow the import rules` : `${violations.length} ${violations.length === 1 ? "import breaks" : "imports break"} the import rules`;
  return check("architecture", "Import boundaries", violations, summary);
}
