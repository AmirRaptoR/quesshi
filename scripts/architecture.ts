// The import boundaries of AGENTS.md, read by the shared quality gate with format = "lines".
// Prints `path:line: message` per violation and exits non-zero when there is one or the graph is empty.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { cruise, type IForbiddenRuleType } from "dependency-cruiser";

export interface ArchitectureViolation {
  /** Repository-relative file that holds the forbidden import. */
  file: string;
  /** 1-based line of the import, when it could be found in the file. */
  line?: number;
  message: string;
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

/** The 1-based line of the first import or export that names the specifier. */
async function lineOf(root: string, file: string, specifier: string): Promise<number | undefined> {
  const text = await readFile(path.join(root, file), "utf8").catch(() => null);
  if (text === null) return undefined;
  const quoted = [`"${specifier}"`, `'${specifier}'`];
  const index = text.split("\n").findIndex((line) => quoted.some((q) => line.includes(q)));
  return index < 0 ? undefined : index + 1;
}

/** Reports imports that cross the layer boundaries, using the real dependency graph of server/, client/ and features/. Throws when nothing could be analysed. */
export async function checkArchitecture(root: string): Promise<ArchitectureViolation[]> {
  const result = await cruise(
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
  const output = result.output;
  if (typeof output === "string") throw new Error("The dependency graph could not be read.");
  const analysed = output.modules.filter((module) => /\.tsx?$/.test(module.source) && !module.couldNotResolve).length;
  if (analysed === 0) throw new Error("No production module was analysed: the TypeScript transpiler is unavailable or server/, client/ and features/ are empty.");

  const violations: ArchitectureViolation[] = [];
  for (const module of output.modules) {
    for (const dependency of module.dependencies) {
      for (const rule of dependency.rules ?? []) {
        const definition = RULES.find((candidate) => candidate.name === rule.name);
        const line = await lineOf(root, module.source, dependency.module);
        violations.push({ file: module.source, ...(line === undefined ? {} : { line }), message: `${rule.name}: ${definition?.comment ?? rule.name}` });
      }
    }
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}

if (import.meta.main) {
  try {
    const violations = await checkArchitecture(process.cwd());
    for (const v of violations) console.log(`${v.file}${v.line === undefined ? "" : `:${v.line}`}: ${v.message}`);
    process.exit(violations.length === 0 ? 0 : 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
