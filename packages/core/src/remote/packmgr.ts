import * as fs from "node:fs";
import * as path from "node:path";
import { AemError } from "../errors.js";
import { LONG_TIMEOUT, type AemHttp } from "./http.js";

interface Reply {
  success?: boolean;
  msg?: string;
  path?: string;
}

export interface FilterRule {
  modifier: "include" | "exclude";
  pattern: string;
}
export interface PackageFilter {
  root: string;
  rules: FilterRule[];
}

export interface PackageInfo {
  name: string;
  group: string;
  path: string;
  size?: number;
  lastModified?: string;
  lastUnpacked?: string;
}

const CDN_DOC =
  "https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/security/restricted-access-package-manager-workflow";

/** On Cloud Service the CDN answers 406 for Package Manager unless a globalSettings rule allows it. */
function explainBlocked(label: string, e: unknown): unknown {
  if (e instanceof AemError && e.details?.status === 406) {
    return new AemError(
      "REMOTE_ERROR",
      `${label}: Package Manager is blocked (HTTP 406 from the CDN).`,
      {
        hint: `AEM as a Cloud Service restricts /crx/packmgr at the CDN unless your CDN configuration allows it for your IP or user. See ${CDN_DOC}. Browsing (aem crx) and queries (aem query) are not affected.`,
        details: { target: label, status: 406 },
        cause: e,
      },
    );
  }
  return e;
}

/** Client for the AEM Package Manager HTTP API (/crx/packmgr). */
export class PackMgr {
  constructor(private readonly http: AemHttp) {}

  get label(): string {
    return this.http.label;
  }

  private async call(
    url: string,
    body?: URLSearchParams | FormData,
    timeoutMs?: number,
  ): Promise<Reply> {
    const res = await this.http
      .request(url, { method: "POST", body, timeoutMs })
      .catch((e: unknown) => {
        throw explainBlocked(this.label, e);
      });
    const text = await res.text();
    let json: Reply;
    try {
      json = JSON.parse(text) as Reply;
    } catch {
      throw new AemError(
        "REMOTE_ERROR",
        `${this.label} sent a non-JSON reply for ${url.split("?")[0]}: Package Manager may be blocked here (on Cloud Service the CDN restricts it unless allowed), or this is a login page.`,
        { details: { target: this.label } },
      );
    }
    if (json.success === false) {
      throw new AemError(
        "REMOTE_ERROR",
        `${this.label}: ${json.msg ?? "package operation failed"}`,
        {
          details: { target: this.label },
          ...(/tree for \/etc\/packages.*does not exist/i.test(json.msg ?? "")
            ? {
                hint: "The signed-in account probably cannot create packages (it needs write access to /etc/packages, for example the AEM Administrators product profile). Give it that, or use an account that has it. Browsing and queries only need read access.",
              }
            : {}),
        },
      );
    }
    return json;
  }

  pkgPath(group: string, name: string): string {
    return `/etc/packages/${encodeURIComponent(group)}/${encodeURIComponent(name)}.zip`;
  }

  async create(group: string, name: string): Promise<string> {
    const r = await this.call(
      `/crx/packmgr/service/.json${this.pkgPath(group, name)}?cmd=create`,
      new URLSearchParams({ packageName: name, groupName: group }),
    );
    return r.path ?? this.pkgPath(group, name);
  }

  /**
   * Writes the package filter into the package definition node with a Sling POST. (The older
   * /crx/packmgr/update.jsp does not exist on the Cloud Service SDK.) Rules are stored as
   * `include:<regex>` / `exclude:<regex>` strings.
   */
  async setFilters(group: string, name: string, filters: PackageFilter[]): Promise<void> {
    const body = new URLSearchParams({
      "filter/jcr:primaryType": "nt:unstructured",
      _charset_: "utf-8",
    });
    filters.forEach((f, i) => {
      body.append(`filter/f${i}/jcr:primaryType`, "nt:unstructured");
      body.append(`filter/f${i}/root`, f.root);
      body.append(`filter/f${i}/mode`, "replace");
      if (f.rules.length) {
        body.append(`filter/f${i}/rules@TypeHint`, "String[]");
        for (const r of f.rules) {
          body.append(`filter/f${i}/rules`, `${r.modifier}:${r.pattern}`);
        }
      }
    });
    const res = await this.http
      .request(`${this.pkgPath(group, name)}/jcr:content/vlt:definition`, { method: "POST", body })
      .catch((e: unknown) => {
        throw explainBlocked(this.label, e);
      });
    await res.body?.cancel();
  }

  async build(group: string, name: string): Promise<void> {
    await this.call(
      `/crx/packmgr/service/.json${this.pkgPath(group, name)}?cmd=build`,
      undefined,
      LONG_TIMEOUT,
    );
  }

  /** Streams the built package to `file` (mode 0600). */
  download(group: string, name: string, file: string, maxBytes: number): Promise<number> {
    return this.http.download(this.pkgPath(group, name), file, maxBytes);
  }

  /** Uploads a zip from disk without loading it into memory. */
  async upload(file: string, fileName: string): Promise<string> {
    const form = new FormData();
    form.append("package", await fs.openAsBlob(file), fileName);
    form.append("force", "true");
    const r = await this.call("/crx/packmgr/service/.json/?cmd=upload", form, LONG_TIMEOUT);
    if (!r.path) {
      throw new AemError(
        "REMOTE_ERROR",
        `${this.label} did not report where the package was stored.`,
      );
    }
    return r.path;
  }

  async install(pkgPath: string, acHandling?: string): Promise<void> {
    const qs = acHandling ? `&acHandling=${encodeURIComponent(acHandling)}` : "";
    try {
      await this.call(
        `/crx/packmgr/service/.json${pkgPath}?cmd=install${qs}`,
        undefined,
        LONG_TIMEOUT,
      );
    } catch (e) {
      if (e instanceof AemError && e.code === "TIMEOUT") {
        throw new AemError(
          "TIMEOUT",
          `${this.label}: the install request timed out. The install may still be running; do not retry blindly.`,
          {
            hint: "Check the package on the target (`aem content package ls <env> --all`) before trying again.",
            cause: e,
          },
        );
      }
      throw e;
    }
  }

  /** Asks Package Manager what installing would do, without changing content. Returns its log. */
  async dryRun(pkgPath: string): Promise<string> {
    const r = await this.call(
      `/crx/packmgr/service/.json${pkgPath}?cmd=dryrun`,
      undefined,
      LONG_TIMEOUT,
    );
    return String(r.msg ?? "").trim();
  }

  async remove(pkgPath: string): Promise<void> {
    await this.call(`/crx/packmgr/service/.json${pkgPath}?cmd=delete`);
  }

  /** Lists packages. `group` filters on the package group. */
  async list(group?: string): Promise<PackageInfo[]> {
    const r = await this.http
      .json<{ results?: Record<string, unknown>[] }>("/crx/packmgr/list.jsp")
      .catch((e: unknown) => {
        throw explainBlocked(this.label, e);
      });
    return (r.results ?? [])
      .map((p) => ({
        name: String(p.name ?? ""),
        group: String(p.group ?? ""),
        path: String(p.path ?? ""),
        ...(typeof p.size === "number" ? { size: p.size } : {}),
        ...(p.lastModified ? { lastModified: when(p.lastModified) } : {}),
        ...(p.lastUnpacked ? { lastUnpacked: when(p.lastUnpacked) } : {}),
      }))
      .filter((p) => p.name && (group === undefined || p.group === group));
  }
}

export function zipLooksValid(file: string): boolean {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    return head[0] === 0x50 && head[1] === 0x4b && fs.statSync(file).size >= 22;
  } finally {
    fs.closeSync(fd);
  }
}

export const tempZipPath = (dir: string, name: string) => path.join(dir, `${name}.zip`);

/** list.jsp reports epoch milliseconds. */
const when = (v: unknown): string =>
  typeof v === "number" ? new Date(v).toISOString() : String(v);
