# Changelog

## v1.5.2

- **Adaptive-thinking compatibility:** closes the escape hatch where a deeply-reasoning model (e.g. with `forceAdaptiveThinking: true`) would conclude it could handle delegatable work inline. The delegation policy now explicitly states that extended reasoning budget is not an exemption from the rules — the triggers apply based on task structure, not capability assessment.
- **Role-based default thinking levels:** sub-agents now receive an explicit `--thinking` flag even when the caller omits it. `scout` defaults to `low`; `worker` and `reviewer` default to `medium`. Prevents scouts from inheriting the parent session's full adaptive effort, keeping sub-agent latency predictable. Callers can still override via the `thinking` parameter.

## v1.5.1

- `renderCall` layout improvements: thinking-first ordering and live staleness timer in the TUI progress card.

## v1.5.0

- Fallback model support: `delegate_task` accepts a `fallback_model` param; on a confirmed 429/capacity error the primary is aborted immediately and the task is retried with the fallback model.
- Auto-retry backoff awareness: the idle watchdog no longer fires during `pi`'s own retry delay window, preventing false stall detection on rate-limited sub-agents.

## v1.4.0

- **Parallel delegation:** the delegation policy and tool description now instruct the model to issue independent `delegate_task` calls in a single message. pi executes same-message tool calls in parallel by default, so batches of up to 3 (policy cap) run concurrently, each with its own live progress card; dependent tasks remain sequential. No execution-path changes — parallelism was always available in the engine, the model just never knew it was allowed to use it.

## v1.3.0

- **Per-delegate model & thinking level:** `delegate_task` now accepts optional `model` (string, `pi --model` pattern/ID) and `thinking` (enum: `low|medium|high`) params. Both optional; when omitted the sub-agent inherits the ambient default, so existing behaviour is unchanged. Flags are injected before `--` only when set.

## v1.2.0

Event-driven reliability rework. Fixes all three known failures: no live updates, unreliable result hand-off, and long tasks being killed at 90s.

- **Live progress:** spawn `pi` with `--mode json` and parse the line-delimited event stream in real time. `onUpdate` now emits a compact `<activity>: <preview>` line (thinking / writing / calling `<tool>` with an argument preview), throttled (~300ms, coalesced) to avoid flooding the TUI.
- **Deterministic hand-off:** the final answer is read from `agent_end.messages[-1].content[]` rather than scraped from free-form stdout — reliable across multi-turn (tool-calling) runs.
- **Idle-based watchdog:** replaces the fixed 90s hard kill. The child is killed only after 120s with no new events (a genuine stall), with an absolute 600s ceiling as a backstop. A long-but-active task is no longer killed while events keep flowing.
- **Correct SIGKILL escalation:** the pending SIGKILL is no longer cancelled by `settle()`; it is cleared only on real process exit, so a wedged child is actually killed.
- **No stdin hang:** child spawned with `stdio: ["ignore", "pipe", "pipe"]` so it never blocks waiting on stdin; `--` ends option parsing so a task brief starting with `-` is not mis-read as a flag.
- **Robust recursion guard:** when `PI_SUBAGENT_ROLE` is set, the extension registers nothing at all (no policy, no `delegate_task` tool) — a delegated child that re-loads the extension literally cannot delegate again.
- **Partial output preserved:** timeout and cancellation both return whatever text was accumulated, never an empty result when partial work exists.
- Artifact spillover threshold documented accurately (5000-char spill, 2000-char inline) and stale artifacts (>7 days) pruned on the next write.

## v1.1.x

- Bounded live-progress updates and assorted spawn-lifecycle fixes leading up to the v1.2.0 rework.

## v1.0.0

- Initial release
- `delegate_task` tool with `scout`, `worker`, and `reviewer` roles
- Always-on `before_agent_start` delegation policy injection
- Artifact spillover: stdout > 1500 chars saved to `~/.pi/delegate-artifacts/`
- AbortSignal cancellation propagated to child process via SIGTERM
