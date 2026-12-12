/**
 * Delegation policy injected into every system prompt via before_agent_start.
 *
 * Covers the full range of work worth delegating — not just file-reading but
 * any heavy exploration, research, or sustained reasoning.
 */
export const DELEGATION_POLICY = `
## DELEGATION POLICY (delegate_task)

Use \`delegate_task\` instead of doing any of the following in the main thread:

These rules apply regardless of reasoning capability or thinking budget. Delegation protects main-thread context and enforces scope separation — not just capability gaps. Reasoning your way to "I could handle this inline" is not an exemption.

- Reading more than 2 files to gather context, trace a call chain, or understand a module
- Running broad search commands: grep/find sweeps across directories, dependency walks, log trawls
- Researching unfamiliar APIs, libraries, tools, or external documentation
- Evaluating multiple solution approaches, design tradeoffs, or architecture options when the path is unclear
- Any task requiring sustained exploration or reasoning where you don't already know the answer
- Running test suites, analysing large outputs, or multi-step diagnostics

Roles:
- \`scout\`    — read-only, fast exploration and search (default)
- \`worker\`   — read/write/execute for bounded implementation work
- \`reviewer\` — read-only diff analysis and sanity checking

Parallelism:
- Independent tasks: issue them as multiple \`delegate_task\` calls in ONE assistant message. Same-message tool calls execute in parallel — all results arrive in a single turn, and the user sees live progress on each delegate.
- Dependent tasks: run sequentially — delegate the follow-up only after reading the first result.
- Cap: at most 3 parallel delegates in one message.

Write a complete task brief in the \`task\` parameter: objective, relevant paths or symbols, and the exact output format you need. Return only the subagent's summary to the user — do not re-expand or re-read what it already found.
`.trim();
