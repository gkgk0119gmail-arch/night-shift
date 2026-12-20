import assert from "node:assert/strict";
import { test } from "node:test";
import { IssueQueue } from "../src/issue-queue.ts";
import { issue } from "./helpers.ts";

test("picks issues in the order they were added", () => {
  const queue = new IssueQueue();
  queue.add([issue("A"), issue("B")]);

  assert.equal(queue.pick()?.issue.key, "A");
  queue.pass("A");
  assert.equal(queue.pick()?.issue.key, "B");
  queue.pass("B");
  assert.equal(queue.pick(), undefined);
});

test("ignores issues it already knows, including finished ones", () => {
  const queue = new IssueQueue();
  assert.equal(queue.add([issue("A"), issue("A")]), 1);
  queue.pick();
  queue.pass("A");

  assert.equal(queue.add([issue("A"), issue("B")]), 1);
  assert.equal(queue.pick()?.issue.key, "B");
});

test("retries a rejected issue once, then hands it to a person", () => {
  const queue = new IssueQueue();
  queue.add([issue("A"), issue("B")]);

  queue.pick();
  assert.equal(queue.reject("A", "tests failed").status, "pending");
  assert.equal(queue.pick()?.issue.key, "A");
  const rejected = queue.reject("A", "issue still open");

  assert.equal(rejected.status, "needs_human");
  assert.equal(rejected.rejections, 2);
  assert.equal(rejected.lastRejectionReason, "issue still open");
  assert.equal(queue.pick()?.issue.key, "B");
});

test("returns the interrupted issue first after a restart, without using up its retry", () => {
  const before = new IssueQueue();
  before.add([issue("A"), issue("B")]);
  before.pick();

  const after = new IssueQueue(JSON.parse(JSON.stringify(before.items())));
  const picked = after.pick();

  assert.equal(picked?.issue.key, "A");
  assert.equal(picked?.rejections, 0);
  assert.deepEqual(after.items(), before.items());
});

test("hands an issue to a person at once when asked", () => {
  const queue = new IssueQueue();
  queue.add([issue("A"), issue("B")]);
  queue.pick();

  const item = queue.escalate("A", "needs the simulator");

  assert.deepEqual([item.status, item.rejections, item.lastRejectionReason], ["needs_human", 0, "needs the simulator"]);
  assert.deepEqual(queue.get("A"), item);
  assert.equal(queue.pick()?.issue.key, "B");
});

test("gives a passed fix one rework, after every new issue, and keeps it done whatever happens", () => {
  const queue = new IssueQueue();
  queue.add([issue("A"), issue("B")]);
  assert.throws(() => queue.requestRework("A", "clash"), /cannot get a rework/);
  queue.pick();
  queue.pass("A");
  assert.equal(queue.requestRework("A", "clash").status, "pending");

  assert.equal(queue.pick()?.issue.key, "B");
  queue.reject("B", "x");
  assert.equal(queue.pick()?.issue.key, "B");
  queue.pass("B");

  assert.equal(queue.pick()?.issue.key, "A");
  const { status, rejections, rework } = queue.reject("A", "still clashes");
  assert.deepEqual([status, rejections, rework], ["done", 0, { reason: "still clashes", result: "failed" }]);
  assert.throws(() => queue.requestRework("A", "again"), /cannot get a rework/);
});

test("refuses results for an issue that is not in progress", () => {
  const queue = new IssueQueue();
  queue.add([issue("A")]);

  assert.throws(() => queue.pass("A"), /is pending, not in_progress/);
  assert.throws(() => queue.reject("missing", "x"), /Unknown issue/);
});

test("refuses stored items that break its rules", () => {
  const item = { issue: issue("A"), status: "in_progress", rejections: 0 } as const;

  assert.throws(() => new IssueQueue([item, item]), /Duplicate issue/);
  assert.throws(() => new IssueQueue([item, { ...item, issue: issue("B") }]), /Only one issue/);
});

test("does not expose its internal items", () => {
  const queue = new IssueQueue();
  queue.add([issue("A")]);

  (queue.items()[0] as { status: string }).status = "done";

  assert.equal(queue.items()[0]?.status, "pending");
});
