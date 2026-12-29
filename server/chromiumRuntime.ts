import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sparticuzChromium, {
  inflate,
  setupLambdaEnvironment,
} from "@sparticuz/chromium";
import {
  chromium as playwrightChromium,
  type Browser,
} from "playwright-core";
import { PROJECT_ROOT } from "./paths.ts";

export { PROJECT_ROOT };

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export interface LibraryDiagnostics {
  platform: string;
  arch: string;
  nodeVersion: string;
  osPrettyName: string | null;
  al2023ArchiveFound: boolean;
  al2023Extracted: boolean;
  al2023LibDir: string | null;
  al2023Libraries: string[];
  fallbackLibsActivated: string[];
  vendorLibDirAvailable: boolean;
  ldLibraryPathConfigured: string;
  fontconfigPath: string;
  lddAvailable: boolean;
  missingLibraries: string[];
  resolvedKeyLibraries: Array<{ name: string; path: string }>;
}

const SYSTEM_LIB_DIRS = [
  "/lib/x86_64-linux-gnu",
  "/usr/lib/x86_64-linux-gnu",
  "/lib64",
  "/usr/lib64",
  "/lib",
  "/usr/lib",
];

const VENDOR_FALLBACK_LIB_NAMES = ["libsqlite3.so.0", "libnssckbi.so"];
const KEY_LIB_PREFIXES = [
  "libnss3",
  "libnssutil3",
  "libnspr4",
  "libplc4",
  "libplds4",
  "libexpat",
  "libsqlite3",
  "libsoftokn3",
  "libfreebl",
  "libnssckbi",
];

let initPromise: Promise<{
  executablePath: string;
  launchEnv: Record<string, string>;
  diagnostics: LibraryDiagnostics;
}> | null = null;

export function getChromiumBinDir(): string {
  try {
    const pkgJsonPath = require.resolve("@sparticuz/chromium/package.json");
    return path.join(path.dirname(pkgJsonPath), "bin");
  } catch {
    return path.join(PROJECT_ROOT, "node_modules", "@sparticuz", "chromium", "bin");
  }
}

function readOsPrettyName(): string | null {
  try {
    const raw = fs.readFileSync("/etc/os-release", "utf-8");
    const match = raw.match(/^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m);
    return match ? (match[1] || match[2] || "").trim() : null;
  } catch {
    return null;
  }
}

function existsInSystemLibs(libName: string): boolean {
  return SYSTEM_LIB_DIRS.some((dir) => fs.existsSync(path.join(dir, libName)));
}

function mergeLdLibraryPath(priorityDirs: string[], existing?: string): string {
  const parts: string[] = [];
  for (const dir of priorityDirs) {
    if (dir && !parts.includes(dir)) parts.push(dir);
  }
  if (existing) {
    for (const dir of existing.split(":")) {
      const trimmed = dir.trim();
      if (trimmed && !parts.includes(trimmed)) parts.push(trimmed);
    }
  }
  return parts.join(":");
}

export async function inspectBinaryLibraries(
  executablePath: string,
  launchEnv: Record<string, string>,
  diagnostics: LibraryDiagnostics
): Promise<void> {
  if (process.platform !== "linux") return;
  try {
    const { stdout } = await execFileAsync("ldd", [executablePath], {
      env: launchEnv,
      timeout: 5_000,
    });
    diagnostics.lddAvailable = true;
    diagnostics.missingLibraries = [];
    diagnostics.resolvedKeyLibraries = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      const missingMatch = trimmed.match(/^(\S+)\s+=>\s+not found$/);
      if (missingMatch) {
        diagnostics.missingLibraries.push(missingMatch[1]);
        continue;
      }
      const resolvedMatch = trimmed.match(/^(\S+)\s+=>\s+(\S+)\s+\(0x[0-9a-f]+\)$/i);
      if (resolvedMatch) {
        const libName = resolvedMatch[1];
        const libPath = resolvedMatch[2];
        if (KEY_LIB_PREFIXES.some((prefix) => libName.startsWith(prefix))) {
          diagnostics.resolvedKeyLibraries.push({ name: libName, path: libPath });
        }
      }
    }
  } catch {
    diagnostics.lddAvailable = false;
  }
}

export async function prepareChromiumRuntime(): Promise<{
  executablePath: string;
  launchEnv: Record<string, string>;
  diagnostics: LibraryDiagnostics;
}> {
  if (initPromise) {
    const cached = await initPromise;
    if (fs.existsSync(cached.executablePath)) {
      return cached;
    }
    initPromise = null;
  }

  initPromise = (async () => {
    if (process.platform !== "linux") {
      throw new Error(
        `Cloud @sparticuz/chromium runtime is only supported on Linux (detected platform: ${process.platform}). Use ZOP_EXECUTION_MODE=local and ZOP_BROWSER_RUNTIME=${process.platform === "win32" ? "local_edge" : "local_chrome"} on ${process.platform}.`
      );
    }
    const binDir = getChromiumBinDir();
    const executablePath = await sparticuzChromium.executablePath(binDir);
    if (!executablePath) {
      throw new Error("@sparticuz/chromium returned an empty executablePath.");
    }

    const tmpRoot = os.tmpdir();
    const al2023ArchivePath = path.join(binDir, "al2023.tar.br");
    const al2023ExtractDir = path.join(tmpRoot, "al2023");
    const al2023LibDir = path.join(al2023ExtractDir, "lib");
    const vendorLibDir = path.join(PROJECT_ROOT, "vendor", "chromium-libs");
    const fallbackStageDir = path.join(tmpRoot, "chromium-fallback-libs");

    const al2023ArchiveFound = fs.existsSync(al2023ArchivePath);
    let al2023Extracted = fs.existsSync(path.join(al2023LibDir, "libnss3.so"));

    // Always extract @sparticuz/chromium's bundled al2023.tar.br on Linux x64
    // (Google Cloud Run is not recognized by isRunningInAmazonLinux2023()).
    if (process.platform === "linux" && process.arch === "x64" && al2023ArchiveFound && !al2023Extracted) {
      if (fs.existsSync(al2023ExtractDir)) {
        fs.rmSync(al2023ExtractDir, { recursive: true, force: true });
      }
      await inflate(al2023ArchivePath);
      al2023Extracted = fs.existsSync(path.join(al2023LibDir, "libnss3.so"));
    }

    const al2023Libraries = al2023Extracted
      ? fs.readdirSync(al2023LibDir).filter((name) => name.includes(".so")).sort()
      : [];

    const vendorLibDirAvailable = fs.existsSync(vendorLibDir);
    const fallbackLibsActivated: string[] = [];

    if (process.platform === "linux" && process.arch === "x64" && vendorLibDirAvailable) {
      for (const libName of VENDOR_FALLBACK_LIB_NAMES) {
        const src = path.join(vendorLibDir, libName);
        if (!existsInSystemLibs(libName) && fs.existsSync(src)) {
          fs.mkdirSync(fallbackStageDir, { recursive: true });
          const dest = path.join(fallbackStageDir, libName);
          if (!fs.existsSync(dest)) {
            fs.copyFileSync(src, dest);
          }
          fallbackLibsActivated.push(libName);
        }
      }
    }

    const priorityDirs: string[] = [];
    if (al2023Extracted) priorityDirs.push(al2023LibDir);
    if (fallbackLibsActivated.length > 0) priorityDirs.push(fallbackStageDir);

    if (al2023Extracted) {
      setupLambdaEnvironment(al2023LibDir);
    }

    const fontconfigPath = process.env.FONTCONFIG_PATH || path.join(tmpRoot, "fonts");
    const homeDir = process.env.HOME || tmpRoot;
    const ldLibraryPath = mergeLdLibraryPath(priorityDirs, process.env.LD_LIBRARY_PATH);

    if (ldLibraryPath) process.env.LD_LIBRARY_PATH = ldLibraryPath;
    process.env.FONTCONFIG_PATH = fontconfigPath;
    process.env.HOME = homeDir;

    const launchEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") launchEnv[key] = value;
    }
    if (ldLibraryPath) launchEnv.LD_LIBRARY_PATH = ldLibraryPath;
    launchEnv.FONTCONFIG_PATH = fontconfigPath;
    launchEnv.HOME = homeDir;

    const diagnostics: LibraryDiagnostics = {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      osPrettyName: readOsPrettyName(),
      al2023ArchiveFound,
      al2023Extracted,
      al2023LibDir: al2023Extracted ? al2023LibDir : null,
      al2023Libraries,
      fallbackLibsActivated,
      vendorLibDirAvailable,
      ldLibraryPathConfigured: ldLibraryPath,
      fontconfigPath,
      lddAvailable: false,
      missingLibraries: [],
      resolvedKeyLibraries: [],
    };

    await inspectBinaryLibraries(executablePath, launchEnv, diagnostics);
    return { executablePath, launchEnv, diagnostics };
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

export function describeChromiumError(err: unknown, diagnostics?: LibraryDiagnostics): string {
  const raw = err instanceof Error ? err.message : String(err);
  const sharedLibMatch = raw.match(/error while loading shared libraries:\s*([^:\s]+)/i);
  if (sharedLibMatch) {
    const missingLib = sharedLibMatch[1];
    const libInfo = diagnostics
      ? ` [al2023Extracted=${diagnostics.al2023Extracted}, LD_LIBRARY_PATH=${diagnostics.ldLibraryPathConfigured || "<empty>"}, fallbackLibs=${diagnostics.fallbackLibsActivated.join(",") || "none"}]`
      : "";
    return `Missing shared library '${missingLib}' required by Chromium.${libInfo} Raw error: ${raw}`;
  }
  if (/cannot open shared object file/i.test(raw)) {
    return `Missing shared library required by Chromium: ${raw}`;
  }
  if (/ENOENT/i.test(raw)) {
    return `Missing binary or file: ${raw}`;
  }
  if (/ENOMEM|out of memory|SIGKILL|Killed|Target page, context or browser has been closed/i.test(raw)) {
    return `Possible memory/OOM termination or unexpected browser exit: ${raw}`;
  }
  if (/Timeout|timed out/i.test(raw)) {
    return `Operation timed out: ${raw}`;
  }
  return raw;
}

export async function launchChromiumBrowser(timeoutMs = 30_000): Promise<{
  browser: Browser;
  diagnostics: LibraryDiagnostics;
}> {
  const { executablePath, launchEnv, diagnostics } = await prepareChromiumRuntime();
  if (diagnostics.missingLibraries.length > 0) {
    throw new Error(
      `error while loading shared libraries: ${diagnostics.missingLibraries[0]}: cannot open shared object file: No such file or directory (all missing: ${diagnostics.missingLibraries.join(", ")})`
    );
  }
  const launchArgs = [
    ...sparticuzChromium.args.filter((arg) => !arg.startsWith("--headless")),
    "--disable-dev-shm-usage",
  ];
  const browser = await playwrightChromium.launch({
    executablePath,
    args: launchArgs,
    headless: true,
    env: launchEnv,
    timeout: timeoutMs,
  });
  return { browser, diagnostics };
}
