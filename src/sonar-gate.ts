import type { Issue } from "./issue-queue.ts";
import { OutageError } from "./night.ts";
import { asObject, fetchJson, fetchOpenIssues } from "./sonar-issues.ts";

export interface PullVerdict {
  readonly passed: boolean;
  /** The conditions of the quality gate that failed, in words. */
  readonly conditions: readonly string[];
  readonly newIssues: readonly Issue[];
}

export interface IssueStatus {
  readonly state: "open" | "fixed" | "other";
  /** SonarQube's own words for it. */
  readonly label: string;
  /** Where the issue is now. Earlier merges move lines. */
  readonly line: number | undefined;
}

const API = "https://sonarcloud.io/api/";
const SHA = /^[0-9a-f]{40}$/;

/** What SonarQube Cloud says about one public project. It only reads, and needs no token. */
export class SonarGate {
  readonly project: string;
  readonly #fetch: (url: URL) => Promise<unknown>;

  constructor(project: string, fetchPage: (url: URL) => Promise<unknown> = fetchJson) {
    this.project = project;
    this.#fetch = fetchPage;
  }

  /** The verdict on exactly this commit of a pull request, or undefined while there is none. */
  pullRequest(number: number, commit: string): Promise<PullVerdict | undefined> {
    return this.#read(async () => {
      const { pullRequests } = asObject(await this.#get("project_pull_requests/list", { project: this.project }));
      if (!Array.isArray(pullRequests)) throw new Error("SonarQube sent no list of pull requests");
      const found = pullRequests.map(asObject).find(({ key }) => key === String(number));
      // A pull request that is being analysed for the first time has no commit or status yet.
      const { sha } = asObject(found?.["commit"] ?? {});
      const { qualityGateStatus, bugs, vulnerabilities, codeSmells } = asObject(found?.["status"] ?? {});
      if (sha !== commit || (qualityGateStatus !== "OK" && qualityGateStatus !== "ERROR")) return undefined;

      const newIssues = await fetchOpenIssues(this.project, this.#fetch, { pullRequest: String(number) });
      // The counts come with the analysis, but the search index can lag behind. A missing issue must not look like none.
      const counted = [bugs, vulnerabilities, codeSmells].reduce<number>((sum, count) => sum + (typeof count === "number" ? count : 0), 0);
      if (newIssues.length < counted) return undefined;
      const conditions = qualityGateStatus === "OK" ? [] : await this.#failedConditions(number);
      return { passed: qualityGateStatus === "OK", conditions, newIssues };
    });
  }

  /** The commits of main that were analysed, newest first. */
  mainRevisions(): Promise<string[]> {
    return this.#read(async () => {
      const { analyses } = asObject(await this.#get("project_analyses/search", { project: this.project, ps: "20" }));
      if (!Array.isArray(analyses)) throw new Error("SonarQube sent no list of analyses");
      return analyses.map((analysis) => asObject(analysis)["revision"]).filter((revision): revision is string => typeof revision === "string" && SHA.test(revision));
    });
  }

  /** How an issue stands on main. */
  issue(key: string): Promise<IssueStatus> {
    return this.#read(async () => {
      const { issues } = asObject(await this.#get("issues/search", { componentKeys: this.project, issues: key, ps: "1" }));
      if (!Array.isArray(issues)) throw new Error("SonarQube sent no list of issues");
      const found = issues.map(asObject).find((issue) => issue["key"] === key);
      if (!found) return { state: "other", label: "not listed", line: undefined };
      const { status, resolution, line } = found;
      const label = [status, resolution].filter((word): word is string => typeof word === "string" && /^[A-Z_-]{1,30}$/.test(word)).join(", ") || "unknown";
      const state = resolution === undefined || resolution === null ? "open" : status === "CLOSED" && resolution === "FIXED" ? "fixed" : "other";
      return { state, label, line: typeof line === "number" && Number.isInteger(line) && line > 0 ? line : undefined };
    });
  }

  /** Whether the project is public, and when it was last analysed. */
  component(): Promise<{ readonly visibility: string; readonly analysisDate: string | undefined }> {
    return this.#read(async () => {
      const component = asObject(asObject(await this.#get("components/show", { component: this.project }))["component"]);
      const date = component["analysisDate"];
      return { visibility: String(component["visibility"]), analysisDate: typeof date === "string" ? date : undefined };
    });
  }

  async #failedConditions(number: number): Promise<string[]> {
    const status = asObject(asObject(await this.#get("qualitygates/project_status", { projectKey: this.project, pullRequest: String(number) }))["projectStatus"]);
    const conditions = Array.isArray(status["conditions"]) ? status["conditions"].map(asObject) : [];
    const word = (value: unknown) => (/^[\w.-]{1,60}$/.test(String(value)) ? String(value) : "?");
    return conditions
      .filter((condition) => condition["status"] === "ERROR")
      .map((condition) => `${word(condition["metricKey"])} is ${word(condition["actualValue"])}, the limit is ${word(condition["errorThreshold"])}`);
  }

  #get(path: string, query: Record<string, string>): Promise<unknown> {
    const url = new URL(API + path);
    url.search = new URLSearchParams(query).toString();
    return this.#fetch(url);
  }

  /** Nothing SonarQube sends, or fails to send, says that a fix is bad, unless it is a clear verdict. */
  async #read<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw new OutageError("SonarQube problem", (error instanceof Error ? error.message : String(error)).slice(0, 500));
    }
  }
}
