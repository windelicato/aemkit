import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { requireSdkHome, selectInstances, type Config } from "./config.js";
import { AemError } from "./errors.js";
import { freeBytes } from "./fsx.js";
import { layout, type Progress } from "./instance.js";
import { acquireLock } from "./lock.js";

const QUICKSTART_RE = /^aem-sdk-quickstart-[0-9A-Za-z_.-]+\.jar$/;
const FORMS_RE = /^aem-forms-addon-[0-9A-Za-z_.-]+\.far$/;

export interface InstallOptions {
  /** Quickstart `.zip` (as downloaded) or the extracted `.jar`. */
  quickstart: string;
  /** Forms add-on `.zip` or the extracted `.far`. */
  forms?: string;
  instances?: string[];
  /** Replace jars that already exist. */
  force?: boolean;
  onProgress?: Progress;
}

export interface InstallResult {
  quickstartJar: string;
  formsFar?: string;
  instances: { name: string; jar: string; created: boolean; forms?: string }[];
}

function requireFile(file: string, label: string): void {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw new AemError("NOT_FOUND", `${label} not found: ${file}`, { details: { file } });
  }
}

function assertZipMagic(file: string): void {
  const fd = fs.openSync(file, "r");
  try {
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    if (!(b[0] === 0x50 && b[1] === 0x4b)) {
      throw new AemError("INVALID_ARCHIVE", `${path.basename(file)} is not a valid zip/jar file.`, {
        details: { file },
      });
    }
  } finally {
    fs.closeSync(fd);
  }
}

const openZip = (file: string): Promise<yauzl.ZipFile> =>
  new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) =>
      err || !zip ? reject(err ?? new Error("cannot open")) : resolve(zip),
    );
  });

/** Finds the first file entry whose base name matches `pattern`. */
function findEntry(zip: yauzl.ZipFile, pattern: RegExp): Promise<yauzl.Entry | undefined> {
  return new Promise((resolve, reject) => {
    zip.on("entry", (entry: yauzl.Entry) => {
      const base = path.posix.basename(entry.fileName.replace(/\\/g, "/"));
      if (!entry.fileName.endsWith("/") && pattern.test(base)) {
        resolve(entry);
      } else {
        zip.readEntry();
      }
    });
    zip.once("end", () => resolve(undefined));
    zip.once("error", reject);
    zip.readEntry();
  });
}

/** Extracts the first entry whose base name matches `pattern` into `destDir` (via a temp file). */
async function extractFromZip(
  zipFile: string,
  destDir: string,
  pattern: RegExp,
  what: string,
): Promise<string> {
  assertZipMagic(zipFile);
  let zip: yauzl.ZipFile;
  try {
    zip = await openZip(zipFile);
  } catch (e) {
    throw new AemError(
      "INVALID_ARCHIVE",
      `Cannot read ${path.basename(zipFile)}: ${(e as Error).message}`,
      { cause: e },
    );
  }
  try {
    const entry = await findEntry(zip, pattern).catch((e: Error) => {
      throw new AemError("INVALID_ARCHIVE", `Cannot read ${path.basename(zipFile)}: ${e.message}`, {
        cause: e,
      });
    });
    if (!entry) {
      throw new AemError("INVALID_ARCHIVE", `No ${what} found inside ${path.basename(zipFile)}.`, {
        details: { file: zipFile, expected: String(pattern) },
      });
    }
    const base = path.posix.basename(entry.fileName.replace(/\\/g, "/"));
    const dest = path.join(destDir, base);
    if (fs.existsSync(dest) && fs.statSync(dest).size === entry.uncompressedSize) {
      return dest;
    }
    fs.mkdirSync(destDir, { recursive: true });
    const tmp = `${dest}.part`;
    try {
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
        zip.openReadStream(entry, (err, s) =>
          err || !s ? reject(err ?? new Error("cannot read entry")) : resolve(s),
        ),
      );
      await pipeline(stream, fs.createWriteStream(tmp));
      if (fs.statSync(tmp).size !== entry.uncompressedSize) {
        throw new AemError("INVALID_ARCHIVE", `${base} was truncated while extracting.`);
      }
      fs.renameSync(tmp, dest);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    return dest;
  } finally {
    zip.close();
  }
}

async function resolveArtifact(
  src: string,
  cache: string,
  ext: string,
  pattern: RegExp,
  what: string,
): Promise<string> {
  requireFile(src, what);
  const e = path.extname(src).toLowerCase();
  if (e === ext) {
    return src;
  }
  if (e !== ".zip") {
    throw new AemError("INVALID_ARCHIVE", `${what} must be a ${ext} or .zip file: ${src}`, {
      details: { file: src },
    });
  }
  return extractFromZip(src, cache, pattern, `${what} (${ext})`);
}

function copyOver(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  try {
    // COPYFILE_FICLONE makes this a copy-on-write clone on APFS/btrfs/ReFS: near-instant, no extra disk.
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_FICLONE);
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Unpacks the quickstart (and optional Forms add-on) and lays out every selected instance. Idempotent. */
export async function installSdk(config: Config, opts: InstallOptions): Promise<InstallResult> {
  const say = opts.onProgress ?? (() => undefined);
  const home = requireSdkHome(config);
  const targets = selectInstances(config, opts.instances);
  requireFile(opts.quickstart, "Quickstart");
  if (opts.forms) {
    requireFile(opts.forms, "Forms add-on");
  }
  fs.mkdirSync(home, { recursive: true });

  const need =
    (fs.statSync(opts.quickstart).size + (opts.forms ? fs.statSync(opts.forms).size : 0)) *
    2 *
    (targets.length + 1);
  const free = freeBytes(home);
  if (free !== undefined && free < need) {
    throw new AemError("INSUFFICIENT_DISK", `Not enough free disk space in ${home}.`, {
      hint: "Free up space or point sdk.home at a larger volume.",
      details: { freeBytes: free, estimatedNeededBytes: need },
    });
  }

  const cache = path.join(home, ".aemkit", "artifacts");
  say("Extracting quickstart jar...");
  const jar = await resolveArtifact(
    opts.quickstart,
    cache,
    ".jar",
    QUICKSTART_RE,
    "quickstart jar",
  );
  assertZipMagic(jar);
  let far: string | undefined;
  if (opts.forms) {
    say("Extracting Forms add-on...");
    far = await resolveArtifact(opts.forms, cache, ".far", FORMS_RE, "Forms add-on");
  }

  const result: InstallResult = {
    quickstartJar: jar,
    ...(far ? { formsFar: far } : {}),
    instances: [],
  };
  for (const inst of targets) {
    const l = layout(config, inst);
    const lock = await acquireLock(l.lockFile, `instance "${inst.name}"`);
    try {
      fs.mkdirSync(l.dir, { recursive: true });
      const exists = fs.existsSync(l.jar);
      if (exists && !opts.force) {
        say(`[${inst.name}] ${l.jarName} already present (use --force to replace)`);
      } else {
        copyOver(jar, l.jar);
        say(`[${inst.name}] ${exists ? "Replaced" : "Created"} ${l.jarName}`);
      }
      let forms: string | undefined;
      if (far) {
        forms = path.join(l.installDir, path.basename(far));
        if (!fs.existsSync(forms) || opts.force) {
          copyOver(far, forms);
          say(`[${inst.name}] Installed ${path.basename(far)}`);
        }
      }
      result.instances.push({
        name: inst.name,
        jar: l.jar,
        created: !exists || !!opts.force,
        ...(forms ? { forms } : {}),
      });
    } finally {
      lock.release();
    }
  }
  say("Done. AEM creates crx-quickstart on first start.");
  return result;
}
