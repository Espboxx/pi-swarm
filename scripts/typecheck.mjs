import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const localTsconfigPath = join(root, 'tsconfig.local.json');

function resolvePiNodeModules() {
  const localPiPkg = join(root, 'node_modules', '@earendil-works', 'pi-coding-agent');
  if (existsSync(localPiPkg)) {
    return join(root, 'node_modules');
  }

  const installRoot =
    process.env.PI_MANAGED_INSTALL_ROOT?.trim() ||
    join(homedir(), '.pi', 'agent', 'install');
  const currentVersionFile = join(installRoot, 'current-version');
  if (existsSync(currentVersionFile)) {
    const version = readFileSync(currentVersionFile, 'utf-8').trim();
    if (version && version !== '.' && version !== '..') {
      const candidate = join(installRoot, 'releases', version, 'node_modules');
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function resolveTscBin() {
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const local = join(root, 'node_modules', '.bin', `tsc${ext}`);
  if (existsSync(local)) return local;
  return `tsc${ext}`;
}

const piModules = resolvePiNodeModules();
const tscJs = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

try {
  const args = ['--noEmit'];
  if (piModules) {
    const posixModules = piModules.replace(/\\/g, '/');
    const localConfig = {
      extends: './tsconfig.json',
      compilerOptions: {
        typeRoots: [
          `${posixModules}/@types`,
          './node_modules/@types',
        ],
        paths: {
          '@earendil-works/pi-ai': [`${posixModules}/@earendil-works/pi-ai/dist/index.d.ts`],
          '@earendil-works/pi-ai/*': [`${posixModules}/@earendil-works/pi-ai/dist/*`],
          '@earendil-works/pi-agent-core': [`${posixModules}/@earendil-works/pi-agent-core/dist/index.d.ts`],
          '@earendil-works/pi-coding-agent': [`${posixModules}/@earendil-works/pi-coding-agent/dist/index.d.ts`],
          '@earendil-works/pi-tui': [`${posixModules}/@earendil-works/pi-tui/dist/index.d.ts`],
          typebox: [`${posixModules}/typebox/build/index.d.mts`],
          'typebox/*': [`${posixModules}/typebox/build/*/index.d.mts`],
        },
      },
    };
    writeFileSync(localTsconfigPath, JSON.stringify(localConfig, null, 2), 'utf-8');
    args.unshift('-p', localTsconfigPath);
  }

  const res = existsSync(tscJs)
    ? spawnSync(process.execPath, [tscJs, ...args], { cwd: root, stdio: 'inherit' })
    : spawnSync(resolveTscBin(), args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });

  if (res.error) {
    console.error(res.error);
    process.exitCode = 1;
  } else {
    process.exitCode = res.status ?? 1;
  }
} finally {
  if (existsSync(localTsconfigPath)) {
    rmSync(localTsconfigPath, { force: true });
  }
}
