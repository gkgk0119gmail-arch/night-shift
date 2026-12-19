import type { TargetConfig } from "./target-config.ts";

type Scope = Pick<TargetConfig, "tests" | "outOfScope" | "excludedImports">;

/**
 * Why an agent may not change this file, or undefined when it may. `versions` gives a file's content in
 * each version that matters, undefined where it does not exist. A file without a test is never allowed,
 * because its fix would pass the test run without being tested.
 */
export function scopeProblem(
  { tests, outOfScope, excludedImports }: Scope,
  path: string,
  versions: (path: string) => readonly (string | undefined)[],
): string | undefined {
  if (Object.values(tests).includes(path)) return `${path} is a test`;
  if (!path.endsWith(".py")) return `${path} is not a Python source file`;
  if (Object.hasOwn(outOfScope, path)) return `${path} cannot be tested: ${outOfScope[path]}`;
  const sources = versions(path);
  const module = sources.flatMap((source) => importedModules(source ?? "")).find((name) => excludedImports.includes(name));
  if (module !== undefined) return `${path} imports ${module}, which needs the simulator`;
  const test = Object.hasOwn(tests, path) ? tests[path] : undefined;
  if (test === undefined) return `${path} has no tests`;
  if (sources.includes(undefined)) return `${path} does not exist`;
  return versions(test).includes(undefined) ? `${path} has no tests: ${test} does not exist` : undefined;
}

/** Top-level module names in Python import statements. Text in a docstring can match, which only errs towards a person. */
function importedModules(source: string): string[] {
  const statements = source.matchAll(/(?:^|[;:])[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b|import[ \t]+([^;#\n]+))/gm);
  return [...statements].flatMap(([, from, list]) =>
    (from ?? list ?? "").split(",").map((name) => name.trim().split(/[.\s]/)[0] ?? ""),
  );
}
