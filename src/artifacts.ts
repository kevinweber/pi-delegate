import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const ARTIFACT_DIR = path.join(os.homedir(), ".pi", "delegate-artifacts");

const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000; // delete artifacts older than 7 days

export function ensureArtifactDir(): void {
  if (!fs.existsSync(ARTIFACT_DIR)) {
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    return;
  }
  // Best-effort prune of stale artifacts; never throw from cleanup.
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(ARTIFACT_DIR)) {
      const p = path.join(ARTIFACT_DIR, name);
      try {
        if (now - fs.statSync(p).mtimeMs > PRUNE_AGE_MS) fs.unlinkSync(p);
      } catch {
        // ignore individual file errors
      }
    }
  } catch {
    // ignore prune errors entirely
  }
}

/**
 * If output exceeds the limit, write the full blob to a timestamped artifact
 * file and return a truncated version with the artifact path appended.
 */
export function maybeSpillToArtifact(
  output: string,
  toolCallId: string,
  limit = 5000
): { output: string; artifactFile?: string } {
  if (output.length <= limit) {
    return { output };
  }

  ensureArtifactDir();
  const artifactFile = path.join(
    ARTIFACT_DIR,
    `artifact-${Date.now()}-${toolCallId.slice(0, 6)}.md`
  );
  fs.writeFileSync(artifactFile, output, "utf-8");

  const truncated =
    output.slice(0, 2000) +
    `\n\n... [OUTPUT TRUNCATED — ${output.length} chars total]\nFull output saved to: ${artifactFile}`;

  return { output: truncated, artifactFile };
}
