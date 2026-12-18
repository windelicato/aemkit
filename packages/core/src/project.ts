import type { Config } from "./config.js";
import { AemError } from "./errors.js";
import { formatCommand } from "./maven.js";

export const PACKAGE_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

/** Defaults for the Adobe AEM Project Archetype. User properties override these. */
export function archetypeDefaults(config: Config): Record<string, string> {
  return {
    archetypeGroupId: "com.adobe.aem",
    archetypeArtifactId: "aem-project-archetype",
    archetypeVersion: config.project.archetypeVersion,
    groupId: "com.{packageName}",
    artifactId: "{packageName}",
    version: "1.0-SNAPSHOT",
    package: "com.{packageName}",
    appId: "{packageName}",
    appTitle: "{appTitle}",
    frontendModule: "general",
    singleCountry: "y",
    includeExamples: "n",
    includeErrorHandler: "n",
    includeDispatcherConfig: "n",
    includeCif: "n",
    includeForms: "n",
    datalayer: "y",
    amp: "n",
    enableDynamicMedia: "y",
    enableSSR: "n",
    precompiledScripts: "n",
    uiTestingFramework: "cypress",
  };
}

export interface ProjectSpec {
  title: string;
  /** Java package suffix, e.g. "mysite" or "example.mysite". */
  package: string;
}

export interface CreateProjectPlan {
  command: string;
  args: string[];
  display: string;
}

export function planCreateProject(config: Config, input: ProjectSpec): CreateProjectPlan {
  if (!PACKAGE_NAME_RE.test(input.package)) {
    throw new AemError("USAGE", `Invalid package "${input.package}".`, {
      hint: 'Use lowercase letters, digits and underscores, dot-separated (e.g. "mysite" or "example.mysite").',
    });
  }
  if (!input.title.trim()) {
    throw new AemError("USAGE", "A project title is required.");
  }
  const sub = (v: string) =>
    v.replaceAll("{packageName}", input.package).replaceAll("{appTitle}", input.title);
  const props = { ...archetypeDefaults(config), ...config.project.properties };
  const args = [
    "-B",
    `org.apache.maven.plugins:maven-archetype-plugin:${config.project.pluginVersion}:generate`,
    ...Object.entries(props).map(([k, v]) => `-D${k}=${sub(v)}`),
  ];
  return { command: "mvn", args, display: formatCommand("mvn", args) };
}
