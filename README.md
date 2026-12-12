# pi-delegate

Lightweight pi extension for seamless task delegation with automatic context isolation.

Registers a `delegate_task` tool and injects a delegation policy into every system prompt so the main agent offloads heavy work automatically — without you asking.

---

## Why

Every file read, search sweep, or reasoning chain the main agent does in-thread costs context tokens that never come back. A 15-file codebase exploration, a 30-page doc lookup, or a sustained "evaluate three approaches" chain can silently push you toward compaction or force a degraded response. `pi-delegate` solves this by giving the agent a clean primitive to hand that work to an ephemeral subprocess that discards its context on exit.

---

## What gets delegated

The always-on policy injection tells the main agent to call `delegate_task` before:

| Category | Examples |
|---|---|
| File exploration | Reading 3+ files, tracing call chains, locating entry points |
| Broad search | `grep`/`find` sweeps across directories, dependency walks |
| External research | API docs, library behaviour, changelog diffs, web lookups |
| Reasoning-heavy analysis | Tradeoff evaluation, design option generation, architecture decisions with unclear paths |
| Uncertainty resolution | "I don't know how X works" — scout before committing in main thread |
| Validation | Test suite runs, large log analysis, diff review |

---

## Tool: `delegate_task`

Spawns an isolated ephemeral subprocess (`pi --print --no-session`) and returns a structured summary. The subprocess discards all its context on exit.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `task` | string | ✓ | — | Complete task brief: objective, relevant paths/symbols, expected output format. The sub-agent has no prior context — be specific. |
| `role` | enum | — | `scout` | See roles below. |
| `model` | string | — | inherit | Model pattern/ID for the sub-agent (`pi --model`). Examples: `sonnet`, `anthropic--claude-sonnet-latest`, `gpt-5.6-luna`. Omit to use the ambient default model. |
| `thinking` | enum | — | inherit | Thinking/reasoning level (`pi --thinking`). One of: `low`, `medium`, `high`. Omit to use the ambient default (typically `medium`). |

### Roles

| Role | Permissions | Use for |
|---|---|---|
| `scout` | Read-only | Codebase exploration, search, research, architecture mapping |
| `worker` | Read + write + execute | Bounded implementation work, file mutations, running commands |
| `reviewer` | Read-only | Diff analysis, sanity checks, structured pass/fail verdict |

### Parallel delegation

Independent tasks run in parallel. Issue multiple `delegate_task` calls in a single assistant message and they execute concurrently — the user sees a live progress card for each delegate, and all results arrive in one turn so the main agent can synthesize across them. Dependent tasks stay sequential: delegate the follow-up only after reading the first result. The policy caps parallelism at 3 delegates per message (protects against provider rate limits).

No code is involved — pi's agent loop runs same-message tool calls concurrently by default; the policy and tool description simply tell the model to use that.

### Return shape

Every result is an `AgentToolResult` leading with a `content` array (pi requires this — it calls `result.content.filter()`):

```ts
// Success
{ content: [{ type: "text", text }], details: { role, artifactFile? } }

// Failure / timeout / cancellation (partial output still included when available)
{ content: [{ type: "text", text }], details: { role, error, partialOutput?, artifactFile? }, isError: true }
```

### Artifact spillover

If the subprocess outputs more than 5000 characters, the full output is saved to `~/.pi/delegate-artifacts/artifact-<timestamp>-<id>.md` and the first 2000 characters plus the file path are returned to the main thread. This keeps context clean even when the sub-agent is chatty. Artifacts older than 7 days are pruned automatically on the next write.

### Live progress

While the sub-agent runs, the extension parses pi's `--mode json` event stream and emits a compact single-line progress update (`<activity>: <preview>`) through `onUpdate` — showing whether it is thinking, writing, or calling a tool (with a short preview of the tool arguments). Updates are throttled (~300ms, coalesced) to avoid flooding the TUI.

### Cancellation

If you cancel the current turn (Esc / Ctrl+C), the child is sent `SIGTERM`, escalated to `SIGKILL` after a 3s grace period. Any output accumulated so far is still returned.

---

## Policy injection

On every `before_agent_start` event, the extension appends a delegation policy block to the system prompt. It is always on — no flag or env var required.

The policy text is in [`src/policy.ts`](src/policy.ts). Edit it there if you need to tune the trigger conditions.

---

## Architecture

```
main agent turn
  └─► before_agent_start → policy appended to system prompt (skipped in sub-agents)
  └─► LLM decides to call delegate_task
        └─► src/spawn.ts: pi --print --no-session --mode json -- "<role instructions + task>"
              ├─ stdio: ["ignore","pipe","pipe"] — stdin ignored so the child never blocks
              ├─ parses the line-delimited JSON event stream in real time
              ├─ emits throttled onUpdate progress (activity + preview)
              ├─ idle watchdog: SIGTERM→SIGKILL if no events for 120s (absolute ceiling 600s)
              ├─ final answer read from agent_end.messages[-1].content[] (deterministic)
              ├─ maybeSpillToArtifact (> 5000 chars → artifact file, 2000 inline)
              └─ returns { role, output, artifactFile? }
```

**Why `--print --no-session --mode json`?**
- `--print` runs non-interactively and exits when done
- `--no-session` prevents the subprocess from loading or writing session files
- `--mode json` emits one structured event per line as work happens, enabling real-time progress and a deterministic final-answer extraction (instead of scraping free-form text)
- `--` ends option parsing so a task brief beginning with `-` is never mis-read as a flag
- Together they guarantee complete context isolation: the subprocess's token consumption is never charged to the main context

**Recursion guard:** the sub-agent runs with `PI_SUBAGENT_ROLE` set, which suppresses the delegation-policy injection in the child — so sub-agents cannot recursively delegate.

**Idle-based watchdog:** rather than a fixed hard timeout, the run is killed only after 120s with *no* new events (a genuine stall). A long-but-active task keeps running as long as events flow, up to an absolute 600s ceiling. Either way, output accumulated so far is returned as a partial result.

---

## Installation

```bash
pi install git:git@github.com:kevinweber/pi-delegate
```

Or add to your project's `.pi/settings.json`:

```json
{
  "packages": [
    "git:git@github.com:kevinweber/pi-delegate"
  ]
}
```

---

## Intentional constraints

This extension does one thing. It does **not** provide:

- Async / background execution modes
- Orchestration harness (`runs.run`, `runs.all`, lanes)
- Agent registry or agent definition files
- Council mode, inspector, intercom bridge
- Worktree management

For full orchestration, use `pi-subagents`. `pi-delegate` is the lightweight alternative when you want context isolation without the harness overhead.

---

## Development

```bash
git clone https://github.com/kevinweber/pi-delegate.git
# edit src/*.ts — pi loads TypeScript via jiti, no build step needed
npm run publish   # bump patch, push commits + tags
```
