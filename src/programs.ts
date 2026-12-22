import { accessSync, constants } from "node:fs";
import { join } from "node:path";

/** Fixed system folders, in the order a default PATH has them. PATH itself is not used, so it cannot swap a program. */
export const PROGRAM_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] as const;

const found = new Map<string, string>();

/** The absolute path of a system program such as git, from the first of `PROGRAM_DIRS` that has it. */
export function programPath(name: string, dirs: readonly string[] = PROGRAM_DIRS): string {
  const key = `${name}\0${dirs.join("\0")}`;
  const known = found.get(key);
  if (known) return known;
  for (const dir of dirs) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
    } catch {
      continue;
    }
    found.set(key, path);
    return path;
  }
  throw new Error(`${name} was not found in ${dirs.join(", ")}`);
}
