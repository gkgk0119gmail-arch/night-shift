import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";

/**
 * Checks a path given on the command line and returns it as an absolute path. It must lie inside the working
 * folder or the temporary folder, so that an argument such as `--log ../../etc/x` cannot reach other files.
 */
export function cliPath(option: string, value: string): string {
  const path = resolve(value);
  if (allowedRoots().some((root) => path.startsWith(root) || `${path}${sep}` === root)) return path;
  throw new Error(`--${option} must be a path inside the working folder or the temporary folder`);
}

/** Each root ends with a separator, so `/work` does not let `/workshop` in. */
function allowedRoots(): string[] {
  const roots = [process.cwd(), tmpdir()].flatMap((root) => [resolve(root), realpathSync(root)]);
  return [...new Set(roots)].map((root) => (root.endsWith(sep) ? root : root + sep));
}
