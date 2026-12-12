#!/usr/bin/env node
/**
 * check-return-shape.mjs
 *
 * Statically verifies that every `return {` inside the execute() body of
 * src/index.ts is immediately followed by `content:`.
 *
 * This is the one invariant that caused a TUI crash:
 *   pi calls result.content.filter() — if content is missing, pi crashes.
 *
 * No compiler required — plain Node.js text analysis.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "src/index.ts"), "utf8");
const lines = src.split("\n");

// Find the execute() method body: from `async execute(` to the matching closing `},`
let inExecute = false;
let braceDepth = 0;
const executeLines = [];

for (const line of lines) {
  if (!inExecute && /async execute\(/.test(line)) {
    inExecute = true;
  }
  if (inExecute) {
    executeLines.push(line);
    for (const ch of line) {
      if (ch === "{") braceDepth++;
      if (ch === "}") braceDepth--;
    }
    // execute body ends when we return to depth 0 after opening
    if (braceDepth === 0 && executeLines.length > 1) break;
  }
}

if (executeLines.length === 0) {
  console.error("✗ check-return-shape: could not find execute() in src/index.ts");
  process.exit(1);
}

// Find every `return {` and check the next non-blank line contains `content:`
const failures = [];
for (let i = 0; i < executeLines.length; i++) {
  if (/^\s*return \{/.test(executeLines[i])) {
    // Look ahead for the first non-empty line after `return {`
    let next = i + 1;
    while (next < executeLines.length && executeLines[next].trim() === "") next++;
    const nextLine = executeLines[next]?.trim() ?? "";
    if (!/^content\s*:/.test(nextLine)) {
      failures.push({
        lineNo: i + 1,
        returnLine: executeLines[i].trim(),
        nextLine,
      });
    }
  }
}

if (failures.length > 0) {
  console.error("✗ check-return-shape: execute() has return blocks missing `content:`\n");
  for (const f of failures) {
    console.error(`  Line ~${f.lineNo}: ${f.returnLine}`);
    console.error(`  Next:  ${f.nextLine || "(empty)"}`);
    console.error(`  Expected: content: [{ type: "text", text: ... }]`);
    console.error();
  }
  console.error(
    "AgentToolResult requires content: (TextContent|ImageContent)[].\n" +
    "pi calls result.content.filter() — omitting it crashes the TUI."
  );
  process.exit(1);
}

console.log(`✓ check-return-shape: all ${
  executeLines.filter(l => /^\s*return \{/.test(l)).length
} return block(s) in execute() have content:`);
