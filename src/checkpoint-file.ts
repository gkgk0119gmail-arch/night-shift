import { readFileSync, rmSync } from "node:fs";
import { writeFileAtomicSync, type AgentWorkflowCheckpoint } from "@future-agi/omega-core";

/** The latest workflow checkpoint of the attempt in progress. No file means no attempt has one yet. */
export class CheckpointFile {
  readonly #path: string;
  readonly #runId: string;

  constructor(path: string, runId: string) {
    this.#path = path;
    this.#runId = runId;
  }

  load(): AgentWorkflowCheckpoint | undefined {
    let text: string;
    try {
      text = readFileSync(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const { runId, checkpoint } = JSON.parse(text) as { runId?: string; checkpoint?: AgentWorkflowCheckpoint };
    if (runId !== this.#runId || !checkpoint) {
      throw new Error(`${this.#path} belongs to run ${runId}, not ${this.#runId}. Was the state file lost?`);
    }
    return checkpoint;
  }

  /** Replaces the file atomically: a kill leaves the old or the new checkpoint. */
  save(checkpoint: AgentWorkflowCheckpoint): void {
    writeFileAtomicSync(this.#path, JSON.stringify({ runId: this.#runId, checkpoint }));
  }

  clear(): void {
    rmSync(this.#path, { force: true });
  }
}
