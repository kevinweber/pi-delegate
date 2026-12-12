import { spawn } from "node:child_process";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

export type DelegateRole = "scout" | "worker" | "reviewer";

export type ThinkingLevel = "low" | "medium" | "high";

export interface DelegateOptions {
  model?: string;
  thinking?: ThinkingLevel;
  fallbackModel?: string;
}

const IDLE_LIMIT_MS = 120_000; // kill only after 120s with NO new events
const ABSOLUTE_CEILING_MS = 600_000; // backstop against a truly wedged child (10 min)
const SIGKILL_GRACE_MS = 3_000; // wait after SIGTERM before SIGKILL
const UPDATE_THROTTLE_MS = 300; // coalesce live updates to avoid a TUI storm
const PREVIEW_MAX = 100; // max chars of preview shown per activity line

const ROLE_INSTRUCTIONS: Record<DelegateRole, string> = {
  scout: `You are an isolated SCOUT sub-agent.
RULES:
- Read-only. Do not write, edit, or execute state-changing commands.
- Move fast. Use targeted search and selective reads — no full-file dumps.
- Synthesise what you find; do not paste raw file contents.`,

  worker: `You are an isolated WORKER sub-agent.
RULES:
- You may read, write, edit files, and execute commands as needed.
- Make only the changes required by the task. Do not expand scope.
- Report what you changed and why.`,

  reviewer: `You are an isolated REVIEWER sub-agent.
RULES:
- Read-only. Analyse diffs, outputs, or files and return a verdict.
- Be concrete: cite exact file paths and line numbers for every finding.
- Format: VERDICT (PASS / FAIL / WARN), then bullet-point findings.`,
};

const OUTPUT_FORMAT = `
CRITICAL OUTPUT RULES:
1. Do not dump raw file contents, large logs, or hundreds of lines.
2. If you have extensive technical details, summarise them — do not paste them.
3. Your entire response MUST follow this format:

### SUMMARY
[2–4 sentences: what you found or did]

### KEY FINDINGS
- [Exact file paths, line numbers, symbols, or action taken]

### NOTES
[Anything the caller must know; "None" if nothing]
`.trim();

export interface SpawnResult {
  /** Final assistant text (authoritative, from agent_end) or best-effort accumulated text. */
  output: string;
  /** Present when the run failed, timed out, was cancelled, or exited non-zero. */
  error?: string;
  /** True when output is incomplete (timeout/cancel/non-zero) but we salvaged what we had. */
  partial?: boolean;
  /** True when the run was terminated due to a capacity/rate-limit error. */
  capacityFailure?: boolean;
}

/** A single line-delimited JSON event from `pi --mode json`. Fields are best-effort. */
interface PiEvent {
  type: string;
  // message_update:
  assistantMessageEvent?: {
    type: string;
    delta?: string;
    content?: string;
    toolName?: string;
  };
  // tool_execution_*:
  toolName?: string;
  args?: Record<string, unknown>;
  // agent_end:
  messages?: Array<{
    role: string;
    content?: Array<{ type: string; text?: string }>;
  }>;
  // auto_retry_*:
  errorMessage?: string;
  finalError?: string;
  attempt?: number;
  delayMs?: number;
  success?: boolean;
}

const DEFAULT_THINKING: Record<DelegateRole, ThinkingLevel> = {
  scout: "low",
  worker: "medium",
  reviewer: "medium",
};

export function spawnDelegate(
  task: string,
  role: DelegateRole,
  cwd: string,
  signal: AbortSignal | undefined,
  onUpdate: ((update: AgentToolResult) => void) | undefined,
  options: DelegateOptions = {},
  onCapacityFailure?: () => void   // called on first confirmed capacity event, if fallbackModel set
): Promise<SpawnResult> {
  const instructions = [
    ROLE_INSTRUCTIONS[role],
    "",
    OUTPUT_FORMAT,
    "",
    "TASK:",
    task,
  ].join("\n");

  return new Promise((resolve) => {
    // `--mode json` → line-delimited JSON events. `--` ends option parsing so a
    // prompt starting with `-` cannot be mis-parsed. stdin is IGNORED so the
    // child never blocks waiting on stdin (the prior open-pipe hang).
    const child = spawn(
      "pi",
      (() => {
        const args = ["--print", "--no-session", "--mode", "json"];
        if (options.model) args.push("--model", options.model);
        args.push("--thinking", options.thinking ?? DEFAULT_THINKING[role]);
        args.push("--", instructions);
        return args;
      })(),
      {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PI_SUBAGENT_ROLE: role },
      }
    );

    let settled = false;
    let stderr = "";
    let stdoutBuffer = ""; // trailing incomplete JSON line

    // Accumulated state derived from the event stream.
    let finalText = ""; // authoritative, set from agent_end
    let streamedText = ""; // best-effort, accumulated from text_delta
    let activity = "starting"; // human label of current stage
    let preview = ""; // short preview of what's happening now

    // Watchdog state.
    let lastEventAt = Date.now();
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

    // Throttled update state.
    let lastUpdateAt = 0;
    let pendingUpdate = false;

    let capacityFailureDetected = false;
    let backoffUntil = 0; // epoch ms; watchdog skips firing while Date.now() < backoffUntil

    function emitUpdate(stage: string): void {
      if (!onUpdate) return;
      const text = preview ? `${activity}: ${preview}` : activity;
      onUpdate({
        content: [{ type: "text", text }],
        details: {
          stage,
          activity,
          lastEventAt,
          model: options.model,
          thinking: options.thinking,
        } as any,
      });
    }

    function maybeThrottledUpdate(): void {
      if (!onUpdate) return;
      const now = Date.now();
      if (now - lastUpdateAt >= UPDATE_THROTTLE_MS) {
        lastUpdateAt = now;
        pendingUpdate = false;
        emitUpdate("running");
      } else if (!pendingUpdate) {
        pendingUpdate = true;
        setTimeout(() => {
          if (pendingUpdate && !settled) {
            lastUpdateAt = Date.now();
            pendingUpdate = false;
            emitUpdate("running");
          }
        }, UPDATE_THROTTLE_MS - (now - lastUpdateAt));
      }
    }

    function setPreview(s: string): void {
      preview = s.replace(/\s+/g, " ").trim().slice(0, PREVIEW_MAX);
    }

    function settle(result: SpawnResult): void {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      clearTimeout(ceiling);
      // NOTE: do NOT clear sigkillTimer here — if we SIGTERM'd a stuck child,
      // the SIGKILL escalation must still fire. It is cleared only on real exit.
      resolve(result);
    }

    function escalateKill(reason: string): void {
      child.kill("SIGTERM");
      sigkillTimer = setTimeout(() => child.kill("SIGKILL"), SIGKILL_GRACE_MS);
      const salvaged = finalText || streamedText;
      settle({ output: salvaged.trim(), error: reason, partial: true, capacityFailure: capacityFailureDetected });
    }

    // ── Watchdogs ─────────────────────────────────────────────────────────────
    const watchdog = setInterval(() => {
      if (Date.now() < backoffUntil) return; // pi is mid-backoff delay — not a real stall
      if (Date.now() - lastEventAt > IDLE_LIMIT_MS) {
        escalateKill(
          `Delegate stalled — no activity for ${IDLE_LIMIT_MS / 1000}s. Returning partial output.`
        );
      }
    }, 5_000);

    const ceiling = setTimeout(() => {
      escalateKill(
        `Delegate exceeded absolute limit of ${ABSOLUTE_CEILING_MS / 1000}s. Returning partial output.`
      );
    }, ABSOLUTE_CEILING_MS);

    // ── Event parsing ───────────────────────────────────────────────────────────
    function handleEvent(ev: PiEvent): void {
      lastEventAt = Date.now();

      switch (ev.type) {
        case "agent_start":
          activity = "thinking";
          break;

        case "message_update": {
          const ame = ev.assistantMessageEvent;
          if (!ame) break;
          switch (ame.type) {
            case "thinking_start":
            case "thinking_delta":
              activity = "thinking";
              if (ame.delta) setPreview(preview + ame.delta);
              else if (ame.content) setPreview(ame.content);
              break;
            case "text_start":
              activity = "writing";
              preview = "";
              break;
            case "text_delta":
              activity = "writing";
              if (ame.delta) {
                streamedText += ame.delta;
                setPreview(streamedText.slice(-PREVIEW_MAX));
              }
              break;
            case "toolcall_start":
              activity = ame.toolName ? `calling ${ame.toolName}` : "calling tool";
              preview = "";
              break;
          }
          maybeThrottledUpdate();
          break;
        }

        case "tool_execution_start": {
          const argHint =
            ev.args && typeof ev.args.command === "string"
              ? String(ev.args.command)
              : ev.args
                ? Object.values(ev.args).find((v) => typeof v === "string") ?? ""
                : "";
          activity = ev.toolName ? `calling ${ev.toolName}` : "calling tool";
          setPreview(String(argHint));
          emitUpdate("tool"); // tool calls are salient — emit immediately
          lastUpdateAt = Date.now();
          break;
        }

        case "tool_execution_end":
          // Reset preview; next thinking/text will repopulate it.
          preview = "";
          break;

        case "agent_end": {
          // Authoritative final answer: text parts of the last message.
          const last = ev.messages?.[ev.messages.length - 1];
          const parts = last?.content
            ?.filter((c) => c.type === "text" && typeof c.text === "string")
            .map((c) => c.text as string);
          if (parts && parts.length) finalText = parts.join("\n").trim();
          break;
        }

        case "auto_retry_start": {
          const isCapacity = /429|rate.limit|overloaded|too many requests|high demand|model.*capacity/i.test(
            ev.errorMessage ?? ""
          );
          if (isCapacity) {
            capacityFailureDetected = true;
            if (options.fallbackModel) {
              // Signal the caller immediately — don't wait for all retries to exhaust.
              onCapacityFailure?.();
              escalateKill("Capacity error detected — aborting primary to switch to fallback model.");
              return; // escalateKill already resolves the promise
            }
          }
          // Extend backoff window so the watchdog doesn't fire during the delay.
          // Add a 5 s grace on top of the declared delay.
          backoffUntil = Date.now() + (ev.delayMs ?? 60_000) + 5_000;
          lastEventAt = Date.now();
          activity = isCapacity
            ? `rate-limited — retry ${ev.attempt ?? "?"} (${Math.round((ev.delayMs ?? 0) / 1000)}s delay)`
            : `retrying (attempt ${ev.attempt ?? "?"})`;
          preview = "";
          emitUpdate("retrying");
          lastUpdateAt = Date.now();
          break;
        }

        case "auto_retry_end": {
          backoffUntil = 0;
          lastEventAt = Date.now();
          // Check finalError for capacity signals (pi surfaces this on exhausted retries).
          if (!ev.success && /429|rate.limit|overloaded|too many requests|high demand|model.*capacity/i.test(
            ev.finalError ?? ""
          )) {
            capacityFailureDetected = true;
          }
          break;
        }
      }
    }

    // ── Stdout: parse line-delimited JSON ─────────────────────────────────────
    child.stdout.on("data", (chunk: Buffer) => {
      lastEventAt = Date.now();
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? ""; // keep incomplete trailing line
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          handleEvent(JSON.parse(trimmed) as PiEvent);
        } catch {
          // Non-JSON line (banner/warning) — ignore, but it still counts as activity.
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      lastEventAt = Date.now();
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      settle({
        output: "",
        error: `Failed to spawn pi: ${err.message}`,
      });
    });

    // ── Abort signal ────────────────────────────────────────────────────────
    signal?.addEventListener("abort", () => {
      escalateKill("Delegated task was cancelled.");
    });

    // ── Process exit ──────────────────────────────────────────────────────────
    child.on("close", (code) => {
      clearTimeout(sigkillTimer); // real exit — cancel any pending SIGKILL
      if (settled) return; // watchdog/abort already resolved with partial output

      const output = finalText || streamedText.trim();
      if (!output) {
        settle({
          output: "",
          error: buildError(
            `Subprocess exited ${code ?? "unknown"} with no usable output`,
            stderr
          ),
          capacityFailure: capacityFailureDetected,
        });
      } else if (code !== 0) {
        settle({
          output,
          error: buildError(`Subprocess exited ${code} (non-zero)`, stderr),
          partial: true,
          capacityFailure: capacityFailureDetected,
        });
      } else {
        settle({ output, capacityFailure: capacityFailureDetected });
      }
    });
  });
}

/** Format a human-readable error including captured stderr. */
function buildError(reason: string, stderr: string): string {
  const parts: string[] = [reason];
  if (stderr.trim()) {
    parts.push(`\n--- stderr ---\n${stderr.trim().slice(0, 2000)}`);
  }
  return parts.join("\n");
}
