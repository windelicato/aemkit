import {
  AemError,
  TAG_COLORS,
  loadConfig,
  type ConnectOptions,
  type LoadedConfig,
} from "@aemkit/core";
import type { TagColorName } from "@aemkit/core";
import type { Context } from "./framework.js";
import { VERSION } from "./version.js";

export function loadFor(ctx: Pick<Context, "cwd" | "configFile" | "env" | "sdk">): LoadedConfig {
  return loadConfig({ cwd: ctx.cwd, env: ctx.env, file: ctx.configFile, sdk: ctx.sdk });
}

/** Options for core's remote functions: process env, project-environment trust, User-Agent. */
export function remoteOpts(ctx: Pick<Context, "env">, loaded: LoadedConfig): ConnectOptions {
  return {
    env: ctx.env,
    projectEnvironments: loaded.projectEnvironments,
    userAgent: `aemkit/${VERSION}`,
  };
}

/** The environment named by -e/--env, else the configured default (else local). */
export function envName(ctx: Pick<Context, "environment">, explicit?: string): string | undefined {
  return explicit ?? ctx.environment;
}

/** A colour argument: one of the tag colours, or undefined with --none. */
export function tagColor(color: string | undefined, none: boolean): TagColorName | undefined {
  if (none) {
    return undefined;
  }
  if (!color || !(TAG_COLORS as readonly string[]).includes(color)) {
    throw new AemError("USAGE", `Give a colour (${TAG_COLORS.join(", ")}), or --none to clear it.`);
  }
  return color as TagColorName;
}
