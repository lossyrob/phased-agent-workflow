/**
 * Records SDK session events for post-run assertions on skill loading,
 * subagent delegation, compaction and token usage.
 */
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";

export interface RecordedEvent {
  type: string;
  data: Record<string, unknown>;
  at: number;
}

export interface ToolStart {
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  /** Set when the call was made by a subagent rather than the host. */
  parentToolCallId?: string;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cost: number;
}

/** Event types too chatty to keep. */
const IGNORED = new Set([
  "assistant.message_delta",
  "assistant.reasoning_delta",
  "assistant.streaming_delta",
  "tool.execution_partial_result",
  "tool.execution_progress",
]);

/** What the harness knows about a run that no event reports. */
export interface RunMeta {
  runId?: string;
  /** Model asked for through options or PAW_TEST_MODEL; null when left to the runtime. */
  requestedHostModel?: string | null;
  /** PAW_TEST_CLI_PATH, used to find the installed CLI's version when no event reports it. */
  cliPath?: string | null;
  skillRevision?: SkillRevision;
}

export interface SkillRevision {
  commit: string | null;
  /** True when skills/ or agents/ have uncommitted changes; null when git could not tell. */
  dirty: boolean | null;
}

export interface Provenance {
  runId: string | null;
  requestedHostModel: string | null;
  /** Distinct models the host actually ran on (model_change and host assistant.usage events). */
  actualHostModels: string[];
  /** Reasoning effort reported by any event, else null (the runtime reports null when none was set). */
  reasoningEffort: string[] | null;
  subagents: Array<{
    toolCallId: string;
    name: string | null;
    mode: string | null;
    requestedModel: string | null;
    actualModel: string | null;
    modelSelectionSource: string | null;
  }>;
  runtimeVersion: string | null;
  runtimeVersionSource: "session.start" | "cli package.json" | null;
  skillRevision: SkillRevision | null;
}

/** `git rev-parse HEAD` of `repoRoot` plus whether skills/ or agents/ are dirty. */
export function readSkillRevision(repoRoot: string): SkillRevision {
  const git = (args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  let commit: string | null = null;
  let dirty: boolean | null = null;
  try {
    commit = git(["rev-parse", "HEAD"]).trim();
  } catch {
    // not a git checkout
  }
  try {
    dirty = git(["status", "--porcelain", "--", "skills", "agents"]).trim() !== "";
  } catch {
    // leave unknown
  }
  return { commit, dirty };
}

/** Version of an installed CLI from the package.json next to its index.js, without running it. */
export function readCliVersion(cliPath: string | null | undefined): string | null {
  if (!cliPath) {
    return null;
  }
  for (const dir of [dirname(cliPath), dirname(dirname(cliPath))]) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const v = JSON.parse(readFileSync(pkg, "utf-8")).version;
        if (typeof v === "string") {
          return v;
        }
      } catch {
        // try the next candidate
      }
    }
  }
  return null;
}

function emptyUsage(): UsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: 0 };
}

export class SessionEventLog {
  readonly events: RecordedEvent[] = [];
  readonly startedAt = Date.now();
  /** Run facts the harness supplies (session id, requested model, CLI path, skill revision). */
  meta: RunMeta = {};

  record(event: { type: string; data?: unknown }): void {
    if (IGNORED.has(event.type)) {
      return;
    }
    this.events.push({
      type: event.type,
      data: (event.data as Record<string, unknown>) ?? {},
      at: Date.now(),
    });
  }

  ofType(type: string): RecordedEvent[] {
    return this.events.filter((e) => e.type === type);
  }

  /** Names of skills loaded through the runtime's skill system. */
  skillsInvoked(): string[] {
    return this.ofType("skill.invoked").map((e) => String(e.data.name));
  }

  /** Every tool call, by host and by subagents. */
  toolStarts(): ToolStart[] {
    return this.ofType("tool.execution_start").map((e) => ({
      toolCallId: String(e.data.toolCallId),
      toolName: String(e.data.toolName),
      arguments: (e.data.arguments as Record<string, unknown>) ?? {},
      parentToolCallId: e.data.parentToolCallId ? String(e.data.parentToolCallId) : undefined,
    }));
  }

  /** Tool calls made by the host session itself. */
  hostToolStarts(): ToolStart[] {
    return this.toolStarts().filter((t) => !t.parentToolCallId);
  }

  /** Tool calls made inside subagents. */
  subagentToolStarts(): ToolStart[] {
    return this.toolStarts().filter((t) => !!t.parentToolCallId);
  }

  /** Subagents started, in order. */
  subagentsStarted(): Array<{ toolCallId: string; agentName: string }> {
    return this.ofType("subagent.started").map((e) => ({
      toolCallId: String(e.data.toolCallId),
      agentName: String(e.data.agentName),
    }));
  }

  compactions(): RecordedEvent[] {
    return this.ofType("session.compaction_complete");
  }

  /** Token usage split between the host session and its subagents. */
  usage(): { host: UsageTotals; subagents: UsageTotals } {
    const host = emptyUsage();
    const subagents = emptyUsage();
    for (const e of this.ofType("assistant.usage")) {
      const bucket = e.data.initiator === "sub-agent" ? subagents : host;
      bucket.calls += 1;
      bucket.inputTokens += Number(e.data.inputTokens ?? 0);
      bucket.outputTokens += Number(e.data.outputTokens ?? 0);
      bucket.cacheReadTokens += Number(e.data.cacheReadTokens ?? 0);
      bucket.cost += Number(e.data.cost ?? 0);
    }
    return { host, subagents };
  }

  /** Largest single host prompt, a proxy for peak host context size. */
  peakHostInputTokens(): number {
    let peak = 0;
    for (const e of this.ofType("assistant.usage")) {
      if (e.data.initiator !== "sub-agent") {
        peak = Math.max(peak, Number(e.data.inputTokens ?? 0));
      }
    }
    return peak;
  }

  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  /**
   * Who ran what: requested and actual models, reasoning effort, runtime and skill revision.
   * Actual models come from session.model_change, host assistant.usage and subagent.started events.
   */
  provenance(): Provenance {
    const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
    const hostModels = new Set<string>();
    const efforts = new Set<string>();
    for (const e of this.ofType("session.model_change")) {
      const m = str(e.data.newModel);
      if (m) {
        hostModels.add(m);
      }
      const r = str(e.data.reasoningEffort);
      if (r) {
        efforts.add(r);
      }
    }
    for (const e of [...this.ofType("assistant.usage"), ...this.ofType("session.usage_record")]) {
      const u = (e.data.usage as Record<string, unknown> | undefined) ?? e.data;
      const initiator = u.initiator ?? e.data.initiator;
      const m = str(u.model);
      if (m && initiator !== "sub-agent") {
        hostModels.add(m);
      }
      const r = str(u.reasoningEffort);
      if (r) {
        efforts.add(r);
      }
    }
    const started = new Map<string, Record<string, unknown>>();
    for (const e of this.ofType("subagent.started")) {
      started.set(String(e.data.toolCallId), e.data);
    }
    const subagents = this.hostToolStarts()
      .filter((t) => t.toolName === "task")
      .map((t) => {
        const s = started.get(t.toolCallId);
        return {
          toolCallId: t.toolCallId,
          name: str(t.arguments.name) ?? str(t.arguments.description),
          mode: str(t.arguments.mode) ?? str(s?.executionMode),
          requestedModel: str(t.arguments.model),
          actualModel: str(s?.model),
          modelSelectionSource: str(s?.modelSelectionSource),
        };
      });
    const sessionVersion = str(this.ofType("session.start")[0]?.data.copilotVersion);
    const pkgVersion = sessionVersion ? null : readCliVersion(this.meta.cliPath);
    return {
      runId: this.meta.runId ?? str(this.ofType("session.start")[0]?.data.sessionId),
      requestedHostModel: this.meta.requestedHostModel ?? null,
      actualHostModels: [...hostModels],
      reasoningEffort: efforts.size ? [...efforts] : null,
      subagents,
      runtimeVersion: sessionVersion ?? pkgVersion,
      runtimeVersionSource: sessionVersion ? "session.start" : pkgVersion ? "cli package.json" : null,
      skillRevision: this.meta.skillRevision ?? null,
    };
  }

  /** Compact summary for budget records and debugging. */
  summary(): Record<string, unknown> {
    const counts: Record<string, number> = {};
    for (const e of this.events) {
      counts[e.type] = (counts[e.type] ?? 0) + 1;
    }
    return {
      provenance: this.provenance(),
      elapsedMs: this.elapsedMs(),
      skillsInvoked: this.skillsInvoked(),
      subagentsStarted: this.subagentsStarted().map((s) => s.agentName),
      hostTools: tally(this.hostToolStarts().map((t) => t.toolName)),
      subagentTools: tally(this.subagentToolStarts().map((t) => t.toolName)),
      compactions: this.compactions().length,
      usage: this.usage(),
      peakHostInputTokens: this.peakHostInputTokens(),
      eventCounts: counts,
    };
  }
}

function tally(names: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of names) {
    out[n] = (out[n] ?? 0) + 1;
  }
  return out;
}
