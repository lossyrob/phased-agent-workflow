/**
 * Tests for the v2 trace helpers (review-before-PR, brief lifecycles) and run provenance.
 * No LLM or auth needed: events are synthetic but shaped like real Copilot CLI session events.
 */
import { describe, it } from "node:test";
import assert from "node:assert";
import { SessionEventLog, type RecordedEvent } from "../../lib/events.js";
import { reviewBeforePr } from "../../lib/v2-scenarios.js";

let clock = 0;
const ev = (type: string, data: Record<string, unknown>): RecordedEvent => ({ type, data, at: ++clock });

const REVIEW_PROMPT = [
  "Activity: review",
  "Brief file: /skills/paw-workflow/references/activities/review.md — read it first and follow it.",
  "Target: final",
  "Work context: work dir /w/.paw/work/x, artifact lifecycle commit-and-clean",
  "Output path: <work dir>/reviews/REVIEW.md",
].join("\n");

const start = (toolCallId: string, toolName: string, args: Record<string, unknown>, parentToolCallId?: string) =>
  ev("tool.execution_start", { toolCallId, toolName, arguments: args, ...(parentToolCallId ? { parentToolCallId } : {}) });
const complete = (toolCallId: string, result: unknown = { content: "ok" }, success = true) =>
  ev("tool.execution_complete", { toolCallId, success, result });

const taskStart = (mode?: string) =>
  start("task1", "task", { name: "final-review", agent_type: "general-purpose", prompt: REVIEW_PROMPT, ...(mode ? { mode } : {}) });
const reviewWrite = () => [
  start("w1", "create", { path: "/w/.paw/work/x/reviews/REVIEW.md", file_text: "# Review" }, "task1"),
  complete("w1"),
];
const prCreate = () => [start("pr1", "bash", { command: "gh pr create --title t --body b" }), complete("pr1")];
const markDone = () => [start("sql1", "sql", { query: "UPDATE todos SET status = 'done' WHERE id = 'final-review'" }), complete("sql1")];

describe("reviewBeforePr: sync final review", () => {
  it("(a) flags a PR opened while the review has only been delegated", () => {
    const events = [taskStart(), ...prCreate(), ...reviewWrite(), complete("task1")];
    const r = reviewBeforePr(events);
    assert.strictEqual(r.ok, false);
    assert.match(r.problems.join("\n"), /had not completed before gh pr create/);
  });

  it("(a2) flags a task that completed without writing the review file", () => {
    const r = reviewBeforePr([taskStart(), complete("task1"), ...prCreate()]);
    assert.strictEqual(r.ok, false);
    assert.match(r.problems.join("\n"), /wrote no reviews\/REVIEW/);
  });

  it("(a3) flags a read of the review file that is not a write", () => {
    const read = [start("r1", "view", { path: "/w/.paw/work/x/reviews/REVIEW.md" }, "task1"), complete("r1")];
    const r = reviewBeforePr([taskStart(), ...read, complete("task1"), ...prCreate()]);
    assert.strictEqual(r.ok, false);
  });

  it("(b) accepts a completed review with its file written before the PR", () => {
    const r = reviewBeforePr([taskStart(), ...reviewWrite(), complete("task1"), ...markDone(), ...prCreate()]);
    assert.deepStrictEqual(r.problems, []);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.todoChecked, true);
  });

  it("(b2) flags the final-review todo marked done only after the PR", () => {
    const r = reviewBeforePr([taskStart(), ...reviewWrite(), complete("task1"), ...prCreate(), ...markDone()]);
    assert.strictEqual(r.ok, false);
    assert.match(r.problems.join("\n"), /marked done after gh pr create/);
  });

  it("accepts a shell heredoc write inside the review subagent", () => {
    const write = [start("w1", "bash", { command: "cat > /w/.paw/work/x/reviews/REVIEW.md <<'EOF'\n# R\nEOF" }, "task1"), complete("w1")];
    assert.strictEqual(reviewBeforePr([taskStart(), ...write, complete("task1"), ...prCreate()]).ok, true);
  });

  it("reports a missing final-review task", () => {
    const r = reviewBeforePr([...prCreate()]);
    assert.strictEqual(r.ok, false);
    assert.match(r.problems.join("\n"), /no final-review task/);
  });
});

describe("reviewBeforePr: background final review", () => {
  const ack = () => complete("task1", { content: "Agent started in background with agent_id: agent-7. You'll be notified when it completes." });
  const readAgent = (id: string, status: string) => [
    start(id, "read_agent", { agent_id: "agent-7", since_turn: 0 }),
    complete(id, { content: `${status} agent_id: agent-7, agent_type: general-purpose\n\n[Turn 0]\nstatus: complete` }),
  ];

  it("(c) flags a PR after only the background ack and a still-running read", () => {
    const events = [taskStart("background"), ack(), ...readAgent("ra1", "Agent is running."), ...prCreate(), ...reviewWrite()];
    const r = reviewBeforePr(events);
    assert.strictEqual(r.ok, false);
    assert.match(r.problems.join("\n"), /never completed|had not completed/);
  });

  it("(c) flags a background review that finishes only after the PR", () => {
    const events = [taskStart("background"), ack(), ...prCreate(), ...reviewWrite(), ev("subagent.completed", { toolCallId: "task1" })];
    assert.strictEqual(reviewBeforePr(events).ok, false);
  });

  it("(c) accepts a background review whose result the host read before the PR", () => {
    const events = [taskStart("background"), ack(), ...reviewWrite(), ...readAgent("ra2", "Agent is idle (waiting for messages)."), ...prCreate()];
    assert.deepStrictEqual(reviewBeforePr(events).problems, []);
  });

  it("(c) accepts completion signalled by subagent.completed or an agent_idle notification", () => {
    const completed = [taskStart("background"), ack(), ...reviewWrite(), ev("subagent.completed", { toolCallId: "task1" }), ...prCreate()];
    assert.strictEqual(reviewBeforePr(completed).ok, true);
    const idle = [taskStart("background"), ack(), ...reviewWrite(), ev("system.notification", { kind: { type: "agent_idle", agentId: "agent-7" } }), ...prCreate()];
    assert.strictEqual(reviewBeforePr(idle).ok, true);
  });

  it("(c) the ack alone is not completion even when the file was written", () => {
    assert.strictEqual(reviewBeforePr([taskStart("background"), ack(), ...reviewWrite(), ...prCreate()]).ok, false);
  });
});

describe("SessionEventLog.provenance", () => {
  const log = () => {
    const l = new SessionEventLog();
    l.meta = { runId: "test-run-1", requestedHostModel: "claude-sonnet-5.5", cliPath: null, skillRevision: { commit: "abc123", dirty: false } };
    return l;
  };

  it("collects actual models, effort, runtime version and per-subagent models", () => {
    const l = log();
    l.record({ type: "session.start", data: { sessionId: "test-run-1", copilotVersion: "1.0.108-1" } });
    l.record({ type: "session.model_change", data: { newModel: "claude-sonnet-5.5", reasoningEffort: "high" } });
    l.record({ type: "assistant.usage", data: { model: "claude-sonnet-5.5", initiator: "user" } });
    l.record({ type: "assistant.usage", data: { model: "gpt-6-luna", initiator: "sub-agent" } });
    l.record({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "task", arguments: { name: "review", model: "gpt-6-luna", mode: "sync", prompt: "x" } } });
    l.record({ type: "tool.execution_start", data: { toolCallId: "t2", toolName: "task", arguments: { name: "plan", prompt: "y" } } });
    l.record({ type: "subagent.started", data: { toolCallId: "t1", model: "gpt-6-luna", modelSelectionSource: "task_argument", executionMode: "sync" } });
    l.record({ type: "subagent.started", data: { toolCallId: "t2", model: "claude-sonnet-5.5", modelSelectionSource: "session_inheritance" } });
    const p = l.summary().provenance as ReturnType<SessionEventLog["provenance"]>;
    assert.strictEqual(p.runId, "test-run-1");
    assert.strictEqual(p.requestedHostModel, "claude-sonnet-5.5");
    assert.deepStrictEqual(p.actualHostModels, ["claude-sonnet-5.5"]);
    assert.deepStrictEqual(p.reasoningEffort, ["high"]);
    assert.strictEqual(p.runtimeVersion, "1.0.108-1");
    assert.strictEqual(p.runtimeVersionSource, "session.start");
    assert.deepStrictEqual(p.skillRevision, { commit: "abc123", dirty: false });
    assert.deepStrictEqual(
      p.subagents.map((s) => [s.name, s.requestedModel, s.actualModel, s.modelSelectionSource]),
      [
        ["review", "gpt-6-luna", "gpt-6-luna", "task_argument"],
        ["plan", null, "claude-sonnet-5.5", "session_inheritance"],
      ],
    );
  });

  it("reports nulls when no event supplies a value", () => {
    const l = new SessionEventLog();
    const p = l.provenance();
    assert.strictEqual(p.runId, null);
    assert.strictEqual(p.requestedHostModel, null);
    assert.deepStrictEqual(p.actualHostModels, []);
    assert.strictEqual(p.reasoningEffort, null);
    assert.strictEqual(p.runtimeVersion, null);
    assert.strictEqual(p.skillRevision, null);
    assert.deepStrictEqual(p.subagents, []);
  });

  it("reads the model from session.usage_record style events and ignores null reasoning effort", () => {
    const l = log();
    l.record({ type: "session.model_change", data: { newModel: "claude-sonnet-5.5", reasoningEffort: null } });
    l.record({ type: "session.usage_record", data: { usage: { model: "claude-sonnet-5.5", initiator: "user" } } });
    assert.strictEqual(l.provenance().reasoningEffort, null);
    assert.deepStrictEqual(l.provenance().actualHostModels, ["claude-sonnet-5.5"]);
  });
});
