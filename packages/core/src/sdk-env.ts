import * as fs from "node:fs";
import * as path from "node:path";
import type { Config, InstanceConfig } from "./config.js";
import { AemError } from "./errors.js";
import { expandHome } from "./fsx.js";

/** Parses NAME=value lines: `#` comments, optional `export `, optional matching quotes. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    let value = m[2]!.trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) {
      value = value.slice(1, -1);
    }
    out[m[1]!] = value;
  }
  return out;
}

function readEnvFile(file: string, home: string): Record<string, string> {
  const full = path.resolve(home, expandHome(file));
  let text: string;
  try {
    text = fs.readFileSync(full, "utf8");
  } catch (e) {
    throw new AemError("CONFIG_INVALID", `Cannot read the environment file ${full}.`, {
      hint: "Fix `envFile` in the configuration, or create the file.",
      details: { file: full, reason: (e as Error).message },
    });
  }
  return parseDotenv(text);
}

export interface InstanceEnv {
  /** The variables to add to the instance's environment, in precedence order merged. */
  env: Record<string, string>;
  /** Files that were read. */
  files: string[];
}

/**
 * The variables configured for an instance: the SDK's file, the SDK's `env`, the instance's
 * file, then the instance's `env` (later wins). Read each time an instance starts.
 */
export function instanceEnv(config: Config, inst: InstanceConfig): InstanceEnv {
  const sdk = config.selectedSdk ? config.sdk.installs[config.selectedSdk] : undefined;
  const files: string[] = [];
  const env: Record<string, string> = {};
  const layers: [string | undefined, Record<string, string> | undefined][] = [
    [sdk?.envFile, sdk?.env],
    [inst.envFile, inst.env],
  ];
  for (const [file, vars] of layers) {
    if (file) {
      files.push(path.resolve(config.sdk.home, expandHome(file)));
      Object.assign(env, readEnvFile(file, config.sdk.home));
    }
    Object.assign(env, vars);
  }
  return { env, files };
}
