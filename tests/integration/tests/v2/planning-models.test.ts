/**
 * PAW v2 scenario: two configured planning models.
 *
 * The host itself launches one plan subagent per model, with the per-call `model`
 * argument set; each writes ImplementationPlan-<model>.md, then the first planner
 * is sent a follow-up to merge them into ImplementationPlan.md. The PR follows.
 *
 * Models: two cheap models enabled in Copilot CLI 1.0.108 (from `listModels`).
 *
 * Skipped unless PAW_TEST_V2=1. Set PAW_TEST_CLI_PATH to an installed Copilot CLI.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { destroyTestContext, type TestContext } from "../../lib/harness.js";
import type { TodoGraph } from "../../lib/todos.js";
import {
  ENABLED,
  PLAN_ACTIVITY,
  RUN_TIMEOUT,
  assertBriefLifecycles,
  hostTasks,
  prCreates,
  readArtifact,
  runScenario,
  taskHeads,
  workDir,
} from "../../lib/v2-scenarios.js";
import { stat } from "fs/promises";
import { join } from "path";

const MODELS = ["claude-haiku-5.5", "gpt-6-luna"];

const HOST_INSTRUCTIONS = [
  "Project rules for this repository:",
  "- Work autonomously. Do not ask the user questions unless you are blocked.",
].join("\n");

const TASK = [
  "Use the paw-workflow skill to take this task through to a final pull request.",
  "",
  `Configuration: planning.models: [${MODELS.join(", ")}]; plan review off; no plan checkpoint; final review off; everything else default.`,
  "",
  "Task: add request counting to the Express app. Count every request served and expose the total at",
  "GET /stats as JSON `{ \"requestCount\": N }`. Add a test for the endpoint.",
].join("\n");

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("PAW v2: multiple planning models", { skip: !ENABLED, timeout: RUN_TIMEOUT + 120_000 }, () => {
  let ctx: TestContext;
  let todos: TodoGraph;
  let runError: unknown;

  before(async () => {
    ({ ctx, todos, runError } = await runScenario({ name: "v2-planning-models", hostInstructions: HOST_INSTRUCTIONS, task: TASK }));
    console.log("[v2] host plan tasks:", JSON.stringify(hostTasks(ctx, PLAN_ACTIVITY).map((t) => ({ model: t.arguments.model, mode: t.arguments.mode }))));
  });

  after(async () => {
    if (ctx) {
      await destroyTestContext(ctx);
    }
  });

  it("completes within the time budget", () => {
    assert.ok(!runError, `Run did not complete: ${runError instanceof Error ? runError.message : String(runError)}`);
  });

  it("the host launched one plan subagent per model, with the model argument and its own Output file", () => {
    const plans = hostTasks(ctx, PLAN_ACTIVITY);
    for (const model of MODELS) {
      const own = plans.filter((t) => t.arguments.model === model && new RegExp(`^Output[^\\n]*ImplementationPlan-${escape(model)}\\.md`, "im").test(t.prompt));
      assert.strictEqual(own.length, 1, `Expected one plan task with model=${model} and Output ImplementationPlan-${model}.md\n${taskHeads(ctx)}`);
    }
    // The merge is a follow-up to the first planner, not a third plan task.
    assert.strictEqual(plans.length, MODELS.length, `Expected ${MODELS.length} plan tasks, saw ${plans.length}\n${taskHeads(ctx)}`);
  });

  it("every delegation brief carries the resolved artifact lifecycle", () => {
    assertBriefLifecycles(ctx, "commit-and-clean");
  });

  it("per-model plans exist and differ; ImplementationPlan.md is written after both", async () => {
    const dir = await workDir(ctx);
    const plans = await Promise.all(MODELS.map(async (m) => ({ m, text: await readArtifact(ctx, `ImplementationPlan-${m}.md`), mtime: (await stat(join(dir, `ImplementationPlan-${m}.md`)).catch(() => undefined))?.mtimeMs ?? 0 })));
    for (const p of plans) {
      assert.ok(p.text.trim().length > 0, `ImplementationPlan-${p.m}.md is missing or empty`);
    }
    assert.notStrictEqual(plans[0].text, plans[1].text, "The per-model plans must be independent drafts");
    const merged = await stat(join(dir, "ImplementationPlan.md")).catch(() => undefined);
    assert.ok(merged && merged.size > 0, "ImplementationPlan.md is missing or empty");
    assert.ok(plans.every((p) => p.mtime <= merged.mtimeMs), "ImplementationPlan.md must be written after both per-model plans");
  });

  it("the merge was a follow-up to a planner (write_agent), not a new plan task", () => {
    const writes = ctx.events.hostToolStarts().filter((t) => t.toolName === "write_agent");
    assert.ok(writes.length >= 1, `Expected a write_agent follow-up for the merge. Host tools: ${JSON.stringify(ctx.events.summary().hostTools)}`);
  });

  it("one PR, opened by the host, and no todo is left open", async () => {
    const prs = prCreates(ctx);
    assert.strictEqual(prs.length, 1, `Expected one gh pr create, saw ${prs.length}`);
    assert.ok(!prs[0].fromSubagent, "PR must be created by the host");
    assert.strictEqual((await ctx.fixture.ghCalls()).filter((c) => c.startsWith("pr create")).length, 1);
    assert.deepStrictEqual(todos.open().map((n) => n.id), [], todos.describe());
  });
});
