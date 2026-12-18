import { spawn } from "node:child_process";
import { AemError } from "../errors.js";

/** Adobe's Software Distribution page for the AEM as a Cloud Service SDK and the Forms add-on (needs an Adobe sign-in). */
export const SDK_DOWNLOADS_URL =
  "https://experience.adobe.com/#/downloads/content/software-distribution/en/aemcloud.html";

const CLOUD_HOST = /^(author|publish)-p(\d+)-e(\d+)\.adobeaemcloud\.com$/i;

/**
 * The AEM Developer Console page where the Local Development Access Token is created, for a
 * `*.adobeaemcloud.com` environment (the program and environment ids come from the hostname).
 * The console has no deep link to the "Local token" tab, so the user clicks that tab and
 * "Get Local Development Token". `org` is the Experience Cloud org slug (the part after `@` in the
 * address bar); without it Adobe asks which organisation to use. Undefined for custom domains.
 */
export function developerConsoleUrl(origin: string, org?: string): string | undefined {
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return undefined;
  }
  const m = CLOUD_HOST.exec(host);
  if (!m) {
    return undefined;
  }
  const [, tier, program, environment] = m;
  const q = new URLSearchParams({
    program: program!,
    environment: environment!,
    type: tier!.toLowerCase(),
  });
  return `https://experience.adobe.com/#/${org ? `@${encodeURIComponent(org)}/` : ""}skyline-console/integrations?${q.toString()}`;
}

/** Opens an http(s) URL in the default browser without a shell. */
export function openExternal(url: string): Promise<void> {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new AemError("USAGE", `Refusing to open a non-http URL: ${u.protocol}`);
  }
  const [command, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [u.href]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", u.href]]
        : ["xdg-open", [u.href]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
