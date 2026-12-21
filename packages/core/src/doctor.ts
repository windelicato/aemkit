import * as fs from "node:fs";
import type { Config } from "./config.js";
import { listInstances } from "./config.js";
import { which } from "./exec.js";
import { freeBytes } from "./fsx.js";
import { getStatus } from "./instance.js";
import { findJava } from "./java.js";
import { connect } from "./remote/environments.js";
import type { AemError } from "./errors.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  id: string;
  status: CheckStatus;
  message: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: Check[];
}

const GiB = 1024 ** 3;

/** Diagnoses the environment. Read-only and offline; never starts or stops anything. */
export async function doctor(
  config: Config,
  opts: { configSources?: string[]; env?: NodeJS.ProcessEnv; projectEnvironments?: string[] } = {},
): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add(
    nodeMajor >= 20
      ? { id: "node", status: "ok", message: `Node ${process.versions.node}` }
      : {
          id: "node",
          status: "fail",
          message: `Node ${process.versions.node} is too old`,
          hint: "Install Node 20 or newer.",
        },
  );

  add({
    id: "config",
    status: "ok",
    message: opts.configSources?.length
      ? `Loaded ${opts.configSources.join(", ")}`
      : "No config file; using defaults",
  });
  if (config.unknownKeys?.length) {
    add({
      id: "config-unknown-keys",
      status: "warn",
      message: `Ignoring settings this version does not know: ${config.unknownKeys.join(", ")}`,
      hint: "They are either typos or were written by a newer aemkit. Update the CLI (npm install -g aemkit-cli@latest) and the VS Code extension so they match, or remove them.",
    });
  }

  try {
    const java = await findJava(config, env);
    add(
      java.versionMatches
        ? { id: "java", status: "ok", message: `Java ${java.major} (${java.source}: ${java.bin})` }
        : {
            id: "java",
            status: "warn",
            message: `Java ${java.major} found (${java.source}), but sdk.java.version is ${config.sdk.java.version}`,
            hint: "Install the matching JDK or change sdk.java.version.",
          },
    );
  } catch (e) {
    const err = e as AemError;
    add({
      id: "java",
      status: "fail",
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    });
  }

  add(
    which(config.maven.bin || "mvn", env)
      ? { id: "maven", status: "ok", message: `mvn at ${which(config.maven.bin || "mvn", env)}` }
      : {
          id: "maven",
          status: "warn",
          message: config.maven.bin
            ? `maven.bin (${config.maven.bin}) does not exist`
            : "mvn not on PATH (projects with mvnw still work)",
          hint: "Install Maven, or set maven.bin to its mvn executable.",
        },
  );

  if (config.ambiguousSdks) {
    add({
      id: "sdk.selected",
      status: "warn",
      message: `Several SDKs are configured (${config.ambiguousSdks.join(", ")}) and none is selected`,
      hint: "Pass --sdk <name>, set AEM_SDK, or run `aem sdk use <name>`.",
    });
  } else if (!config.sdk.home) {
    add({
      id: "sdk.home",
      status: "fail",
      message: "sdk.home is not set",
      hint: "Set sdk.home or AEM_SDK_HOME.",
    });
  } else if (!fs.existsSync(config.sdk.home)) {
    add({
      id: "sdk.home",
      status: "warn",
      message: `${config.sdk.home} does not exist yet`,
      hint: "`aem sdk install` will create it.",
    });
  } else {
    const free = freeBytes(config.sdk.home);
    add(
      free !== undefined && free < 5 * GiB
        ? {
            id: "sdk.home",
            status: "warn",
            message: `${config.sdk.home}: only ${(free / GiB).toFixed(1)} GiB free`,
            hint: "Each instance needs several GiB.",
          }
        : { id: "sdk.home", status: "ok", message: config.sdk.home },
    );
    try {
      fs.accessSync(config.sdk.home, fs.constants.W_OK);
    } catch {
      add({
        id: "sdk.home.writable",
        status: "fail",
        message: `${config.sdk.home} is not writable`,
      });
    }
  }

  if (config.sdk.home) {
    for (const inst of listInstances(config)) {
      const s = await getStatus(config, inst);
      add(
        !s.installed
          ? {
              id: `instance.${inst.name}`,
              status: "warn",
              message: `${inst.name}: not installed`,
              hint: "Run `aem sdk install --quickstart <zip>`.",
            }
          : s.state === "crashed"
            ? {
                id: `instance.${inst.name}`,
                status: "warn",
                message: `${inst.name}: crashed (state file present, process gone)`,
                hint: `Check logs: aem instance logs ${inst.name} --file stdout.log`,
              }
            : {
                id: `instance.${inst.name}`,
                status: "ok",
                message: `${inst.name}: ${s.state} on :${inst.port}`,
              },
      );
    }
  }

  for (const name of Object.keys(config.environments)) {
    try {
      const { environment } = connect(config, name, {
        env,
        projectEnvironments: opts.projectEnvironments,
      });
      add({
        id: `environment.${name}`,
        status: "ok",
        message: `${name}: ${environment.origin} (${environment.access}, ${environment.auth.type})`,
      });
    } catch (e) {
      const err = e as AemError;
      add({
        id: `environment.${name}`,
        status: "warn",
        message: `${name}: ${err.message}`,
        ...(err.hint ? { hint: err.hint } : {}),
      });
    }
  }

  return { ok: checks.every((c) => c.status !== "fail"), checks };
}
