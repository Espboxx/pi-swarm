import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { sanitizeSwarmId } from "./storage.ts";
import type { WorkspaceMode } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface PreparedWorkspace {
  mode: WorkspaceMode;
  workspace: string;
  repoRoot?: string;
  branchName?: string;
  cleanupNeeded: boolean;
}

async function runGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function resolveGitRoot(cwd: string): Promise<string> {
  try {
    const { stdout } = await runGit(["rev-parse", "--show-toplevel"], cwd);
    const root = stdout.trim();
    if (!root) throw new Error("empty git root");
    return resolve(root);
  } catch {
    throw new Error(`Workspace mode requires a git repository (cwd: ${cwd})`);
  }
}

function safeBranchSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "worker";
}

function isManagedWorkspacePath(workspace: string, baseCwd: string): boolean {
  const absWs = resolve(workspace);
  const absBase = resolve(baseCwd);
  if (absWs === absBase) return false;
  return /[\\/]workspaces[\\/]/.test(absWs);
}

export async function prepareWorkspace(
  mode: WorkspaceMode,
  baseCwd: string,
  swarmDir: string,
  memberName: string,
): Promise<PreparedWorkspace> {
  if (!mode || mode === "inherit") {
    return {
      mode: "inherit",
      workspace: resolve(baseCwd),
      cleanupNeeded: false,
    };
  }

  const repoRoot = await resolveGitRoot(baseCwd);
  const workspacesRoot = join(swarmDir, "workspaces");
  mkdirSync(workspacesRoot, { recursive: true });

  const safeMember = sanitizeSwarmId(memberName);
  const targetDir = join(workspacesRoot, safeMember);
  const swarmTag = safeBranchSegment(basename(swarmDir)).slice(0, 24);
  const branchName = `pi-swarm/${swarmTag}/${safeBranchSegment(memberName)}-${Date.now().toString(36)}`;

  if (mode === "share") {
    if (existsSync(targetDir)) {
      try {
        await runGit(["worktree", "remove", "--force", targetDir], repoRoot);
      } catch {}
      rmSync(targetDir, { recursive: true, force: true });
    }
    try {
      await runGit(["worktree", "prune"], repoRoot);
    } catch {}

    await runGit(["worktree", "add", "-b", branchName, targetDir, "HEAD"], repoRoot);
    return {
      mode: "share",
      workspace: targetDir,
      repoRoot,
      branchName,
      cleanupNeeded: true,
    };
  }

  if (mode === "branch") {
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    await runGit(["clone", "--local", repoRoot, targetDir], workspacesRoot);
    try {
      await runGit(["checkout", "-b", branchName], targetDir);
    } catch {}
    return {
      mode: "branch",
      workspace: targetDir,
      repoRoot,
      branchName,
      cleanupNeeded: true,
    };
  }

  throw new Error(`Unsupported workspace mode: ${String(mode)}`);
}

export async function cleanupWorkspace(
  mode: WorkspaceMode | undefined,
  workspace: string | undefined,
  baseCwd: string,
): Promise<void> {
  if (!mode || mode === "inherit" || !workspace) return;
  if (!isManagedWorkspacePath(workspace, baseCwd)) return;

  if (mode === "share") {
    try {
      const repoRoot = await resolveGitRoot(baseCwd);
      await runGit(["worktree", "remove", "--force", workspace], repoRoot);
      await runGit(["worktree", "prune"], repoRoot);
    } catch {}
  }

  if (existsSync(workspace)) {
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {}
  }
}
