import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  BoardMessage,
  SwarmPlan,
  SwarmRoster,
  SwarmSummaryEntry,
  TranscriptStep,
} from "./types.ts";

export function getStorageRoot(override?: string): string {
  const raw = override?.trim() || process.env.PI_SWARM_STORAGE_ROOT?.trim();
  return raw || join(homedir(), ".pi", "agent", "swarms");
}

export function sanitizeSwarmId(swarmId: string): string {
  const cleaned = String(swarmId || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+|\.+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "swarm";
  }
  return cleaned.slice(0, 128);
}

export function getSwarmDir(swarmId: string, storageRoot?: string): string {
  return join(getStorageRoot(storageRoot), sanitizeSwarmId(swarmId));
}

export function formatBoardTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function ensureSwarmDirs(swarmDir: string): void {
  mkdirSync(swarmDir, { recursive: true });
  mkdirSync(join(swarmDir, "transcripts"), { recursive: true });
  mkdirSync(join(swarmDir, "sessions"), { recursive: true });
  mkdirSync(join(swarmDir, "artifacts"), { recursive: true });
}

export function ensureMemberDirs(
  swarmDir: string,
  memberName: string,
): {
  transcriptPath: string;
  sessionsDir: string;
  sessionFile: string;
  artifactDir: string;
} {
  ensureSwarmDirs(swarmDir);
  const safeName = sanitizeSwarmId(memberName);
  const sessionsDir = join(swarmDir, "sessions");
  const artifactDir = join(swarmDir, "artifacts", safeName);
  mkdirSync(artifactDir, { recursive: true });
  return {
    transcriptPath: join(swarmDir, "transcripts", `${safeName}.jsonl`),
    sessionsDir,
    sessionFile: join(sessionsDir, `${safeName}.jsonl`),
    artifactDir,
  };
}

export function atomicWriteFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, content, "utf-8");

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err: any) {
      lastErr = err;
      if (err?.code !== "EPERM" && err?.code !== "EACCES" && err?.code !== "EBUSY") {
        break;
      }
      // Brief synchronous spin on Windows if a poll reader briefly holds the file handle.
      const until = Date.now() + 8 * (attempt + 1);
      while (Date.now() < until) {
        // spin
      }
    }
  }

  try {
    writeFileSync(filePath, content, "utf-8");
  } catch (fallbackErr) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw lastErr || fallbackErr;
  }

  try {
    unlinkSync(tmpPath);
  } catch {}
}

export function readRoster(swarmDir: string): SwarmRoster {
  const path = join(swarmDir, "members.json");
  if (!existsSync(path)) {
    return { title: "", members: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (!raw || typeof raw !== "object") return { title: "", members: {} };
    return {
      title: typeof raw.title === "string" ? raw.title : "",
      members: raw.members && typeof raw.members === "object" && !Array.isArray(raw.members)
        ? raw.members
        : {},
    };
  } catch {
    return { title: "", members: {} };
  }
}

export function writeRoster(swarmDir: string, roster: SwarmRoster): void {
  atomicWriteFile(join(swarmDir, "members.json"), JSON.stringify(roster, null, 2) + "\n");
}

export function readBoard(swarmDir: string): BoardMessage[] {
  const path = join(swarmDir, "board.jsonl");
  if (!existsSync(path)) return [];
  try {
    const text = readFileSync(path, "utf-8");
    const out: BoardMessage[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") {
          out.push(parsed as BoardMessage);
        }
      } catch {
        // Ignore torn trailing line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function appendBoardMessage(
  swarmDir: string,
  msg: Omit<BoardMessage, "seq" | "time"> & { seq?: number; time?: string },
): BoardMessage {
  ensureSwarmDirs(swarmDir);
  const path = join(swarmDir, "board.jsonl");
  let seq = msg.seq;
  if (typeof seq !== "number" || !Number.isFinite(seq) || seq <= 0) {
    const existing = readBoard(swarmDir);
    const head = existing.length ? Number(existing[existing.length - 1].seq) || existing.length : 0;
    seq = head + 1;
  }
  const entry: BoardMessage = {
    seq,
    agent: msg.agent,
    text: msg.text,
    time: msg.time || formatBoardTime(),
    ...(msg.channel && msg.channel !== "main" ? { channel: msg.channel } : {}),
    ...(msg.control ? { control: msg.control } : {}),
  };
  appendFileSync(path, JSON.stringify(entry) + "\n", "utf-8");
  return entry;
}

export function readPlan(swarmDir: string): SwarmPlan | null {
  const path = join(swarmDir, "plan.json");
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as SwarmPlan) : null;
  } catch {
    return null;
  }
}

export function writePlan(swarmDir: string, plan: SwarmPlan): void {
  atomicWriteFile(join(swarmDir, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
}

export function readTranscriptSteps(transcriptPath: string): TranscriptStep[] {
  if (!existsSync(transcriptPath)) return [];
  try {
    const text = readFileSync(transcriptPath, "utf-8");
    const steps: TranscriptStep[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") {
          steps.push(parsed as TranscriptStep);
        }
      } catch {}
    }
    return steps;
  } catch {
    return [];
  }
}

export function getTranscriptStepCount(transcriptPath: string): number {
  const steps = readTranscriptSteps(transcriptPath);
  if (steps.length === 0) return 0;
  const last = steps[steps.length - 1];
  if (typeof last.step_index === "number" && Number.isFinite(last.step_index) && last.step_index >= 0) {
    return Math.max(steps.length, Math.floor(last.step_index) + 1);
  }
  return steps.length;
}

export function appendTranscriptStep(transcriptPath: string, step: TranscriptStep): void {
  mkdirSync(dirname(transcriptPath), { recursive: true });
  appendFileSync(transcriptPath, JSON.stringify(step) + "\n", "utf-8");
}

export function listSwarms(storageRoot?: string): SwarmSummaryEntry[] {
  const root = getStorageRoot(storageRoot);
  if (!existsSync(root)) return [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }

  const out: SwarmSummaryEntry[] = [];
  for (const id of names) {
    const dir = join(root, id);
    const membersPath = join(dir, "members.json");
    if (!existsSync(membersPath)) continue;
    try {
      const roster = readRoster(dir);
      const boardPath = join(dir, "board.jsonl");
      const boardMsgs = readBoard(dir);
      const head = boardMsgs.length ? Number(boardMsgs[boardMsgs.length - 1].seq) || boardMsgs.length : 0;
      const membersList = Object.values(roster.members);
      const activeCount = membersList.filter((m) => !m.killed).length;
      const membersStat = statSync(membersPath);
      const boardMtime = existsSync(boardPath) ? statSync(boardPath).mtimeMs : 0;
      out.push({
        id,
        title: roster.title || "",
        mtime: Math.max(membersStat.mtimeMs, boardMtime),
        dir,
        head,
        memberCount: membersList.length,
        activeCount,
      });
    } catch {}
  }

  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}
