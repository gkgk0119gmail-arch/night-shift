#!/usr/bin/env node
// Stands in for `gh api` in tests. GitHub is a bare repository (remote.git) and github.json, both beside
// this file. It talks to no network. github.json also lists troubles, each used once:
// { method, path, stderr, after: true when the request is carried out and only its answer is lost, push: true
// when someone pushes to the pull request just before a merge }.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const file = join(here, "github.json");
const github = JSON.parse(readFileSync(file, "utf8"));
const save = () => {
  writeFileSync(`${file}.tmp`, JSON.stringify(github));
  renameSync(`${file}.tmp`, file);
};
const IDENTITY = { GIT_AUTHOR_NAME: "GitHub", GIT_AUTHOR_EMAIL: "noreply@github.com", GIT_COMMITTER_NAME: "GitHub", GIT_COMMITTER_EMAIL: "noreply@github.com" };
// The same fixed folders as src/programs.ts. This file is copied away from the source, so it cannot import that.
const GIT = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map((dir) => join(dir, "git")).find((path) => existsSync(path)) ?? "/usr/bin/git";
const git = (...args) => execFileSync(GIT, args, { cwd: join(here, "remote.git"), encoding: "utf8", env: { ...process.env, ...IDENTITY }, stdio: ["ignore", "pipe", "pipe"] }).trim();

const [command, ...args] = process.argv.slice(2);
const options = {};
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (["--hostname", "--method", "--input"].includes(args[i])) options[args[i]] = args[++i];
  else rest.push(args[i]);
}
if (command !== "api" || rest.length !== 1 || rest[0].startsWith("-") || options["--hostname"] !== "github.com") {
  console.error("fake gh: unexpected arguments");
  process.exit(2);
}
const method = options["--method"];
const [path, query = ""] = rest[0].split("?");
const body = options["--input"] === "-" ? JSON.parse(readFileSync(0, "utf8")) : undefined;
github.requests.push({ method, path, body });

const fail = (status, message) => {
  save();
  console.log(JSON.stringify({ message, errors: [{ message }] }));
  console.error(`gh: ${message} (HTTP ${status})`);
  process.exit(1);
};
const trouble = github.trouble.findIndex((one) => one.method === method && new RegExp(one.path).test(path));
const [found] = trouble === -1 ? [] : github.trouble.splice(trouble, 1);
const loseAnswer = () => {
  save();
  console.error(found.stderr);
  process.exit(1);
};
if (found && !found.after && !found.push) loseAnswer();

const head = (pull) => {
  try {
    return (pull.head = git("rev-parse", "--verify", `refs/heads/${pull.branch}`));
  } catch {
    return pull.head;
  }
};
const mergeTree = (pull) => {
  try {
    return git("merge-tree", "--write-tree", "main", head(pull)).split("\n")[0];
  } catch {
    return undefined;
  }
};
const view = (pull) => ({
  number: pull.number,
  state: pull.state,
  title: pull.title,
  body: pull.body,
  merged_at: pull.merged_at ?? null,
  merge_commit_sha: pull.merge ?? null,
  head: { ref: pull.branch, sha: pull.state === "open" ? head(pull) : pull.head, repo: { full_name: github.repository } },
  base: { ref: "main" },
  mergeable: pull.state === "open" ? mergeTree(pull) !== undefined : null,
});

const repo = `repos/${github.repository}`;
const [, number, part] = /\/(?:pulls|issues)\/(\d+)(?:\/(\w+))?$/.exec(path) ?? [];
const pull = github.pulls.find((one) => one.number === Number(number));
let answer;
if (method === "GET" && path === "user") answer = { login: "demo" };
else if (method === "GET" && path === repo) {
  answer = { full_name: github.repository, private: github.visibility !== "public", visibility: github.visibility, archived: false, default_branch: "main", permissions: { push: true } };
} else if (method === "GET" && path === `${repo}/pulls`) {
  const branch = new URLSearchParams(query).get("head").split(":")[1];
  answer = github.pulls.filter((one) => one.branch === branch).map(view).reverse();
} else if (method === "POST" && path === `${repo}/pulls`) {
  if (github.pulls.some((one) => one.branch === body.head && one.state === "open")) fail(422, `A pull request already exists for demo:${body.head}.`);
  const opened = { number: github.pulls.length + 1, state: "open", branch: body.head, title: body.title, body: body.body };
  head(opened);
  github.pulls.push(opened);
  answer = view(opened);
} else if (!pull) fail(404, "Not Found");
else if (method === "GET" && part === undefined) answer = view(pull);
else if (method === "PATCH" && part === undefined) {
  head(pull);
  Object.assign(pull, body);
  answer = view(pull);
} else if (part === "comments" && method === "GET") answer = pull.comments ?? [];
else if (part === "comments" && method === "POST") (pull.comments ??= []).push((answer = { body: body.body }));
else if (part === "merge" && method === "PUT") {
  if (found?.push) git("update-ref", `refs/heads/${pull.branch}`, git("commit-tree", `${head(pull)}^{tree}`, "-p", head(pull), "-m", "By hand"));
  if (pull.state !== "open") fail(405, "Pull Request is not mergeable");
  if (body.sha !== head(pull)) fail(409, "Head branch was modified. Review and try the merge again.");
  const tree = mergeTree(pull);
  if (!tree) fail(405, "Pull Request is not mergeable");
  const merge = git("commit-tree", tree, "-p", "main", "-p", head(pull), "-m", body.commit_title, "-m", body.commit_message);
  git("update-ref", "refs/heads/main", merge);
  Object.assign(pull, { state: "closed", merged_at: "2026-12-22T13:00:00Z", merge });
  answer = { merged: true, sha: merge };
} else fail(404, "Not Found");

if (found?.after) loseAnswer();
save();
console.log(JSON.stringify(answer));
