import * as fs from "node:fs";
import * as path from "node:path";
import { userConfigDir } from "../config.js";
import { AemError } from "../errors.js";
import { writeFileAtomic } from "../fsx.js";

export interface CredentialEntry {
  /** Origin the secrets were issued for; they are only ever sent there. */
  origin: string;
  token?: string;
  password?: string;
  clientSecret?: string;
  /** Cached OAuth access token. */
  cached?: { accessToken: string; expiresAt: string };
}

interface FileShape {
  version: 1;
  entries: Record<string, CredentialEntry>;
}

export function credentialsFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(userConfigDir(env), "credentials.json");
}

/** `AEM_ENV_<NAME>_<KIND>` with the name upper-cased and `-` turned into `_`. */
export function envVarName(name: string, kind: "TOKEN" | "PASSWORD" | "CLIENT_SECRET"): string {
  return `AEM_ENV_${name.toUpperCase().replace(/-/g, "_")}_${kind}`;
}

function assertPrivate(file: string): void {
  if (process.platform === "win32") {
    return;
  }
  const mode = fs.statSync(file).mode & 0o777;
  if (mode & 0o077) {
    throw new AemError(
      "CONFIG_UNREADABLE",
      `${file} is accessible by other users (mode ${mode.toString(8)}); refusing to read credentials from it.`,
      { hint: `Run: chmod 600 "${file}"`, details: { file } },
    );
  }
}

export class CredentialStore {
  readonly file: string;

  constructor(env: NodeJS.ProcessEnv = process.env, file?: string) {
    this.file = file ?? credentialsFile(env);
  }

  private read(): FileShape {
    if (!fs.existsSync(this.file)) {
      return { version: 1, entries: {} };
    }
    assertPrivate(this.file);
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as FileShape;
      if (parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) {
        throw new Error("unexpected structure");
      }
      return parsed;
    } catch (e) {
      throw new AemError(
        "CONFIG_INVALID",
        `${this.file} is not a valid credentials file: ${(e as Error).message}`,
        {
          hint: "Delete it and run `aem env login` again.",
          details: { file: this.file },
        },
      );
    }
  }

  get(name: string, origin: string): CredentialEntry | undefined {
    const e = this.read().entries[name];
    if (!e) {
      return undefined;
    }
    if (e.origin !== origin) {
      throw new AemError(
        "ENVIRONMENT_UNTRUSTED",
        `Stored credentials for "${name}" were issued for ${e.origin}, but the environment now points to ${origin}. They will not be sent there.`,
        {
          hint: `Run \`aem env login ${name}\` to store a credential for the new URL.`,
          details: { name },
        },
      );
    }
    return e;
  }

  set(name: string, entry: CredentialEntry): void {
    const data = this.read();
    data.entries[name] = entry;
    writeFileAtomic(this.file, JSON.stringify(data, null, 2) + "\n", 0o600);
    if (process.platform !== "win32") {
      fs.chmodSync(this.file, 0o600);
    }
  }

  /** Merges into an existing entry (used to cache refreshed OAuth tokens). */
  update(name: string, origin: string, patch: Partial<CredentialEntry>): void {
    const data = this.read();
    const cur = data.entries[name];
    if (!cur || cur.origin !== origin) {
      return;
    }
    data.entries[name] = { ...cur, ...patch };
    writeFileAtomic(this.file, JSON.stringify(data, null, 2) + "\n", 0o600);
  }

  remove(name: string): boolean {
    const data = this.read();
    if (!(name in data.entries)) {
      return false;
    }
    delete data.entries[name];
    writeFileAtomic(this.file, JSON.stringify(data, null, 2) + "\n", 0o600);
    return true;
  }

  /** Moves a stored credential to a new environment name; false when there was none. */
  rename(from: string, to: string): boolean {
    const data = this.read();
    const e = data.entries[from];
    if (!e) {
      return false;
    }
    data.entries[to] = e;
    delete data.entries[from];
    writeFileAtomic(this.file, JSON.stringify(data, null, 2) + "\n", 0o600);
    return true;
  }

  names(): string[] {
    return Object.keys(this.read().entries);
  }
}
