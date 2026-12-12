import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { maybeSpillToArtifact } from "./artifacts.ts";
import { DELEGATION_POLICY } from "./policy.ts";
import { spawnDelegate, type DelegateRole, type ThinkingLevel } from "./spawn.ts";

export default function registerDelegateExtension(pi: ExtensionAPI): void {
  // ── Recursion guard ─────────────────────────────────────────────────────────
  // A delegated sub-agent runs `pi --print` in the SAME cwd, so it re-loads this
  // very extension from the workspace `packages` list. If we registered the tool
  // and policy in the child too, the sub-agent could delegate again — unbounded
  // recursion. `spawnDelegate` sets PI_SUBAGENT_ROLE in the child's env; when it
  // is present we register NOTHING (no policy, no tool). This is the robust guard
  // (the child literally cannot call `delegate_task`), not just policy omission.
  if (process.env.PI_SUBAGENT_ROLE) {
    return;
  }

  // ── 1. Always-on delegation policy ─────────────────────────────────────────
  pi.on("before_agent_start", async (event) => {
    return {
      systemPrompt: (event.systemPrompt ?? "") + "\n\n" + DELEGATION_POLICY,
    };
  });

  // ── 2. delegate_task tool ───────────────────────────────────────────────────
  pi.registerTool({
    name: "delegate_task",
    label: "Delegate Task",
    description:
      "Spawns an isolated ephemeral sub-agent to do any heavy work: file exploration, " +
      "broad search, external research, design tradeoff analysis, test runs, log analysis, " +
      "or sustained reasoning on an unclear path. Keeps main-thread context clean. " +
      "Returns a structured summary; large details are saved to a local artifact file. " +
      "Multiple calls in a single message run in parallel — batch independent tasks " +
      "together (cap at 3); run dependent tasks sequentially. " +
      "Pass fallback_model (e.g. 'sol') to automatically retry with a different model on rate-limit errors.",

    parameters: Type.Object({
      thinking: Type.Optional(
        Type.Union(
          [
            Type.Literal("low"),
            Type.Literal("medium"),
            Type.Literal("high"),
          ],
          {
            description:
              "Optional thinking/reasoning level for the sub-agent (pi --thinking). " +
              "Omit to inherit the ambient default (typically medium).",
          }
        )
      ),
      role: Type.Optional(
        Type.Union(
          [
            Type.Literal("scout"),
            Type.Literal("worker"),
            Type.Literal("reviewer"),
          ],
          {
            description:
              "scout (default): read-only exploration. " +
              "worker: read/write/execute for implementation. " +
              "reviewer: read-only diff and sanity check.",
          }
        )
      ),
      model: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional model pattern/ID for the sub-agent (pi --model). " +
            "Examples: 'sonnet', 'anthropic--claude-sonnet-latest', 'gpt-5.6-luna'. " +
            "Omit to inherit the ambient default model.",
        })
      ),
      task: Type.String({
        description:
          "Complete task brief: objective, relevant file paths or symbols, and the exact " +
          "output format required. Be specific — the sub-agent has no prior context.",
      }),
      fallback_model: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Model to retry with if the primary model hits a capacity error (429 / overloaded). " +
            "Triggered on the first confirmed rate-limit event — does not wait for all retries to exhaust. " +
            "Tried once; omit to disable fallback.",
        })
      ),
    }),

    renderCall(args, theme) {
      const thinking = typeof args.thinking === "string" ? args.thinking : undefined;
      const role     = typeof args.role     === "string" ? args.role     : undefined;
      const model    = typeof args.model    === "string" ? args.model    : undefined;
      const task     = typeof args.task     === "string"
        ? args.task.replace(/\s+/g, " ").trim()
        : "";

      const modelPart = [model, thinking ? `(thinking: ${thinking})` : null]
        .filter(Boolean).join(" ");
      const tokens = [role ?? null, modelPart || null, task ? `task: ${task}` : null]
        .filter(Boolean) as string[];
      const meta = tokens.length ? `  ${tokens.join(" · ")}` : "";
      const line = theme.fg("toolTitle", theme.bold("delegate_task")) + theme.fg("dim", meta);

      return new TruncatedText(line, 0, 0);
    },

    renderResult(result, { isPartial }, theme) {
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      if (isPartial) {
        const details = result.details as Record<string, unknown> | undefined;
        const activity = (details?.activity as string | undefined) ?? text.split("\n").find(Boolean) ?? "running…";
        const lastEventAt = details?.lastEventAt as number | undefined;

        // ── activity + live staleness timer ─────────────────────────────────────────
        const staleMs = lastEventAt ? Date.now() - lastEventAt : 0;
        let staleStr = "";
        if (staleMs >= 30_000) {
          staleStr = theme.fg("error", `✗ ${Math.floor(staleMs / 1000)}s ago — possible stall`);
        } else if (staleMs >= 10_000) {
          staleStr = theme.fg("warning", `⚠ ${Math.floor(staleMs / 1000)}s ago`);
        }
        const line = theme.fg("dim", `⎿  ${activity}`) + (staleStr ? `  ·  ${staleStr}` : "");

        return new Text(line, 0, 0);
      }
      if (result.isError) {
        return new Text(theme.fg("error", text), 0, 0);
      }
      // Final result: show first 10 lines collapsed
      const lines = text.split("\n");
      const preview = lines.slice(0, 10).join("\n");
      const suffix = lines.length > 10
        ? theme.fg("dim", `\n… ${lines.length - 10} more lines`)
        : "";
      return new Text(theme.fg("toolOutput", preview) + suffix, 0, 0);
    },

    async execute(toolCallId, params, signal, onUpdate) {
      const role: DelegateRole = (params.role as DelegateRole) ?? "scout";
      const cwd = process.cwd();
      const fallbackModel = params.fallback_model as string | undefined;

      let result = await spawnDelegate(params.task, role, cwd, signal, onUpdate, {
        model: params.model as string | undefined,
        thinking: params.thinking as ThinkingLevel | undefined,
        fallbackModel,
      });

      // If the primary hit a capacity error and a fallback model was provided, retry once.
      if (result.capacityFailure && fallbackModel && !signal?.aborted) {
        onUpdate?.({
          content: [{ type: "text", text: `primary model hit capacity limit — retrying with ${fallbackModel}` }],
          details: { stage: "fallback" },
        });
        const fallbackResult = await spawnDelegate(params.task, role, cwd, signal, onUpdate, {
          model: fallbackModel,
          thinking: params.thinking as ThinkingLevel | undefined,
        });
        // Preserve primary diagnostics if fallback also fails.
        if (fallbackResult.error && result.error) {
          fallbackResult.error = `Fallback also failed.\n\nPrimary error: ${result.error}\n\nFallback error: ${fallbackResult.error}`;
        }
        result = fallbackResult;
      }

      // Always return AgentToolResult with content: [...] array.
      // pi's getTextOutput calls result.content.filter() — plain objects without
      // a content array cause "Cannot read properties of undefined (reading 'filter')".
      if (result.error) {
        const { output: partialOutput, artifactFile } = result.output
          ? maybeSpillToArtifact(result.output, toolCallId)
          : { output: "", artifactFile: undefined };

        const parts: string[] = [result.error];
        if (partialOutput) parts.push(`\n--- partial output ---\n${partialOutput}`);
        if (artifactFile) parts.push(`\n(full output saved to: ${artifactFile})`);

        return {
          content: [{ type: "text" as const, text: parts.join("\n") }],
          details: { role, error: result.error, partialOutput, artifactFile, fallbackModel },
          isError: true,
        };
      }

      const { output, artifactFile } = maybeSpillToArtifact(result.output, toolCallId);

      const text = artifactFile
        ? `${output}\n\n(full output saved to: ${artifactFile})`
        : output;

      return {
        content: [{ type: "text" as const, text }],
        details: { role, artifactFile, fallbackModel },
      };
    },
  });
}
