/**
 * Tests for src/index.ts (pi-delegate extension)
 * Run: node --experimental-strip-types --test src/index.test.mjs
 *
 * Uses node:test + node:assert. No real sub-agents are spawned.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// ── Locate Pi base ─────────────────────────────────────────────────────────
function findPiBase() {
  const managedRoot = process.env.PI_MANAGED_INSTALL_ROOT ?? resolve(homedir(), ".pi/agent/install");
  const versionFile = resolve(managedRoot, "current-version");
  if (existsSync(versionFile)) {
    const version = readFileSync(versionFile, "utf8").trim();
    const candidate = resolve(managedRoot, "releases", version, "node_modules/@earendil-works/pi-coding-agent");
    if (existsSync(candidate)) return candidate;
  }
  const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
  const candidate = resolve(globalRoot, "@earendil-works/pi-coding-agent");
  if (existsSync(candidate)) return candidate;
  throw new Error("Cannot locate @earendil-works/pi-coding-agent");
}

const PI_BASE = findPiBase();
const { createJiti } = await import(`${PI_BASE}/dist/core/extensions/jiti-loader.js`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  interopDefault: true,
});

// ── Mock helpers ───────────────────────────────────────────────────────────

function makeMockApi() {
  const tools = [];
  const handlers = {};
  return {
    tools,
    handlers,
    registerTool(def) { tools.push(def); },
    on(event, handler) {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(handler);
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("pi-delegate extension", () => {
  let mod;
  const savedEnv = {};

  before(async () => {
    mod = await jiti(resolve(__dirname, "index.ts"));
    // Save any env var we might modify
    savedEnv.PI_SUBAGENT_ROLE = process.env.PI_SUBAGENT_ROLE;
  });

  after(() => {
    // Restore env
    if (savedEnv.PI_SUBAGENT_ROLE === undefined) {
      delete process.env.PI_SUBAGENT_ROLE;
    } else {
      process.env.PI_SUBAGENT_ROLE = savedEnv.PI_SUBAGENT_ROLE;
    }
  });

  it("1. exports a default function", () => {
    assert.strictEqual(typeof mod.default, "function");
  });

  it("2. delegate_task tool is registered", () => {
    delete process.env.PI_SUBAGENT_ROLE;
    const api = makeMockApi();
    mod.default(api);
    const tool = api.tools.find((t) => t.name === "delegate_task");
    assert.ok(tool, "delegate_task tool not registered");
    assert.strictEqual(tool.name, "delegate_task");
  });

  it("3. before_agent_start event handler is registered", () => {
    delete process.env.PI_SUBAGENT_ROLE;
    const api = makeMockApi();
    mod.default(api);
    assert.ok(
      api.handlers["before_agent_start"]?.length > 0,
      "No before_agent_start handler registered",
    );
  });

  it("4. recursion guard: when PI_SUBAGENT_ROLE is set, tool is not registered", () => {
    process.env.PI_SUBAGENT_ROLE = "scout";
    const api = makeMockApi();
    mod.default(api);
    const tool = api.tools.find((t) => t.name === "delegate_task");
    assert.strictEqual(tool, undefined, "delegate_task should not be registered in sub-agent context");
    delete process.env.PI_SUBAGENT_ROLE;
  });

  it("5. policy text is non-empty and contains the word 'delegate'", async () => {
    delete process.env.PI_SUBAGENT_ROLE;
    const api = makeMockApi();
    mod.default(api);

    // The before_agent_start handler injects DELEGATION_POLICY into systemPrompt
    const handler = api.handlers["before_agent_start"]?.[0];
    assert.ok(handler, "No before_agent_start handler");

    const result = await handler({ systemPrompt: "" });
    assert.ok(result?.systemPrompt, "No systemPrompt returned");
    assert.match(result.systemPrompt.toLowerCase(), /delegate/, "Policy does not contain 'delegate'");
    assert.ok(result.systemPrompt.length > 50, "Policy text is too short");
  });

  it("6. delegate_task tool has role, model, thinking, fallback_model, task params", () => {
    delete process.env.PI_SUBAGENT_ROLE;
    const api = makeMockApi();
    mod.default(api);
    const tool = api.tools.find((t) => t.name === "delegate_task");
    assert.ok(tool, "delegate_task not found");

    // The parameters schema is a typebox object — check its properties
    const props = tool.parameters?.properties ?? {};
    assert.ok("role" in props, "Missing 'role' parameter");
    assert.ok("model" in props, "Missing 'model' parameter");
    assert.ok("thinking" in props, "Missing 'thinking' parameter");
    assert.ok("task" in props, "Missing 'task' parameter");
    // fallback_model may be named differently — check for it
    const hasF = "fallback_model" in props || "fallbackModel" in props;
    assert.ok(hasF, "Missing 'fallback_model' / 'fallbackModel' parameter");
  });
});
