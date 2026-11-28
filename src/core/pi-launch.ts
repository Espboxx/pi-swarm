import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveBinFromPackageDir(pkgDir: string): string | null {
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!isExistingFile(pkgJsonPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
    if (typeof binRel !== "string" || !binRel) return null;
    const cliPath = resolve(pkgDir, binRel);
    return isExistingFile(cliPath) ? cliPath : null;
  } catch {
    return null;
  }
}

function resolveFromInstallRoot(installRoot: string): string | null {
  const currentFile = join(installRoot, "current-version");
  if (!isExistingFile(currentFile)) return null;
  try {
    const version = readFileSync(currentFile, "utf-8").trim();
    if (!version || version === "." || version === ".." || !/^[0-9A-Za-z._+-]+$/.test(version)) {
      return null;
    }
    const pkgDir = join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
    return resolveBinFromPackageDir(pkgDir);
  } catch {
    return null;
  }
}

export function resolvePackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkgPath = join(dir, "package.json");
    if (isExistingFile(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
        if (pkg?.name === "pi-swarm") return dir;
      } catch {}
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

export function resolvePiEntrypoint(): string {
  const envBin = process.env.PI_SWARM_PI_BIN?.trim();
  if (envBin && isExistingFile(envBin)) {
    return resolve(envBin);
  }

  const argv1 = process.argv[1];
  if (argv1) {
    const resolvedArgv1 = resolve(argv1);
    if (isExistingFile(resolvedArgv1)) {
      const normalized = resolvedArgv1.replace(/\\/g, "/");
      if (normalized.endsWith("/pi-coding-agent/dist/bundle/cli.js") || normalized.endsWith("/pi-coding-agent/dist/cli.js")) {
        return resolvedArgv1;
      }
      if (normalized.endsWith("/pi-launcher.js")) {
        const installRoot = join(dirname(dirname(resolvedArgv1)), "install");
        const fromLauncher = resolveFromInstallRoot(installRoot);
        if (fromLauncher) return fromLauncher;
      }
    }
  }

  if (process.env.PI_MANAGED_INSTALL_ROOT) {
    const fromManagedEnv = resolveFromInstallRoot(process.env.PI_MANAGED_INSTALL_ROOT);
    if (fromManagedEnv) return fromManagedEnv;
  }

  const defaultInstallRoot = join(homedir(), ".pi", "agent", "install");
  const fromDefaultInstall = resolveFromInstallRoot(defaultInstallRoot);
  if (fromDefaultInstall) return fromDefaultInstall;

  try {
    const resolved = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    let dir = dirname(resolved);
    for (let i = 0; i < 5; i++) {
      const bin = resolveBinFromPackageDir(dir);
      if (bin) return bin;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}

  throw new Error(
    "Unable to locate @earendil-works/pi-coding-agent CLI entrypoint. Set PI_SWARM_PI_BIN or ensure Pi is installed under ~/.pi/agent/install.",
  );
}
