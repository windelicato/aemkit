import * as fs from "node:fs";
import * as path from "node:path";
import { userConfigDir } from "./config.js";

/** One line of the audit log: who changed what on which environment, and how it ended. */
export interface AuditEntry {
  time: string;
  action: string;
  /** Environments touched, source first. */
  environments: string[];
  /** Content paths or package names involved. */
  targets: string[];
  outcome: "ok" | "failed";
  /** Error code when the outcome is "failed". */
  error?: string;
  durationMs?: number;
}

export const auditFile = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(userConfigDir(env), "audit.log");

/**
 * Appends a JSON line to the user-level audit log (mode 0600). Never throws: a read-only home
 * directory must not break a sync. Secrets never reach this function; only names and paths.
 * Set AEM_AUDIT_LOG=off to disable.
 */
export function writeAudit(
  entry: Omit<AuditEntry, "time">,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.AEM_AUDIT_LOG === "off") {
    return;
  }
  try {
    const file = auditFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n", {
      mode: 0o600,
    });
  } catch {
    /* best effort */
  }
}

/** The newest `limit` entries, oldest first. Unparseable lines are skipped. */
export function readAudit(limit = 50, env: NodeJS.ProcessEnv = process.env): AuditEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(auditFile(env), "utf8");
  } catch {
    return [];
  }
  const out: AuditEntry[] = [];
  for (const line of text.split("\n")) {
    try {
      if (line.trim()) {
        out.push(JSON.parse(line) as AuditEntry);
      }
    } catch {
      /* skip */
    }
  }
  return out.slice(-Math.max(1, limit));
}
