/**
 * Swarm Board Web UI & Internal Hub RPC HTTP server for pi-swarm.
 *
 * Pure node:http server (zero external dependencies) serving:
 *   - 1:1 Antigravity Swarm Board static assets + /preload.js
 *   - Public read-only Board APIs (/api/swarm, /api/swarm/messages, /api/swarm/raw,
 *     /api/frame, /api/swarms, /api/worker)
 *   - Bearer-authenticated Internal Hub RPCs (/internal/health, /internal/swarm,
 *     /internal/post, /internal/read, /internal/wait)
 */
import { timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  activeAt,
  ALL,
  channelMentions,
  channelsAt,
  currentChannels,
  effectiveChannels,
  MAIN,
  memberView,
  visibleUnread,
  type ChannelInfo,
} from '../core/channels.mjs';
import {
  buildPinnedMessages,
  buildTailFields,
  computeDerivedBoard,
  findFirstUnreadSeq,
  narratorRefSeqs,
  NO_TRANSCRIPT,
  parsePositiveInt,
  prefixViewKey,
  readBoardCached,
  readTranscriptCached,
  sliceEarlierMessages,
  statOf,
  type DerivedBoard,
  type TranscriptSummary,
} from '../core/board_cache.mjs';
import type { SwarmHub } from '../core/hub.js';
import type { SwarmMemberRecord } from '../core/types.js';

export interface SwarmWebServerOptions {
  hub: SwarmHub;
  storageRoot: string;
  token: string;
  port?: number;
  host?: string;
}

interface RosterData {
  title: string;
  members: Record<string, SwarmMemberRecord>;
}

interface FrameEntry {
  path: string;
  seq: number;
  caption: string;
}

interface CachedFile {
  key: string;
  text: string;
}

interface ViewJsonCacheEntry {
  key: string;
  error: string;
  good: { json: Record<string, unknown>; mtime: number; refs: number[] } | null;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(__dirname, 'assets');

const STATIC_ROUTES: Record<string, readonly [file: string, contentType: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/preload.js': ['preload.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/hive.css': ['hive.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/hive.js': ['hive.js', 'application/javascript; charset=utf-8'],
  '/gif.js': ['gif.js', 'application/javascript; charset=utf-8'],
  '/narrator_bootstrap.js': ['narrator_bootstrap.js', 'text/plain; charset=utf-8'],
  '/logo.svg': ['logo.svg', 'image/svg+xml'],
};

// Pi session/swarm IDs (e.g. UUIDs, timestamps, or named IDs), excluding '.'/'..'.
const ID_RE = /^[A-Za-z0-9._-]{2,128}$/;
const NARRATOR_RE = /^narrator(?:-(\d+))?$/;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const VIEW_MAX_BYTES = 64 * 1024;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const MAX_POSTED_FRAMES = 24;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_FILE_ACTIONS = 64;
const VIEW_LISTS = ['attention', 'workstreams', 'milestones', 'risks'] as const;
const URL_HOSTS = ['docs.google.com'];

// Matches POSIX (/...) and Windows (C:/... or C:\...) screenshot paths.
const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?((?:\/|[a-zA-Z]:[/\\])[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/gim;
const FRAME_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const BOARD_ACTIVITY: Record<string, string> = {
  swarm_wait: 'Waiting for posts',
  read_board: 'Reading the board',
  post_message: 'Posting to the board',
};

function isValidId(id: string): boolean {
  return ID_RE.test(id) && id !== '.' && id !== '..';
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function roleOf(name: string, m: Partial<SwarmMemberRecord> | undefined): string {
  const r = typeof m?.role === 'string' ? m.role : '';
  if (r && r !== 'worker') return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ''));
  return match ? match[1] : r;
}

function isRoleWorker(name: string, m: Partial<SwarmMemberRecord> | undefined): boolean {
  const r = roleOf(name, m);
  return Boolean((r && r !== 'worker' && r !== 'coordinator') || ROLE_WORKER_RE.test(String(name ?? '')));
}

function unquote(v: unknown): string {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(s: unknown, maxLen = 96): string {
  const out = String(s || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function describeToolCall(tc: { name?: unknown; args?: Record<string, unknown> } | undefined): string {
  const name = typeof tc?.name === 'string' ? tc.name : '';
  if (!name) return '';
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const p = unquote(args.Path || args.AbsolutePath || args.TargetFile || args.path);
  if (p) {
    const verb = ({ read_file: 'Read', write_file: 'Write', edit_file: 'Edit', read: 'Read', write: 'Write', edit: 'Edit' } as Record<string, string>)[name];
    if (verb) {
      const seg = p.replace(/\\/g, '/').split('/').filter(Boolean).pop() || p;
      return `${verb} ${seg}`;
    }
  }
  if (name === 'code_search' && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  if (name === 'bash' && args.command) return oneLine(`Run ${unquote(args.command)}`);
  if (name === 'swarm' && args.action) return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`);
  return name;
}

function thinkingHeading(thinking: unknown): string {
  if (typeof thinking !== 'string') return '';
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return hs.length ? oneLine(hs[hs.length - 1][1]) : '';
}

function turnEnded(lines: string[]): boolean {
  const results: Array<{ status?: unknown }> = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(lines[i]) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (!step || typeof step !== 'object') return false;
    if (step.type === 'GENERIC') {
      results.unshift(step);
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return false;
    const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as Array<{ name?: unknown }>) : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => c?.name === 'swarm_wait');
    return wait >= 0 && results.length >= calls.length && results[wait]?.status === 'DONE';
  }
  return false;
}

function finalReply(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(lines[i]) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (!step || typeof step !== 'object') return null;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    return step.type === 'PLANNER_RESPONSE' && calls.length === 0 ? String(step.content || '') : null;
  }
  return null;
}

function replyQuestion(text: string): string {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t]*<details\b[\s\S]*?<\/details>/gim, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, ' ')
    .replace(/^[ \t]*#{1,6}\s+.*$/gm, ' ')
    .replace(/`([^`\n]*)`/g, (_, s: string) => s.replace(/\?/g, ''))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/"[^"\n]*"|“[^”\n]*”/g, ' ')
    .replace(/(^|[\s(])'([^'\n]*)'(?=[\s.,;:!?)]|$)/g, (_, pre: string, s: string) => `${pre}'${s.replace(/\?/g, '')}'`)
    .replace(/\*\*|__/g, '');
  const qs = plain
    .split(/\n+|(?<=[.!?])\s+/)
    .map((x) => x.replace(/^[\s*-]+/, '').trim())
    .filter((x) => /\?$/.test(x) && x.length > 3);
  return qs.length ? oneLine(qs[qs.length - 1], 200) : '';
}

function summarizeLines(lines: string[], totalLines: number, mtime: number, isPartial = false): TranscriptSummary | null {
  let steps = totalLines;
  let activity = '';
  let activityKind: '' | 'tool' | 'thinking' = '';
  let last: TranscriptSummary['last'] = null;
  let bounded = !isPartial;

  for (let i = lines.length - 1; i >= 0; i--) {
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(lines[i]) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    if (!last && typeof step.step_index === 'number' && Number.isFinite(step.step_index) && step.step_index >= 0) {
      steps = Math.max(steps, Math.floor(step.step_index) + 1 + (lines.length - 1 - i));
    }
    if (!last) {
      last = {
        type: String(step.type || ''),
        status: String(step.status || ''),
        error: typeof step.error === 'string' ? oneLine(step.error, 240) : '',
      };
    }
    if (step.type === 'USER_INPUT') {
      bounded = true;
      break;
    }
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as Array<{ name?: unknown; args?: Record<string, unknown> }>) : [];
    if (calls.some((tc) => tc?.name === 'swarm_wait')) {
      bounded = true;
      break;
    }
    const labeled = calls.filter((tc) => describeToolCall(tc)).pop();
    const label = labeled ? describeToolCall(labeled) : '';
    const heading = thinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = 'tool';
    } else if (heading) {
      activity = heading;
      activityKind = 'thinking';
    } else {
      continue;
    }
    bounded = true;
    break;
  }

  if (!bounded) return null;
  const idle = turnEnded(lines);
  const reply = finalReply(lines);
  const replied = reply !== null;
  const replyAsk = replied ? replyQuestion(reply) : '';
  return { steps, activity, activityKind, last, idle, replied, replyAsk, mtime };
}

function statusOf(m: Partial<SwarmMemberRecord>, tr: TranscriptSummary | null): 'killed' | 'waiting' | 'working' {
  if (m.killed) return 'killed';
  if (typeof tr?.idle === 'boolean') return tr.idle ? 'waiting' : 'working';
  if (m.wake_mode === 'mentions' || m.wake_mode === 'anything') return 'waiting';
  return 'working';
}

function boardTimeMs(t: unknown): number | null {
  const ms = t ? Date.parse(String(t).replace(' ', 'T')) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function narratorRank(name: string, m: Partial<SwarmMemberRecord> | undefined): number {
  if (roleOf(name, m) !== 'narrator') return -1;
  const match = NARRATOR_RE.exec(name) || /-(\d+)$/.exec(name);
  return match?.[1] ? Number(match[1]) : 1;
}

function pickNarrator(roster: RosterData): string | null {
  let live: { name: string; rank: number } | null = null;
  let dead: { name: string; rank: number } | null = null;
  for (const [name, m] of Object.entries(roster.members)) {
    if (!m || typeof m !== 'object') continue;
    const rank = narratorRank(name, m);
    if (rank < 0) continue;
    if (m.killed) {
      if (!dead || rank > dead.rank) dead = { name, rank };
    } else if (!live || rank > live.rank) {
      live = { name, rank };
    }
  }
  return (live || dead)?.name || null;
}

function stepFailure(tr: TranscriptSummary | null, now: number): { kind: 'quota' | 'error'; text: string } | null {
  const last = tr?.last;
  if (!last) return null;
  const modelError = last.type === 'ERROR_MESSAGE';
  const settledToolError = last.status === 'ERROR' && now - (tr.mtime || 0) >= STEP_ERROR_SETTLE_MS;
  if (!modelError && !settledToolError) return null;
  const text = last.error || (modelError ? 'model error' : 'step failed');
  return { kind: QUOTA_RE.test(text) ? 'quota' : 'error', text };
}

function narratorStateOf(m: { killed: boolean; failure: { kind: string } | null; status: string } | null): string {
  if (!m) return 'absent';
  if (m.killed) return 'killed';
  if (m.failure) return 'paused';
  return m.status === 'waiting' ? 'waiting' : 'working';
}

function parseRoster(text: string): RosterData | null {
  try {
    const r = JSON.parse(text) as { title?: unknown; members?: unknown };
    if (!r || typeof r !== 'object') return null;
    return {
      title: typeof r.title === 'string' ? r.title : '',
      members: r.members && typeof r.members === 'object' && !Array.isArray(r.members)
        ? (r.members as Record<string, SwarmMemberRecord>)
        : {},
    };
  } catch {
    return null;
  }
}

const rosterNames = (roster: RosterData): string[] =>
  Object.keys(roster.members).filter((n) => roster.members[n] && typeof roster.members[n] === 'object');

const memberNamed = (roster: RosterData | null, conv: string): string | null =>
  Object.entries(roster?.members || {}).find(([, m]) => m?.conversation_id === conv)?.[0] || null;

function appendPostedFrames(out: Map<string, FrameEntry>, roster: RosterData, msgs: Array<{ agent?: string; seq?: number; text?: string }>): void {
  for (const m of msgs) {
    const who = m.agent ? roster.members?.[m.agent] : undefined;
    if (!who || who.role === 'coordinator' || isRoleWorker(m.agent || '', who)) continue;
    for (const g of String(m.text ?? '').matchAll(SHOT_RE)) {
      out.delete(g[1]);
      out.set(g[1], { path: g[1], seq: Number(m.seq) || 0, caption: String(g[2] || '').slice(0, 80) });
    }
  }
}

function postedFrames(roster: RosterData, msgs: Array<{ agent?: string; seq?: number; text?: string }>): FrameEntry[] {
  const out = new Map<string, FrameEntry>();
  appendPostedFrames(out, roster, msgs);
  return [...out.values()].slice(-MAX_POSTED_FRAMES);
}

// Cross-platform (Windows + POSIX) canonical file check restricted to rootReal.
function canonicalFile(target: string, rootReal: string): string | null {
  if (!target || target.length > 4096) return null;
  if (/[%\0]/.test(target)) return null;
  if (!isAbsolute(target) && !/^(?:\/|[a-zA-Z]:[/\\])/.test(target)) return null;
  if (target.split(/[/\\]/).some((seg) => seg === '.' || seg === '..')) return null;
  try {
    const real = realpathSync(target);
    const rel = relative(rootReal, real);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function channelAddressees(
  roster: RosterData,
  names: string[],
  msgs: Array<{ seq?: number; text?: string; control?: unknown }>,
  channels: ChannelInfo[],
) {
  if (!channels.length || !msgs.some((m) => String(m.text ?? '').includes('@#'))) return null;
  const active = activeAt(channels, msgs);
  const sets = new Map(
    names.map((n) => {
      const m = roster.members[n];
      const role = typeof m?.role === 'string' ? m.role : '';
      const current = currentChannels(n, Array.isArray(m?.channels) ? m.channels : null, msgs);
      return [n, channelsAt(n, current, msgs).map((set) => effectiveChannels(role, set, n))];
    }),
  );
  return (i: number, text: string) => {
    const chans = channelMentions(text).filter((c) => c !== MAIN && active[i]?.(c));
    if (!chans.length) return null;
    const members = names.filter((n) => {
      const set = sets.get(n)?.[i] || [];
      return set.includes(ALL) || chans.some((c) => set.includes(c));
    });
    return { channels: chans, members };
  };
}

function parseSessionSteps(sessionText: string): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = [];
  let idx = 0;
  for (const line of sessionText.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') continue;
    const msg = entry.message as Record<string, unknown>;
    const role = String(msg.role || '');
    const contentArr = Array.isArray(msg.content) ? msg.content : [];
    if (role === 'user') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : contentArr
            .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'))
            .map((b) => String(b.text || ''))
            .join('\n');
      steps.push({ type: 'USER_INPUT', content: text, step_index: idx++ });
    } else if (role === 'assistant') {
      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      for (const b of contentArr) {
        if (!b || typeof b !== 'object') continue;
        const block = b as Record<string, unknown>;
        if (block.type === 'thinking' && typeof block.thinking === 'string') {
          thinkingParts.push(block.thinking);
        } else if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'toolCall') {
          toolCalls.push({
            name: String(block.name || ''),
            args: block.arguments && typeof block.arguments === 'object'
              ? (block.arguments as Record<string, unknown>)
              : {},
          });
        }
      }
      if (msg.stopReason === 'error' && msg.errorMessage) {
        steps.push({ type: 'ERROR_MESSAGE', error: String(msg.errorMessage), step_index: idx++ });
      } else {
        steps.push({
          type: 'PLANNER_RESPONSE',
          thinking: thinkingParts.join('\n'),
          tool_calls: toolCalls,
          content: textParts.join('\n'),
          step_index: idx++,
        });
      }
    } else if (role === 'toolResult') {
      const isErr = Boolean(msg.isError);
      const summary = contentArr
        .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'))
        .map((b) => String(b.text || ''))
        .join('\n')
        .slice(0, 240);
      steps.push({
        type: 'GENERIC',
        tool: String(msg.toolName || ''),
        status: isErr ? 'ERROR' : 'DONE',
        summary,
        step_index: idx++,
      });
    }
  }
  return steps;
}

export class SwarmWebServer {
  private readonly hub: SwarmHub;
  private readonly storageRoot: string;
  private readonly token: string;
  private readonly host: string;
  private readonly port: number;

  private server: Server | null = null;
  private url = '';
  private readonly fileCache = new Map<string, CachedFile>();
  private readonly viewJsonCache = new Map<string, ViewJsonCacheEntry>();
  private readonly staticAssets = new Map<string, { body: Buffer; contentType: string }>();

  constructor(opts: SwarmWebServerOptions) {
    this.hub = opts.hub;
    this.storageRoot = opts.storageRoot;
    this.token = opts.token;
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port ?? 0;
  }

  getUrl(): string {
    return this.url;
  }

  async start(): Promise<{ url: string; port: number }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo | null;
      return { url: this.url, port: addr?.port || this.port };
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    const addr = server.address() as AddressInfo;
    const boundHost = addr.address === '::' || addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
    this.url = `http://${boundHost}:${addr.port}`;
    this.hub.setBoardUrl?.(this.url);
    return { url: this.url, port: addr.port };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.url = '';
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private readCached(path: string, maxBytes = Infinity): { text: string | null; tooLarge?: boolean; mtime: number; size: number; ino: number } {
    const s = statOf(path);
    if (s.size < 0) {
      this.fileCache.delete(path);
      return { text: null, ...s };
    }
    if (s.size > maxBytes) {
      this.fileCache.delete(path);
      return { text: null, tooLarge: true, ...s };
    }
    const key = `${s.mtime}:${s.size}:${s.ino}`;
    const hit = this.fileCache.get(path);
    if (hit && hit.key === key) {
      this.fileCache.delete(path);
      this.fileCache.set(path, hit);
      return { text: hit.text, ...s };
    }
    let text: string | null = null;
    try {
      text = readFileSync(path, 'utf-8');
    } catch {
      return { text: null, ...s };
    }
    this.fileCache.delete(path);
    this.fileCache.set(path, { key, text });
    if (this.fileCache.size > 512) {
      const oldest = this.fileCache.keys().next().value;
      if (oldest !== undefined) this.fileCache.delete(oldest);
    }
    return { text, ...s };
  }

  private swarmDir(id: string): string {
    return join(this.storageRoot, id);
  }

  private rosterAt(id: string): RosterData | null {
    const { text } = this.readCached(join(this.swarmDir(id), 'members.json'));
    return text == null ? null : parseRoster(text);
  }

  private listSwarmIds(): string[] {
    return safeReaddir(this.storageRoot).filter(
      (id) => isValidId(id) && existsSync(join(this.swarmDir(id), 'members.json')),
    );
  }

  private resolve(conv: string): { swarm: string | null; member: string | null } {
    if (!conv || !isValidId(conv)) return { swarm: null, member: null };
    if (existsSync(join(this.swarmDir(conv), 'members.json'))) {
      return { swarm: conv, member: memberNamed(this.rosterAt(conv), conv) };
    }
    const activeId = this.hub.getSwarmId?.();
    if (activeId && isValidId(activeId) && existsSync(join(this.swarmDir(activeId), 'members.json'))) {
      const m = memberNamed(this.rosterAt(activeId), conv);
      if (m) return { swarm: activeId, member: m };
    }
    for (const id of this.listSwarmIds()) {
      if (id === activeId) continue;
      const m = memberNamed(this.rosterAt(id), conv);
      if (m) return { swarm: id, member: m };
    }
    return { swarm: null, member: null };
  }

  private transcriptFileFor(swarmId: string, name: string, m: SwarmMemberRecord): string | null {
    const dir = this.swarmDir(swarmId);
    const byName = join(dir, 'transcripts', `${name}.jsonl`);
    if (existsSync(byName)) return byName;
    if (m.conversation_id && isValidId(m.conversation_id)) {
      const byConv = join(dir, 'transcripts', `${m.conversation_id}.jsonl`);
      if (existsSync(byConv)) return byConv;
    }
    return null;
  }

  private summarizeTranscript(swarmId: string, name: string, m: SwarmMemberRecord) {
    const path = this.transcriptFileFor(swarmId, name, m);
    if (!path) return NO_TRANSCRIPT;
    return readTranscriptCached(path, summarizeLines);
  }

  private parseViewJson(id: string, f: { text: string | null; tooLarge?: boolean; mtime: number; size: number; ino: number }) {
    if (f.size < 0) {
      this.viewJsonCache.delete(id);
      return { json: null, mtime: 0, error: '', refs: [] as number[] };
    }
    const key = `${f.mtime}:${f.size}:${f.ino}`;
    let c = this.viewJsonCache.get(id);
    if (!c || c.key !== key) {
      let parsed: Record<string, unknown> | null = null;
      let error = '';
      if (f.tooLarge) {
        error = 'too_large';
      } else {
        try {
          const v = JSON.parse(f.text ?? '');
          if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v as Record<string, unknown>;
          else error = 'invalid';
        } catch {
          error = 'invalid';
        }
      }
      const good = parsed
        ? { json: parsed, mtime: f.mtime, refs: narratorRefSeqs(parsed.attention) }
        : c?.good || null;
      c = { key, error, good };
      this.viewJsonCache.set(id, c);
    }
    return { json: c.good?.json || null, mtime: c.good?.mtime || 0, error: c.error, refs: c.good?.refs || [] };
  }

  private readView(id: string, dir: string, narratorName: string | null) {
    let vdir = dir;
    let source = 'swarm';
    let jf = this.readCached(join(dir, 'view.json'), VIEW_MAX_BYTES);
    if (jf.size < 0 && narratorName) {
      const alt = join(dir, 'artifacts', narratorName);
      const altJson = this.readCached(join(alt, 'view.json'), VIEW_MAX_BYTES);
      if (altJson.size >= 0) {
        vdir = alt;
        source = 'narrator';
        jf = altJson;
      }
    }
    const hf = this.readCached(join(vdir, 'view.html'), VIEW_MAX_BYTES);
    const { json, mtime, error, refs } = this.parseViewJson(id, jf);
    let htmlError = '';
    if (hf.tooLarge) htmlError = 'too_large';
    else if (hf.size >= 0 && !hf.text?.trim()) htmlError = 'empty';
    return {
      etag: `${vdir}|${jf.mtime}:${jf.size}:${jf.ino}|${hf.mtime}:${hf.size}:${hf.ino}`,
      refs,
      view: {
        exists: jf.size >= 0 || hf.size >= 0,
        dir: vdir,
        source,
        json,
        jsonMtime: mtime,
        jsonError: error,
        html: htmlError ? null : hf.text,
        htmlKey: hf.size < 0 ? '' : `${vdir}|${hf.mtime}:${hf.size}`,
        htmlMtime: hf.size < 0 ? 0 : hf.mtime,
        htmlError,
      },
      rawJson: jf.text || '',
    };
  }

  private allowedFilesOf(json: Record<string, unknown> | null): Record<string, string> {
    const out: Record<string, string> = {};
    if (!json) return out;
    let rootReal: string;
    try {
      rootReal = realpathSync(this.storageRoot);
    } catch {
      return out;
    }
    let seen = 0;
    for (const listName of VIEW_LISTS) {
      const items = json[listName];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const actions = item && typeof item === 'object' ? (item as { actions?: unknown }).actions : null;
        if (!Array.isArray(actions)) continue;
        for (const a of actions) {
          if (!a || typeof a !== 'object') continue;
          const act = a as { type?: unknown; target?: unknown };
          if (act.type !== 'file' || typeof act.target !== 'string' || Object.hasOwn(out, act.target)) continue;
          if (++seen > MAX_FILE_ACTIONS) return out;
          const real = canonicalFile(act.target, rootReal);
          if (real) out[act.target] = pathToFileURL(real).href;
        }
      }
    }
    return out;
  }

  private derivedBoard(id: string): DerivedBoard {
    const dir = this.swarmDir(id);
    const membersFile = this.readCached(join(dir, 'members.json'));
    const board = readBoardCached(join(dir, 'board.jsonl'));
    const roster = parseRoster(membersFile.text || '') || { title: '', members: {} };
    const names = rosterNames(roster);
    return computeDerivedBoard(
      `${this.storageRoot}\0${id}\0f`,
      `${board.mtime}:${board.size}:${board.ino}`,
      board.epoch,
      roster,
      names,
      board.msgs,
      null,
      {
        roleOf,
        isRoleWorker,
        boardTimeMs,
        channelAddressees,
        appendPostedFrames,
        maxPostedFrames: MAX_POSTED_FRAMES,
      },
    );
  }

  private buildSnapshot(id: string) {
    const dir = this.swarmDir(id);
    const membersFile = this.readCached(join(dir, 'members.json'));
    const board = readBoardCached(join(dir, 'board.jsonl'));
    const roster = parseRoster(membersFile.text || '') || { title: '', members: {} };
    const msgs = board.msgs;
    const title = roster.title;
    const head = msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;
    const names = rosterNames(roster);

    const transcripts = new Map(names.map((n) => [n, this.summarizeTranscript(id, n, roster.members[n])]));
    const trKeys = names.map((n) => `${n}:${transcripts.get(n)?.key || '-'}`).join(',');
    const narratorName = pickNarrator(roster);
    const vf = this.readView(id, dir, narratorName);

    const derived = computeDerivedBoard(
      `${this.storageRoot}\0${id}\0f`,
      `${board.mtime}:${board.size}:${board.ino}`,
      board.epoch,
      roster,
      names,
      msgs,
      null,
      {
        roleOf,
        isRoleWorker,
        boardTimeMs,
        channelAddressees,
        appendPostedFrames,
        maxPostedFrames: MAX_POSTED_FRAMES,
      },
    );

    const { messages, posts, edgeList, channels, posted, rosterToken, summary } = derived;

    const pf = this.readCached(join(dir, 'plan.json'), VIEW_MAX_BYTES);
    let plan: Record<string, unknown> | null = null;
    if (pf.size >= 0 && !pf.tooLarge) {
      try {
        const v = JSON.parse(pf.text ?? '');
        if (v && typeof v === 'object' && !Array.isArray(v)) plan = v as Record<string, unknown>;
      } catch {}
    }

    const allowedFiles = this.allowedFilesOf(vf.view.json);
    const now = Date.now();
    const failures = new Map(names.map((n) => [n, stepFailure(transcripts.get(n)?.summary ?? null, now)]));
    const stuckKeys = names
      .map((n) => {
        const f = failures.get(n);
        const mt = transcripts.get(n)?.summary?.mtime || 0;
        return `${f ? f.kind : ''}${mt && now - mt > STUCK_MS ? 's' : ''}`;
      })
      .join(',');

    const sourceKey = `${membersFile.mtime}:${membersFile.size}:${membersFile.ino}|${board.mtime}:${board.size}:${board.ino}:${board.epoch}`;
    const etag = `${sourceKey}|${title}|${trKeys}|${vf.etag}|${pf.mtime}:${pf.size}:${pf.ino}|${Object.keys(allowedFiles).join('\0')}|${stuckKeys}`;

    const members = names.map((name) => {
      const m = roster.members[name];
      const last = Number(m.last_read_seq) || 0;
      const tr = transcripts.get(name)?.summary ?? null;
      const role = roleOf(name, m);
      let unread = Math.max(0, head - last);
      let chanFields: { channels?: string[] } = {};
      if (channels.length) {
        const storedRole = typeof m.role === 'string' ? m.role : '';
        const current = currentChannels(name, Array.isArray(m.channels) ? m.channels : null, msgs);
        unread = visibleUnread(name, storedRole, current, msgs, last, channels);
        chanFields = { channels: effectiveChannels(storedRole, current, name).filter((c) => typeof c === 'string') };
      }
      return {
        name,
        conversation_id: m.conversation_id || '',
        model: m.model || '',
        role,
        wake_mode: m.wake_mode || '',
        status: statusOf(m, tr),
        wait_since: Number(m.wait_since) || 0,
        last_read_seq: last,
        unread,
        last_nudged_seq: Number(m.last_nudged_seq) || 0,
        last_park_blocked_seq: Number(m.last_park_blocked_seq) || 0,
        killed: !!m.killed,
        steps: tr?.steps || 0,
        activity: tr?.activity || '',
        activityKind: tr?.activityKind || '',
        replied: !!tr?.replied,
        replyAsk: tr?.replyAsk || '',
        narrator: narratorRank(name, m) >= 0,
        roleWorker: isRoleWorker(name, m),
        failure: failures.get(name) || null,
        transcriptMtime: tr?.mtime || 0,
        ...(typeof m.workspace_mode === 'string' && m.workspace_mode ? { workspace_mode: m.workspace_mode } : {}),
        ...(typeof m.workspace === 'string' && m.workspace ? { workspace: m.workspace } : {}),
        ...(posts.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null }),
        ...chanFields,
      };
    });

    members.sort(
      (a, b) => (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name),
    );

    const nm = narratorName ? members.find((m) => m.name === narratorName) || null : null;
    const narratorState = narratorStateOf(nm);

    const systemAttention = [];
    for (const m of members) {
      if (m.killed || m.narrator || m.roleWorker) continue;
      if (m.failure) {
        systemAttention.push({
          id: `sys-${m.name}-${m.failure.kind}`,
          kind: m.failure.kind,
          member: m.name,
          conversation_id: m.conversation_id,
          text: `${m.name}: last step failed (${m.failure.kind === 'quota' ? 'quota' : 'error'})`,
          detail: m.failure.text,
        });
      } else if (m.status === 'working' && m.transcriptMtime && now - m.transcriptMtime > STUCK_MS) {
        systemAttention.push({
          id: `sys-${m.name}-stuck`,
          kind: 'stuck',
          member: m.name,
          conversation_id: m.conversation_id,
          text: `${m.name}: no progress, and not waiting on the board`,
          detail: '',
          since: m.transcriptMtime,
        });
      }
    }

    return {
      id,
      title,
      dir,
      etag,
      head,
      members,
      messages,
      ...(channels.length ? { channels } : {}),
      edges: edgeList,
      narrator: nm
        ? {
            name: nm.name,
            conversation_id: nm.conversation_id,
            state: narratorState,
            reason: nm.failure?.kind || '',
            detail: nm.failure?.text || '',
            last_read_seq: nm.last_read_seq,
            transcriptMtime: nm.transcriptMtime,
          }
        : null,
      narratorState,
      view: vf.view,
      ...(plan ? { plan } : {}),
      ...(posted.length ? { frames: posted } : {}),
      builtinOverview: true,
      graphTab: true,
      rawTab: true,
      allowedFiles,
      urlHosts: URL_HOSTS,
      systemAttention,
      _rosterKey: rosterToken,
      _summary: summary,
      _viewRefs: vf.refs,
    };
  }

  private readRawFiles(id: string) {
    const dir = this.swarmDir(id);
    const roster = this.rosterAt(id);
    const narratorName = roster ? pickNarrator(roster) : null;
    const view = this.readView(id, dir, narratorName).rawJson;
    let board = '';
    try {
      board = readFileSync(join(dir, 'board.jsonl'), 'utf-8');
    } catch {}
    return {
      members: this.readCached(join(dir, 'members.json')).text || '',
      board,
      view,
    };
  }

  private unseenBy(snap: ReturnType<SwarmWebServer['buildSnapshot']>, member: string | null) {
    const me = member && snap.channels ? snap.members.find((m) => m.name === member) : null;
    if (!me) return {};
    const { visible } = memberView(me.name, me.role, me.channels ?? null, snap.messages, snap.channels ?? []);
    return { unseen: snap.messages.filter((_, i) => !visible[i]).map((m) => m.seq) };
  }

  private handleGetSwarm(url: URL) {
    const rawConv = url.searchParams.get('conversationId');
    const conv = rawConv ? rawConv : (this.hub.getSwarmId?.() || '');
    if (!conv || !isValidId(conv)) {
      return { conversationId: conv || null, swarm: null, member: null };
    }
    const { swarm, member } = this.resolve(conv);
    if (!swarm) return { conversationId: conv, swarm: null, member: null };

    const snap = this.buildSnapshot(swarm);
    const { _rosterKey, _summary, _viewRefs, ...publicSnap } = snap;
    const etag = `${swarm}|${member || ''}|${snap.etag}`;
    const reqEtag = url.searchParams.get('etag') || '';
    if (reqEtag && reqEtag === etag) {
      return { conversationId: conv, swarm, member, unchanged: true, etag };
    }

    const omitRawParam = url.searchParams.get('omitRaw');
    const omitRaw = omitRawParam === '1' || omitRawParam === 'true';
    const tailCount = parsePositiveInt(url.searchParams.get('tail') || '');
    const unseenObj = this.unseenBy(snap, member);

    const base = {
      conversationId: conv,
      swarm,
      member,
      ...publicSnap,
      ...(omitRaw ? {} : { raw: this.readRawFiles(swarm) }),
      ...unseenObj,
      etag,
    };

    const sinceParam = url.searchParams.get('since');
    const knownParam = url.searchParams.get('known');
    const hasCursor = sinceParam !== null && sinceParam !== '' && knownParam !== null && knownParam !== '';
    if (!hasCursor && !omitRaw && !tailCount) return base;

    const since = Number(sinceParam);
    const known = Number(knownParam);
    const reqRosterKey = url.searchParams.get('rosterKey') || '';
    const prefixOk =
      hasCursor &&
      Boolean(reqRosterKey) &&
      reqRosterKey === _rosterKey &&
      Number.isInteger(since) &&
      Number.isInteger(known) &&
      since >= 0 &&
      known >= 0 &&
      ((known === 0 && since === 0 && snap.messages.length === 0) ||
        (known > 0 && known <= snap.messages.length && snap.messages[known - 1]?.seq === since));

    const appendTail = prefixOk ? snap.messages.slice(known) : null;
    const canDelta = Boolean(appendTail) && !appendTail!.some((m) => m.control);
    const prefixLen = canDelta ? known : snap.messages.length;
    const endOffset = tailCount > 0 && prefixLen > tailCount ? prefixLen - tailCount : 0;
    const isTailed = endOffset > 0;
    const viewKey = isTailed ? prefixViewKey(snap, endOffset) : '';
    const tailFields = !canDelta && isTailed ? buildTailFields(snap, tailCount) : null;
    const reqViewKey = url.searchParams.get('viewKey') ?? '';
    const deltaPins =
      canDelta && isTailed && reqViewKey !== viewKey
        ? { pinnedMessages: buildPinnedMessages(snap, endOffset) }
        : null;
    const firstUnread = isTailed ? findFirstUnreadSeq(snap, member, unseenObj.unseen, endOffset) : 0;

    return {
      ...base,
      rosterKey: _rosterKey,
      ...(viewKey ? { viewKey } : {}),
      ...(firstUnread > 0 ? { firstUnreadSeq: firstUnread } : {}),
      ...(canDelta ? { messages: appendTail, delta: true, since, ...deltaPins } : tailFields || {}),
    };
  }

  private handleGetSwarmMessages(url: URL) {
    const rawConv = url.searchParams.get('conversationId');
    const conv = rawConv ? rawConv : (this.hub.getSwarmId?.() || '');
    if (!conv || !isValidId(conv)) return { conversationId: conv || null, swarm: null, messages: [] };
    const { swarm } = this.resolve(conv);
    if (!swarm) return { conversationId: conv, swarm: null, messages: [] };
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) query[k] = v;
    return { conversationId: conv, swarm, ...sliceEarlierMessages(this.derivedBoard(swarm), query) };
  }

  private handleGetSwarmRaw(url: URL) {
    const rawConv = url.searchParams.get('conversationId');
    const conv = rawConv ? rawConv : (this.hub.getSwarmId?.() || '');
    if (!conv || !isValidId(conv)) return { conversationId: conv || null, swarm: null, raw: null };
    const { swarm } = this.resolve(conv);
    if (!swarm) return { conversationId: conv, swarm: null, raw: null };
    return { conversationId: conv, swarm, raw: this.readRawFiles(swarm) };
  }

  private handleGetFrame(url: URL, res: ServerResponse): boolean {
    const notFound = () => {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return true;
    };
    const rawConv = url.searchParams.get('conversationId');
    const conv = rawConv ? rawConv : (this.hub.getSwarmId?.() || '');
    const target = url.searchParams.get('path') || '';
    if (!conv || !isValidId(conv) || !target) return notFound();
    const { swarm } = this.resolve(conv);
    if (!swarm) return notFound();

    const dir = this.swarmDir(swarm);
    const roster = this.rosterAt(swarm);
    const narratorName = roster ? pickNarrator(roster) : null;
    const view = this.readView(swarm, dir, narratorName).view?.json;
    const rawFrames = view?.reel && typeof view.reel === 'object' ? (view.reel as { frames?: unknown }).frames : null;
    const frames = Array.isArray(rawFrames) ? (rawFrames as Array<{ path?: string }>) : [];
    const allowed = this.allowedFilesOf(view);
    const listed =
      frames.some((f) => f && f.path === target) ||
      Object.hasOwn(allowed, target) ||
      (!frames.length &&
        postedFrames(roster || { title: '', members: {} }, readBoardCached(join(dir, 'board.jsonl')).msgs).some(
          (f) => f.path === target,
        ));
    if (!listed) return notFound();

    const ext = (target.match(/\.[a-z]+$/i)?.[0] || '').toLowerCase();
    const contentType = FRAME_EXT[ext];
    if (!contentType) return notFound();

    let rootReal: string;
    try {
      rootReal = realpathSync(this.storageRoot);
    } catch {
      return notFound();
    }
    const real = canonicalFile(target, rootReal);
    if (!real) return notFound();

    try {
      if (statSync(real).size > MAX_FRAME_BYTES) return notFound();
      const bytes = readFileSync(real);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=3600',
      });
      res.end(bytes);
      return true;
    } catch {
      return notFound();
    }
  }

  private handleGetSwarms() {
    const activeId = this.hub.getSwarmId?.() || null;
    const swarms = this.listSwarmIds()
      .map((id) => {
        const dir = this.swarmDir(id);
        const roster = this.rosterAt(id) || { title: '', members: {} };
        const names = rosterNames(roster);
        const mStat = statOf(join(dir, 'members.json'));
        const bStat = statOf(join(dir, 'board.jsonl'));
        const updatedAt = Math.max(mStat.mtime, bStat.mtime, 0);
        const activeCount = names.filter((n) => !roster.members[n]?.killed).length;
        const board = readBoardCached(join(dir, 'board.jsonl'));
        const head = board.msgs.length ? Number(board.msgs[board.msgs.length - 1].seq) || board.msgs.length : 0;
        return {
          id,
          title: roster.title || '',
          memberCount: names.length,
          activeCount,
          head,
          updatedAt,
          active: id === activeId,
        };
      })
      .sort((a, b) => (a.active === b.active ? b.updatedAt - a.updatedAt : a.active ? -1 : 1));
    return { active: activeId, swarms };
  }

  private handleGetWorker(url: URL): { status: number; body: Record<string, unknown> } {
    const convId = url.searchParams.get('conversationId') || '';
    const reqName = url.searchParams.get('name') || '';
    const reqSwarm = url.searchParams.get('swarmId') || '';

    let swarmId: string | null = null;
    if (reqSwarm && isValidId(reqSwarm) && existsSync(join(this.swarmDir(reqSwarm), 'members.json'))) {
      swarmId = reqSwarm;
    } else if (convId && isValidId(convId)) {
      swarmId = this.resolve(convId).swarm;
    } else {
      const activeId = this.hub.getSwarmId?.() || '';
      if (activeId && isValidId(activeId)) swarmId = activeId;
    }
    if (!swarmId) return { status: 404, body: { ok: false, error: 'swarm not found', steps: [] } };

    const roster = this.rosterAt(swarmId);
    if (!roster) return { status: 404, body: { ok: false, error: 'roster not found', steps: [] } };

    let memberName = '';
    if (reqName && Object.hasOwn(roster.members, reqName)) {
      memberName = reqName;
    } else if (convId) {
      memberName = memberNamed(roster, convId) || (convId === swarmId && Object.hasOwn(roster.members, 'coordinator') ? 'coordinator' : '');
    }
    if (!memberName || !roster.members[memberName]) {
      return { status: 404, body: { ok: false, error: 'worker not found', steps: [] } };
    }

    const m = roster.members[memberName];
    const dir = this.swarmDir(swarmId);
    const tPath = this.transcriptFileFor(swarmId, memberName, m);
    let steps: Array<Record<string, unknown>> = [];
    if (tPath) {
      try {
        const raw = readFileSync(tPath, 'utf-8');
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object') steps.push(parsed as Record<string, unknown>);
          } catch {}
        }
      } catch {}
    }

    if (steps.length === 0) {
      const sessionCandidates = [
        m.session_file || '',
        join(dir, 'sessions', `${memberName}.jsonl`),
      ].filter(Boolean);
      for (const sp of sessionCandidates) {
        if (!existsSync(sp)) continue;
        try {
          steps = parseSessionSteps(readFileSync(sp, 'utf-8'));
          if (steps.length > 0) break;
        } catch {}
      }
    }

    const tr = this.summarizeTranscript(swarmId, memberName, m).summary;
    const memberSummary = {
      name: memberName,
      conversation_id: m.conversation_id || '',
      role: roleOf(memberName, m),
      model: m.model || '',
      wake_mode: m.wake_mode || '',
      status: statusOf(m, tr),
      killed: !!m.killed,
      workspace_mode: m.workspace_mode || '',
      workspace: m.workspace || '',
      channels: Array.isArray(m.channels) ? m.channels : null,
      steps: tr?.steps || steps.length,
      activity: tr?.activity || '',
    };

    return {
      status: 200,
      body: {
        ok: true,
        swarm: swarmId,
        name: memberName,
        conversationId: m.conversation_id || convId,
        member: memberSummary,
        steps,
      },
    };
  }

  private isAuthorized(req: IncomingMessage): boolean {
    if (!this.token) return true;
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return false;
    const provided = header.slice('Bearer '.length);
    const a = Buffer.from(provided, 'utf-8');
    const b = Buffer.from(this.token, 'utf-8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) throw new Error('request body too large');
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf-8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON body must be an object');
    }
    return parsed as Record<string, unknown>;
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;

      if (pathname.startsWith('/internal/')) {
        if (!this.isAuthorized(req)) {
          this.sendJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }
        if (pathname === '/internal/health') {
          if (req.method !== 'GET') {
            this.sendJson(res, 405, { ok: false, error: 'method not allowed' });
            return;
          }
          this.sendJson(res, 200, { ok: true, swarmId: this.hub.getSwarmId?.() || null });
          return;
        }
        if (req.method !== 'POST') {
          this.sendJson(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        let body: Record<string, unknown>;
        try {
          body = await this.readJsonBody(req);
        } catch (err) {
          this.sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'invalid JSON' });
          return;
        }
        const caller = typeof body.caller === 'string' ? body.caller : '';
        if (pathname === '/internal/swarm') {
          const result = await this.hub.handleSwarmAction(caller, body as never);
          this.sendJson(res, 200, result);
          return;
        }
        if (pathname === '/internal/post') {
          const text = typeof body.text === 'string' ? body.text : '';
          const channel = typeof body.channel === 'string' ? body.channel : undefined;
          const result = await this.hub.postMessage(caller, text, channel);
          this.sendJson(res, 200, result);
          return;
        }
        if (pathname === '/internal/read') {
          const result = await this.hub.readBoard(caller, body as never);
          this.sendJson(res, 200, result);
          return;
        }
        if (pathname === '/internal/wait') {
          const result = await this.hub.waitBoard(caller, body as never);
          this.sendJson(res, 200, result);
          return;
        }
        this.sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      }

      if (req.method !== 'GET') {
        this.sendJson(res, 405, { error: 'method not allowed' });
        return;
      }

      const staticSpec = STATIC_ROUTES[pathname];
      if (staticSpec) {
        let cached = this.staticAssets.get(pathname);
        if (!cached) {
          const filePath = join(ASSETS_DIR, staticSpec[0]);
          cached = { body: readFileSync(filePath), contentType: staticSpec[1] };
          this.staticAssets.set(pathname, cached);
        }
        res.writeHead(200, { 'Content-Type': cached.contentType, 'Cache-Control': 'no-cache' });
        res.end(cached.body);
        return;
      }

      if (pathname === '/api/swarm') {
        this.sendJson(res, 200, this.handleGetSwarm(url));
        return;
      }
      if (pathname === '/api/swarm/messages') {
        this.sendJson(res, 200, this.handleGetSwarmMessages(url));
        return;
      }
      if (pathname === '/api/swarm/raw') {
        this.sendJson(res, 200, this.handleGetSwarmRaw(url));
        return;
      }
      if (pathname === '/api/frame') {
        this.handleGetFrame(url, res);
        return;
      }
      if (pathname === '/api/swarms') {
        this.sendJson(res, 200, this.handleGetSwarms());
        return;
      }
      if (pathname === '/api/worker') {
        const result = this.handleGetWorker(url);
        this.sendJson(res, result.status, result.body);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      if (!res.headersSent) {
        this.sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      } else {
        res.end();
      }
    }
  }
}
