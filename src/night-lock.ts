import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SQLITE_BUSY = 5;

const { DatabaseSync } = loadSqlite();

/** Node 22 warns that SQLite is experimental when it loads. Only that one warning is dropped. */
function loadSqlite(): typeof import("node:sqlite") {
  const { emitWarning } = process;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).startsWith("SQLite is an experimental feature")) return;
    Reflect.apply(emitWarning, process, [warning, ...rest]);
  }) as typeof emitWarning;
  try {
    return process.getBuiltinModule("node:sqlite");
  } finally {
    process.emitWarning = emitWarning;
  }
}

/**
 * Takes the lock that keeps a second Night Shift out, or throws when another one holds it. Returns the release.
 *
 * It is an SQLite exclusive lock on an empty file. The kernel drops it when the process ends for any
 * reason, SIGKILL included, so the file that stays behind never blocks a restart.
 */
export function takeNightLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new Error(`Another Night Shift is already running (it holds ${path})`);
  }
  return () => database.close();
}
