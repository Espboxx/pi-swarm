import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  activeAt,
  ALL,
  channelOf,
  channelRegistry,
  controlOf,
  effectiveChannels,
  MAIN,
  memberView,
  mentionsIn,
  seesIn,
  visibleUnread,
} from "./channels.mjs";
import { resolvePackageRoot } from "./pi-launch.ts";
import {
  appendBoardMessage,
  appendTranscriptStep,
  ensureMemberDirs,
  ensureSwarmDirs,
  formatBoardTime,
  getStorageRoot,
  getSwarmDir,
  getTranscriptStepCount,
  readBoard,
  readRoster,
  writeRoster,
} from "./storage.ts";
import type {
  BoardMessage,
  ChannelRecord,
  MemberRole,
  MemberState,
  MemberStatusInfo,
  PostMessageResult,
  ReadBoardOpts,
  ReadBoardResult,
  SwarmActionParams,
  SwarmActionResult,
  SwarmMemberRecord,
  SwarmModelInfo,
  SwarmRoster,
  SwarmSnapshotMemberSummary,
  SwarmSnapshotSummary,
  TranscriptStep,
  WaitBoardOpts,
  WaitBoardResult,
  WorkspaceMode,
} from "./types.ts";
import { normalizeHubOrigin } from "./hub-url.ts";
import { WorkerManager } from "./worker-manager.ts";
import { cleanupWorkspace, prepareWorkspace } from "./workspace.ts";

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_CHANNELS = new Set(["main", "all", "here"]);
const RESERVED_WORKERS = new Set(["all", "coordinator"]);
const DEFAULT_MONITOR_INTERVAL_MS = 3 * 60 * 1000;
const DONE_POST_RE = /(?:^|\s)\[done\]/i;

export interface SwarmHubOptions {
  swarmId: string;
  cwd: string;
  storageRoot?: string;
  token: string;
  packageRoot?: string;
  coordinatorModel?: string;
  coordinatorProvider?: string;
  coordinatorThinkingLevel?: string;
  coordinatorSessionFile?: string;
  disableSpawn?: boolean;
  monitorIntervalMs?: number;
  listModels?: () => Promise<SwarmModelInfo[]> | SwarmModelInfo[];
  onWakeCoordinator?: (
    wakeText: string,
    messages: BoardMessage[],
    reason: string,
  ) => void | Promise<void>;
  onSwitchCoordinatorModel?: (provider: string, modelId: string) => Promise<void> | void;
  onStateChange?: () => void;
}

function inferRole(name: string): MemberRole {
  if (name === "coordinator") return "coordinator";
  if (name === "narrator" || /^narrator-\d+$/.test(name)) return "narrator";
  if (name === "monitor" || /^monitor-\d+$/.test(name)) return "monitor";
  return "worker";
}

function isValidWorkerName(name: string): boolean {
  if (!WORKER_NAME_RE.test(name)) return false;
  if (RESERVED_WORKERS.has(name) || name.startsWith("coordinator-")) return false;
  return true;
}

function formatModelLabel(provider?: string, model?: string): string {
  if (provider && model && !model.includes("/")) return `${provider}/${model}`;
  return model || provider || "";
}

function parseModelSpec(
  spec: string,
  models: SwarmModelInfo[],
  fallbackProvider?: string,
): { provider: string; modelId: string } | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const provider = trimmed.slice(0, slashIdx);
    const modelId = trimmed.slice(slashIdx + 1);
    const exact = models.find(
      (m) =>
        m.provider.toLowerCase() === provider.toLowerCase() &&
        m.id.toLowerCase() === modelId.toLowerCase(),
    );
    if (exact) return { provider: exact.provider, modelId: exact.id };
    return { provider, modelId };
  }
  const byId = models.find((m) => m.id.toLowerCase() === trimmed.toLowerCase());
  if (byId) return { provider: byId.provider, modelId: byId.id };
  const byName = models.find(
    (m) =>
      m.name?.toLowerCase() === trimmed.toLowerCase() ||
      m.displayName?.toLowerCase() === trimmed.toLowerCase(),
  );
  if (byName) return { provider: byName.provider, modelId: byName.id };
  const partial = models.find((m) => m.id.toLowerCase().includes(trimmed.toLowerCase()));
  if (partial) return { provider: partial.provider, modelId: partial.id };
  if (fallbackProvider) return { provider: fallbackProvider, modelId: trimmed };
  return null;
}

export class SwarmHub {
  private readonly opts: SwarmHubOptions;
  private readonly storageRoot: string;
  private readonly swarmId: string;
  private readonly swarmDir: string;
  private readonly packageRoot: string;
  private readonly workerManager: WorkerManager;
  private readonly listeners = new Set<() => void>();
  private readonly preExistingMembers = new Set<string>();
  private readonly coordinatorTranscriptPath: string;
  private coordinatorNextStep: number;
  private coordinatorWorking = false;
  private boardUrl = "";
  private hubUrl = "";
  private roster: SwarmRoster;
  private board: BoardMessage[];
  private headSeq: number;
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;

  constructor(opts: SwarmHubOptions) {
    this.opts = opts;
    this.storageRoot = getStorageRoot(opts.storageRoot);
    this.swarmId = opts.swarmId;
    this.swarmDir = getSwarmDir(opts.swarmId, this.storageRoot);
    this.packageRoot = opts.packageRoot || resolvePackageRoot();

    ensureSwarmDirs(this.swarmDir);
    const coordDirs = ensureMemberDirs(this.swarmDir, "coordinator");
    this.coordinatorTranscriptPath = coordDirs.transcriptPath;
    this.coordinatorNextStep = getTranscriptStepCount(this.coordinatorTranscriptPath);

    this.board = readBoard(this.swarmDir);
    this.headSeq = this.board.length ? Number(this.board[this.board.length - 1].seq) || this.board.length : 0;

    this.roster = readRoster(this.swarmDir);
    for (const name of Object.keys(this.roster.members)) {
      if (name !== "coordinator") {
        this.preExistingMembers.add(name);
      }
    }

    if (!this.roster.members.coordinator) {
      this.roster.members.coordinator = {
        conversation_id: opts.swarmId,
        model: formatModelLabel(opts.coordinatorProvider, opts.coordinatorModel),
        ...(opts.coordinatorProvider ? { provider: opts.coordinatorProvider } : {}),
        ...(opts.coordinatorThinkingLevel ? { thinking_level: opts.coordinatorThinkingLevel } : {}),
        role: "coordinator",
        wake_mode: "working",
        wait_since: 0,
        last_read_seq: this.headSeq,
        last_nudged_seq: 0,
        last_park_blocked_seq: 0,
        killed: false,
        workspace_mode: "inherit",
        workspace: opts.cwd,
        channels: null,
        ...(opts.coordinatorSessionFile ? { session_file: opts.coordinatorSessionFile } : {}),
      };
      this.saveRoster();
    } else {
      const coord = this.roster.members.coordinator;
      let changed = false;
      if (opts.coordinatorModel && !coord.model) {
        coord.model = formatModelLabel(opts.coordinatorProvider, opts.coordinatorModel);
        changed = true;
      }
      if (opts.coordinatorProvider && !coord.provider) {
        coord.provider = opts.coordinatorProvider;
        changed = true;
      }
      if (opts.coordinatorSessionFile && coord.session_file !== opts.coordinatorSessionFile) {
        coord.session_file = opts.coordinatorSessionFile;
        changed = true;
      }
      if (changed) this.saveRoster();
    }

    this.workerManager = new WorkerManager({
      onWorkerIdle: (name) => {
        const m = this.roster.members[name];
        if (m && !m.killed && m.wake_mode === "working") {
          m.wake_mode = "";
          this.saveRoster();
        }
        this.emitStateChange();
      },
      onWorkerExit: (name) => {
        const m = this.roster.members[name];
        if (m && !m.killed && m.wake_mode === "working") {
          m.wake_mode = "";
          this.saveRoster();
        }
        this.emitStateChange();
      },
      onSessionResolved: (name, sessionFile) => {
        const m = this.roster.members[name];
        if (m && m.session_file !== sessionFile) {
          m.session_file = sessionFile;
          this.saveRoster();
        }
      },
      onTranscriptUpdate: () => {
        this.emitStateChange();
      },
    });

    if (opts.onStateChange) {
      this.listeners.add(opts.onStateChange);
    }

    this.ensureMonitorTimer();
  }

  setHubUrl(url: string): void {
    this.hubUrl = normalizeHubOrigin(url);
  }

  getHubUrl(): string {
    if (this.hubUrl) return this.hubUrl;
    return normalizeHubOrigin(this.boardUrl);
  }

  setBoardUrl(url: string): void {
    this.boardUrl = url;
    if (!this.hubUrl && url) {
      this.hubUrl = normalizeHubOrigin(url);
    }
    this.emitStateChange();
  }

  getBoardUrl(): string {
    return this.boardUrl;
  }

  getSwarmId(): string {
    return this.swarmId;
  }

  getSwarmDir(): string {
    return this.swarmDir;
  }

  getStorageRoot(): string {
    return this.storageRoot;
  }

  getToken(): string {
    return this.opts.token;
  }

  getRoster(): SwarmRoster {
    return structuredClone(this.roster);
  }

  onStateChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitStateChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {}
    }
  }

  private saveRoster(): void {
    writeRoster(this.swarmDir, this.roster);
  }

  setCoordinatorWorking(working: boolean): void {
    this.coordinatorWorking = working;
    const coord = this.roster.members.coordinator;
    if (coord) {
      if (working) {
        coord.wake_mode = "working";
      } else if (coord.wake_mode === "working") {
        coord.wake_mode = "";
      }
      this.saveRoster();
    }
    this.emitStateChange();
  }

  recordCoordinatorStep(step: Omit<TranscriptStep, "step_index"> & { step_index?: number }): void {
    const stepIndex = typeof step.step_index === "number"
      ? step.step_index
      : this.coordinatorNextStep++;
    this.coordinatorNextStep = Math.max(this.coordinatorNextStep, stepIndex + 1);
    appendTranscriptStep(this.coordinatorTranscriptPath, {
      ...step,
      step_index: stepIndex,
      timestamp: step.timestamp || new Date().toISOString(),
    });
    this.emitStateChange();
  }

  private getStateOf(name: string, m: SwarmMemberRecord): MemberState {
    if (m.killed) return "killed";
    if (name === "coordinator") {
      return this.coordinatorWorking || m.wake_mode === "working" ? "working" : "waiting";
    }
    if (this.opts.disableSpawn) {
      return m.wake_mode === "working" ? "working" : "waiting";
    }
    if (this.workerManager.isWorkerAlive(name)) {
      return this.workerManager.isWorkerWorking(name) || m.wake_mode === "working"
        ? "working"
        : "waiting";
    }
    if (this.preExistingMembers.has(name) || this.workerManager.hasWorker(name)) {
      return "stopped";
    }
    if (m.session_file && existsSync(m.session_file)) {
      return "stopped";
    }
    return "stopped";
  }

  private buildStatusMap(): Record<string, MemberStatusInfo> {
    const channels = channelRegistry(this.board);
    const postsByAgent = new Map<string, { seq: number; time: string }>();
    for (const msg of this.board) {
      if (controlOf(msg)) continue;
      postsByAgent.set(msg.agent, { seq: msg.seq, time: msg.time });
    }

    const out: Record<string, MemberStatusInfo> = {};
    for (const [name, m] of Object.entries(this.roster.members)) {
      const role = m.role || inferRole(name);
      const unread = channels.length > 0
        ? visibleUnread(name, role, m.channels ?? null, this.board, m.last_read_seq, channels)
        : this.board.filter(
            (msg) => !controlOf(msg) && msg.seq > m.last_read_seq && msg.agent !== name,
          ).length;
      const lastPost = postsByAgent.get(name);
      const effChans = channels.length > 0 ? effectiveChannels(role, m.channels ?? null, name) : undefined;
      out[name] = {
        role,
        state: this.getStateOf(name, m),
        conversation_id: m.conversation_id,
        model: m.model,
        ...(m.provider ? { provider: m.provider } : {}),
        wake_mode: m.wake_mode,
        wait_since: m.wait_since,
        last_read_seq: m.last_read_seq,
        ...(lastPost ? { last_post_seq: lastPost.seq, last_post_time: lastPost.time } : {}),
        unread,
        killed: m.killed,
        ...(m.workspace_mode ? { workspace_mode: m.workspace_mode } : {}),
        ...(m.workspace ? { workspace: m.workspace } : {}),
        ...(effChans ? { channels: effChans } : {}),
        ...(m.added_by ? { added_by: m.added_by } : {}),
      };
    }
    return out;
  }

  getSnapshotSummary(): SwarmSnapshotSummary {
    const statusMap = this.buildStatusMap();
    const members: SwarmSnapshotMemberSummary[] = Object.entries(statusMap)
      .map(([name, info]) => ({
        name,
        role: info.role,
        state: info.state,
        model: info.model,
        ...(info.provider ? { provider: info.provider } : {}),
        unread: info.unread,
        killed: info.killed,
        ...(info.workspace_mode ? { workspace_mode: info.workspace_mode } : {}),
        ...(info.workspace ? { workspace: info.workspace } : {}),
        ...(info.channels ? { channels: info.channels } : {}),
      }))
      .sort((a, b) => (a.role === "coordinator" ? 0 : 1) - (b.role === "coordinator" ? 0 : 1) || a.name.localeCompare(b.name));

    let latestPost: BoardMessage | null = null;
    for (let i = this.board.length - 1; i >= 0; i--) {
      if (!controlOf(this.board[i])) {
        latestPost = this.board[i];
        break;
      }
    }

    return {
      swarmId: this.swarmId,
      title: this.roster.title,
      boardUrl: this.boardUrl,
      head: this.headSeq,
      members,
      latestPost,
    };
  }

  private appendControl(agent: string, control: BoardMessage["control"], text: string): BoardMessage {
    const msg = appendBoardMessage(this.swarmDir, {
      seq: ++this.headSeq,
      agent,
      text,
      time: formatBoardTime(),
      control,
    });
    this.board.push(msg);
    return msg;
  }

  private async ensureWorkerRunning(name: string, m: SwarmMemberRecord, forkFromSessionFile?: string): Promise<void> {
    if (this.opts.disableSpawn) return;
    const dirs = ensureMemberDirs(this.swarmDir, name);
    const workspace = m.workspace || this.opts.cwd;
    const [providerFromModel, modelId] = m.model.includes("/")
      ? [m.model.slice(0, m.model.indexOf("/")), m.model.slice(m.model.indexOf("/") + 1)]
      : [m.provider, m.model];

    const effChans = effectiveChannels(m.role || inferRole(name), m.channels ?? null, name);
    const workerChannels = effChans.includes(ALL)
      ? [ALL]
      : [MAIN, ...effChans.filter((c) => c !== MAIN)];

    this.preExistingMembers.delete(name);
    await this.workerManager.spawnOrEnsureWorker({
      name,
      conversationId: m.conversation_id,
      cwd: workspace,
      swarmId: this.swarmId,
      swarmDir: this.swarmDir,
      storageRoot: this.storageRoot,
      hubUrl: this.getHubUrl(),
      token: this.opts.token,
      artifactDir: dirs.artifactDir,
      sessionsDir: dirs.sessionsDir,
      transcriptPath: dirs.transcriptPath,
      packageRoot: this.packageRoot,
      sessionFile: m.session_file,
      forkFromSessionFile,
      provider: m.provider || providerFromModel || undefined,
      model: modelId || undefined,
      thinkingLevel: m.thinking_level,
      channels: workerChannels,
    });
  }

  private async deliverWorkerWake(
    name: string,
    m: SwarmMemberRecord,
    prompt: string,
    streamingBehavior: "steer" | "followUp" = "followUp",
  ): Promise<void> {
    if (this.opts.disableSpawn) return;
    await this.ensureWorkerRunning(name, m);
    await this.workerManager.sendPrompt(name, prompt, streamingBehavior);
  }

  private ensureMonitorTimer(): void {
    const hasLiveMonitor = Object.entries(this.roster.members).some(
      ([name, m]) => !m.killed && (m.role === "monitor" || inferRole(name) === "monitor"),
    );
    if (!hasLiveMonitor) {
      if (this.monitorTimer) {
        clearInterval(this.monitorTimer);
        this.monitorTimer = null;
      }
      return;
    }
    if (this.monitorTimer || this.shuttingDown) return;

    const intervalMs = this.opts.monitorIntervalMs ?? DEFAULT_MONITOR_INTERVAL_MS;
    this.monitorTimer = setInterval(() => {
      void this.tickMonitor();
    }, intervalMs);
    this.monitorTimer.unref();
  }

  private async tickMonitor(): Promise<void> {
    if (this.shuttingDown) return;
    // Stop alerting once coordinator posted [done] without @mentions, or no workers remain.
    const liveEntries = Object.entries(this.roster.members).filter(([, m]) => !m.killed);
    const liveMonitors = liveEntries.filter(
      ([name, m]) => m.role === "monitor" || inferRole(name) === "monitor",
    );
    if (liveMonitors.length === 0) {
      this.ensureMonitorTimer();
      return;
    }

    const nonObserverLive = liveEntries.filter(
      ([name, m]) =>
        name !== "coordinator" &&
        m.role !== "monitor" &&
        m.role !== "narrator" &&
        inferRole(name) === "worker",
    );
    if (nonObserverLive.length === 0) return;

    for (let i = this.board.length - 1; i >= 0; i--) {
      const msg = this.board[i];
      if (controlOf(msg)) continue;
      if (msg.agent === "coordinator" && DONE_POST_RE.test(msg.text) && !msg.text.includes("@")) {
        return;
      }
      break;
    }

    for (const [name, m] of liveMonitors) {
      if (m.wake_mode === "mentions" || m.wake_mode === "anything") {
        m.wake_mode = "working";
        this.saveRoster();
        this.emitStateChange();
        await this.deliverWorkerWake(
          name,
          m,
          "[monitor] tick: check the swarm for a stall",
        ).catch(() => {});
      }
    }
  }

  async handleSwarmAction(caller: string, params: SwarmActionParams): Promise<SwarmActionResult> {
    const actor = caller || "coordinator";
    const callerRecord = this.roster.members[actor];
    if (!callerRecord) {
      return { ok: false, error: `Unknown caller "${actor}"` };
    }
    if (callerRecord.killed) {
      return { ok: false, error: `Caller "${actor}" has been killed` };
    }

    switch (params.action) {
      case "status":
        return this.actionStatus();
      case "models":
        return this.actionModels(Boolean(params.all));
      case "title":
        return this.actionTitle(actor, params.title);
      case "channel":
        return this.actionChannel(actor, params);
      case "add":
        return this.actionAdd(actor, params);
      case "model":
        return this.actionModel(actor, params);
      case "kill":
        return this.actionKill(actor, params);
      default:
        return { ok: false, error: `Unknown swarm action "${String((params as any).action)}"` };
    }
  }

  private actionStatus(): SwarmActionResult {
    const channels = channelRegistry(this.board);
    return {
      ok: true,
      result: {
        swarm_id: this.swarmId,
        title: this.roster.title,
        head: this.headSeq,
        open_board: this.boardUrl,
        board_url: this.boardUrl,
        members: this.buildStatusMap(),
        ...(channels.length > 0 ? { channels } : {}),
      },
    };
  }

  private async actionModels(showAll: boolean): Promise<SwarmActionResult> {
    const coord = this.roster.members.coordinator;
    const rawModels = (await this.opts.listModels?.()) || [];
    const models = showAll
      ? rawModels
      : rawModels.filter((m) => m.scoped !== false || m.current);
    const list = models.length > 0 ? models : rawModels;
    return {
      ok: true,
      result: {
        current: coord?.model || "",
        models: list,
      },
    };
  }

  private actionTitle(caller: string, title?: string): SwarmActionResult {
    if (caller !== "coordinator") {
      return { ok: false, error: "Only the coordinator may change the swarm title" };
    }
    const clean = typeof title === "string" ? title.trim() : "";
    if (!clean) {
      return { ok: false, error: "title is required" };
    }
    this.roster.title = clean.slice(0, 160);
    this.saveRoster();
    this.emitStateChange();
    return {
      ok: true,
      result: { title: this.roster.title, open_board: this.boardUrl },
    };
  }

  private actionChannel(caller: string, params: SwarmActionParams): SwarmActionResult {
    const op = params.op;
    if (!op) return { ok: false, error: "channel action requires op" };

    const registry = channelRegistry(this.board);
    const byName = new Map(registry.map((c) => [c.name, c]));

    if (op === "list") {
      const channels = registry.map((c) => {
        const subscribers = Object.entries(this.roster.members)
          .filter(([, m]) => !m.killed && Array.isArray(m.channels) && m.channels.includes(c.name))
          .map(([n]) => n);
        return { ...c, subscribers, subscriber_count: subscribers.length };
      });
      return { ok: true, result: { channels } };
    }

    const chName = typeof params.channel === "string" ? params.channel.trim().toLowerCase() : "";
    if (!chName || !CHANNEL_NAME_RE.test(chName) || RESERVED_CHANNELS.has(chName)) {
      return {
        ok: false,
        error: `Invalid channel name "${params.channel || ""}" (lowercase a-z, 0-9, '-', 1-24 chars; 'main', 'all', 'here' reserved)`,
      };
    }

    if (op === "create") {
      if (byName.has(chName)) {
        return { ok: false, error: `Channel "#${chName}" already exists` };
      }
      const topic = typeof params.topic === "string" ? params.topic.trim() : "";
      const msg = this.appendControl(
        caller,
        { op: "create", channel: chName, ...(topic ? { topic } : {}) },
        `Created channel #${chName}${topic ? `: ${topic}` : ""}`,
      );
      this.emitStateChange();
      return {
        ok: true,
        result: { seq: msg.seq, channel: chName, topic },
      };
    }

    const existing = byName.get(chName);
    if (!existing) {
      return { ok: false, error: `Channel "#${chName}" does not exist` };
    }

    if (op === "archive") {
      if (existing.archived) {
        return { ok: false, error: `Channel "#${chName}" is already archived` };
      }
      const msg = this.appendControl(
        caller,
        { op: "archive", channel: chName },
        `Archived channel #${chName}`,
      );
      this.emitStateChange();
      return { ok: true, result: { seq: msg.seq, channel: chName, archived: true } };
    }

    if (op === "subscribe" || op === "unsubscribe") {
      const targetName = typeof params.name === "string" && params.name.trim()
        ? params.name.trim()
        : caller;
      const target = this.roster.members[targetName];
      if (!target || target.killed) {
        return { ok: false, error: `Active member "${targetName}" not found` };
      }
      if (caller !== "coordinator" && targetName !== caller && target.added_by !== caller) {
        return { ok: false, error: `Permission denied: "${caller}" cannot change channels for "${targetName}"` };
      }
      if (op === "subscribe" && existing.archived) {
        return { ok: false, error: `Cannot subscribe to archived channel "#${chName}"` };
      }

      const prevSet = Array.isArray(target.channels) ? [...target.channels] : null;
      let nextSet: string[] | null;
      if (op === "subscribe") {
        const base = prevSet ?? [];
        if (base.includes(ALL) || base.includes(chName)) {
          nextSet = prevSet;
        } else {
          nextSet = [...base, chName];
        }
      } else {
        if (!prevSet) {
          nextSet = prevSet;
        } else {
          const filtered = prevSet.filter((c) => c !== chName);
          nextSet = filtered.length > 0 ? filtered : null;
        }
      }

      target.channels = nextSet;
      this.saveRoster();
      const msg = this.appendControl(
        caller,
        {
          op,
          channel: chName,
          members: [targetName],
          prev: { [targetName]: prevSet },
          next: { [targetName]: nextSet },
        },
        `${targetName} ${op === "subscribe" ? "joined" : "left"} #${chName}`,
      );
      this.emitStateChange();
      return {
        ok: true,
        result: { seq: msg.seq, channel: chName, member: targetName, channels: nextSet },
      };
    }

    return { ok: false, error: `Unknown channel op "${String(op)}"` };
  }

  private async actionAdd(caller: string, params: SwarmActionParams): Promise<SwarmActionResult> {
    const baseName = typeof params.name === "string" ? params.name.trim() : "";
    const brief = typeof params.brief === "string" ? params.brief.trim() : "";
    if (!baseName) return { ok: false, error: "name is required" };
    if (!brief) return { ok: false, error: "brief is required" };

    const tasks = Array.isArray(params.tasks)
      ? params.tasks.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const copyCount = tasks.length > 0 ? tasks.length : (typeof params.n === "number" && params.n > 1 ? Math.floor(params.n) : 1);
    const isGroup = tasks.length > 0 || (typeof params.n === "number" && params.n > 1);

    const targets: Array<{ name: string; slice?: string }> = [];
    if (isGroup) {
      for (let i = 1; i <= copyCount; i++) {
        targets.push({ name: `${baseName}-${i}`, slice: tasks[i - 1] });
      }
    } else {
      targets.push({ name: baseName });
    }

    for (const t of targets) {
      if (!isValidWorkerName(t.name)) {
        return {
          ok: false,
          error: `Invalid worker name "${t.name}": use 1-24 chars of lowercase a-z, 0-9, '-', '_' starting with letter/digit (not 'all' or 'coordinator')`,
        };
      }
      if (this.roster.members[t.name]) {
        return {
          ok: false,
          error: `Member "${t.name}" already exists${this.roster.members[t.name].killed ? " (killed names cannot be reused)" : ""}`,
        };
      }
    }

    // Resolve channels
    const registry = channelRegistry(this.board);
    const regMap = new Map(registry.map((c) => [c.name, c]));
    let memberChannels: string[] | null = null;
    if (Array.isArray(params.channels)) {
      const cleaned = params.channels.map((c) => String(c).trim().toLowerCase()).filter(Boolean);
      for (const ch of cleaned) {
        if (ch === MAIN || ch === ALL) continue;
        const entry = regMap.get(ch);
        if (!entry) return { ok: false, error: `Unknown channel "#${ch}"` };
        if (entry.archived) return { ok: false, error: `Channel "#${ch}" is archived` };
      }
      const filtered = cleaned.filter((c) => c !== MAIN);
      memberChannels = filtered.length > 0 ? filtered : null;
    } else if (caller !== "coordinator") {
      const adder = this.roster.members[caller];
      if (Array.isArray(adder?.channels) && adder.channels.length > 0) {
        memberChannels = [...adder.channels];
      }
    }

    // Resolve model
    const coord = this.roster.members.coordinator;
    const callerRec = this.roster.members[caller];
    let resolvedProvider = callerRec?.provider || coord?.provider || this.opts.coordinatorProvider || "";
    let resolvedModel = callerRec?.model || coord?.model || this.opts.coordinatorModel || "";
    if (typeof params.model === "string" && params.model.trim()) {
      const available = (await this.opts.listModels?.()) || [];
      const parsed = parseModelSpec(params.model, available, resolvedProvider || undefined);
      if (!parsed) {
        return { ok: false, error: `Model "${params.model}" not found` };
      }
      resolvedProvider = parsed.provider;
      resolvedModel = formatModelLabel(parsed.provider, parsed.modelId);
    }

    // Resolve fork source session file
    let forkSessionFile: string | undefined;
    if (typeof params.fork === "string" && params.fork.trim()) {
      const forkTarget = params.fork.trim();
      const srcMember = this.roster.members[forkTarget];
      if (!srcMember) {
        return { ok: false, error: `Cannot fork: member "${forkTarget}" not found` };
      }
      const candidate = srcMember.session_file || (forkTarget === "coordinator" ? this.opts.coordinatorSessionFile : undefined);
      if (!candidate || !existsSync(candidate)) {
        return { ok: false, error: `Cannot fork "${forkTarget}": no persisted session file found` };
      }
      forkSessionFile = candidate;
    }

    const workspaceMode: WorkspaceMode = params.workspace || "inherit";
    if (!["inherit", "share", "branch"].includes(workspaceMode)) {
      return { ok: false, error: `Invalid workspace mode "${String(workspaceMode)}"` };
    }

    // First post briefs and prepare workspaces
    const postChannel = memberChannels && memberChannels.length > 0 && memberChannels[0] !== ALL
      ? memberChannels[0]
      : MAIN;

    const prepared: Array<{
      name: string;
      slice?: string;
      briefSeq: number;
      workerBrief: string;
      record: SwarmMemberRecord;
    }> = [];

    for (const target of targets) {
      const role = inferRole(target.name);
      const ws = await prepareWorkspace(workspaceMode, this.opts.cwd, this.swarmDir, target.name);
      const workerBrief = target.slice
        ? `${brief}\n\nYour assigned slice: ${target.slice}`
        : brief;
      const boardText = `@${target.name} ${workerBrief}`;
      const boardMsg = appendBoardMessage(this.swarmDir, {
        seq: ++this.headSeq,
        agent: caller,
        text: boardText,
        time: formatBoardTime(),
        ...(postChannel !== MAIN ? { channel: postChannel } : {}),
      });
      this.board.push(boardMsg);

      const dirs = ensureMemberDirs(this.swarmDir, target.name);
      const convId = `${this.swarmId}-${target.name}-${randomUUID().slice(0, 8)}`;
      const record: SwarmMemberRecord = {
        conversation_id: convId,
        model: resolvedModel,
        ...(resolvedProvider ? { provider: resolvedProvider } : {}),
        ...(coord?.thinking_level ? { thinking_level: coord.thinking_level } : {}),
        role,
        wake_mode: "working",
        wait_since: boardMsg.seq,
        last_read_seq: boardMsg.seq,
        last_nudged_seq: boardMsg.seq,
        last_park_blocked_seq: 0,
        killed: false,
        workspace_mode: ws.mode,
        workspace: ws.workspace,
        channels: role === "narrator" || role === "monitor" ? null : memberChannels,
        added_by: caller,
        session_file: dirs.sessionFile,
      };
      this.roster.members[target.name] = record;
      prepared.push({
        name: target.name,
        slice: target.slice,
        briefSeq: boardMsg.seq,
        workerBrief,
        record,
      });
    }

    // Advance all newly added siblings past the batch of startup briefs from this add() call
    for (const item of prepared) {
      item.record.last_read_seq = this.headSeq;
      item.record.wait_since = this.headSeq;
      item.record.last_nudged_seq = this.headSeq;
    }
    if (callerRec) {
      callerRec.last_read_seq = Math.max(callerRec.last_read_seq, this.headSeq);
    }
    this.saveRoster();
    this.ensureMonitorTimer();
    this.emitStateChange();

    // Spawn worker processes & deliver initial brief prompt
    const spawnErrors: string[] = [];
    await Promise.all(
      prepared.map(async (item) => {
        try {
          await this.ensureWorkerRunning(item.name, item.record, forkSessionFile);
          const initialPrompt =
            `You have just started. Your assignment (recorded on the board as #${item.briefSeq} for @${item.name}):\n\n` +
            `${item.workerBrief}`;
          await this.workerManager.sendPrompt(item.name, initialPrompt, "followUp");
        } catch (err) {
          spawnErrors.push(`${item.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    if (spawnErrors.length > 0 && !this.opts.disableSpawn) {
      return {
        ok: false,
        error: `Failed to start worker(s): ${spawnErrors.join("; ")}`,
        result: {
          added: prepared.map((p) => ({
            name: p.name,
            role: p.record.role,
            conversation_id: p.record.conversation_id,
            workspace: p.record.workspace,
            brief_seq: p.briefSeq,
          })),
          open_board: this.boardUrl,
          board_url: this.boardUrl,
        },
      };
    }

    return {
      ok: true,
      result: {
        added: prepared.map((p) => ({
          name: p.name,
          role: p.record.role,
          conversation_id: p.record.conversation_id,
          model: p.record.model,
          workspace_mode: p.record.workspace_mode,
          workspace: p.record.workspace,
          channels: p.record.channels,
          brief_seq: p.briefSeq,
        })),
        open_board: this.boardUrl,
        board_url: this.boardUrl,
        head: this.headSeq,
      },
    };
  }

  private async actionModel(caller: string, params: SwarmActionParams): Promise<SwarmActionResult> {
    const targetName = typeof params.name === "string" && params.name.trim()
      ? params.name.trim()
      : caller;
    const target = this.roster.members[targetName];
    if (!target) {
      return { ok: false, error: `Member "${targetName}" not found` };
    }
    if (target.killed) {
      return { ok: false, error: `Member "${targetName}" has been killed` };
    }
    if (caller !== "coordinator" && targetName !== caller && target.added_by !== caller) {
      return { ok: false, error: `Permission denied: "${caller}" cannot switch model for "${targetName}"` };
    }

    const available = (await this.opts.listModels?.()) || [];
    const coord = this.roster.members.coordinator;
    let provider = coord?.provider || this.opts.coordinatorProvider || "";
    let modelId = coord?.model?.includes("/")
      ? coord.model.slice(coord.model.indexOf("/") + 1)
      : coord?.model || this.opts.coordinatorModel || "";

    if (typeof params.model === "string" && params.model.trim()) {
      const parsed = parseModelSpec(params.model, available, provider || undefined);
      if (!parsed) {
        return { ok: false, error: `Model "${params.model}" not found` };
      }
      provider = parsed.provider;
      modelId = parsed.modelId;
    } else if (targetName === "coordinator") {
      return { ok: false, error: "model is required when switching the coordinator's model" };
    }

    const fullLabel = formatModelLabel(provider, modelId);
    if (targetName === "coordinator") {
      if (this.opts.onSwitchCoordinatorModel) {
        await this.opts.onSwitchCoordinatorModel(provider, modelId);
      }
      target.provider = provider;
      target.model = fullLabel;
      this.saveRoster();
      this.emitStateChange();
      return { ok: true, result: { name: "coordinator", model: fullLabel, provider } };
    }

    const currentState = this.getStateOf(targetName, target);
    if (currentState === "working" && targetName !== caller) {
      return {
        ok: false,
        error: `Worker "${targetName}" is currently working; wait for it to stop before switching its model`,
      };
    }

    target.provider = provider;
    target.model = fullLabel;
    target.wake_mode = "working";
    this.saveRoster();
    this.emitStateChange();

    if (!this.opts.disableSpawn) {
      await this.ensureWorkerRunning(targetName, target);
      if (provider && modelId) {
        await this.workerManager.setModel(targetName, provider, modelId);
      }
      await this.workerManager.sendPrompt(
        targetName,
        `[model switched] Your model was switched to ${fullLabel}. Resume any unfinished work, or check read_board({ since: ${target.wait_since || target.last_read_seq} }).`,
        "followUp",
      );
    }

    return { ok: true, result: { name: targetName, model: fullLabel, provider } };
  }

  private async actionKill(caller: string, params: SwarmActionParams): Promise<SwarmActionResult> {
    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    if (!rawName) return { ok: false, error: "name is required for kill" };
    if (rawName === "coordinator") {
      return { ok: false, error: "Cannot kill the coordinator" };
    }

    const targets: string[] = [];
    if (this.roster.members[rawName]) {
      targets.push(rawName);
    } else {
      const groupRe = new RegExp(`^${rawName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`);
      for (const [memberName, m] of Object.entries(this.roster.members)) {
        if (!m.killed && groupRe.test(memberName)) {
          targets.push(memberName);
        }
      }
    }

    if (targets.length === 0) {
      return { ok: false, error: `Member "${rawName}" not found` };
    }

    for (const t of targets) {
      const m = this.roster.members[t];
      if (caller !== "coordinator" && m.added_by !== caller) {
        return {
          ok: false,
          error: `Permission denied: "${caller}" may only kill helpers it added (cannot kill "${t}")`,
        };
      }
    }

    const killed: string[] = [];
    for (const t of targets) {
      const m = this.roster.members[t];
      if (m.killed) continue;
      await this.workerManager.killWorker(t);
      await cleanupWorkspace(m.workspace_mode, m.workspace, this.opts.cwd);
      m.killed = true;
      m.wake_mode = "";
      killed.push(t);
    }

    this.saveRoster();
    this.ensureMonitorTimer();
    this.emitStateChange();

    return { ok: true, result: { killed, open_board: this.boardUrl } };
  }

  async postMessage(caller: string, text: string, channel?: string): Promise<PostMessageResult> {
    const actor = caller || "coordinator";
    const callerRecord = this.roster.members[actor];
    if (!callerRecord) {
      return { ok: false, error: `Unknown caller "${actor}"` };
    }
    if (callerRecord.killed) {
      return { ok: false, error: `Caller "${actor}" has been killed` };
    }
    const cleanText = typeof text === "string" ? text : "";
    if (!cleanText.trim()) {
      return { ok: false, error: "text is required" };
    }

    const registry = channelRegistry(this.board);
    const regMap = new Map(registry.map((c) => [c.name, c]));

    let targetChannel = MAIN;
    if (typeof channel === "string" && channel.trim()) {
      const req = channel.trim().toLowerCase();
      if (req !== MAIN) {
        const entry = regMap.get(req);
        if (!entry) return { ok: false, error: `Unknown channel "#${req}"` };
        if (entry.archived) return { ok: false, error: `Channel "#${req}" is archived` };
        targetChannel = req;
      }
    } else if (Array.isArray(callerRecord.channels) && callerRecord.channels.length > 0) {
      const first = callerRecord.channels[0];
      if (first && first !== ALL && first !== MAIN) {
        const entry = regMap.get(first);
        if (entry && !entry.archived) {
          targetChannel = first;
        }
      }
    }

    const msg = appendBoardMessage(this.swarmDir, {
      seq: ++this.headSeq,
      agent: actor,
      text: cleanText,
      time: formatBoardTime(),
      ...(targetChannel !== MAIN ? { channel: targetChannel } : {}),
    });
    this.board.push(msg);

    callerRecord.last_read_seq = Math.max(callerRecord.last_read_seq, msg.seq);

    const activeFns = activeAt(registry, this.board);
    const activeAtMsg = activeFns[this.board.length - 1];
    const woken: string[] = [];
    const wakeTargets: Array<{ name: string; record: SwarmMemberRecord; wakeSince: number }> = [];

    for (const [targetName, m] of Object.entries(this.roster.members)) {
      if (targetName === actor || m.killed) continue;
      const role = m.role || inferRole(targetName);
      const effSet = effectiveChannels(role, m.channels ?? null, targetName);
      const isMentioned = mentionsIn(cleanText, targetName, effSet, activeAtMsg);
      const isVisible = seesIn(targetName, effSet, msg, activeAtMsg);

      if (targetName === "coordinator") {
        const coordIdle = !this.coordinatorWorking || m.wake_mode === "mentions" || m.wake_mode === "anything";
        const shouldWakeCoord =
          coordIdle &&
          (isMentioned || (m.wake_mode === "anything" && isVisible));
        if (shouldWakeCoord) {
          const wakeSince = Math.min(m.wait_since || msg.seq - 1, m.last_read_seq || msg.seq - 1);
          m.wake_mode = "working";
          m.last_nudged_seq = msg.seq;
          woken.push("coordinator");
          wakeTargets.push({ name: "coordinator", record: m, wakeSince });
        }
        continue;
      }

      const state = this.getStateOf(targetName, m);
      const shouldWakeWorker =
        (m.wake_mode === "mentions" && isMentioned) ||
        (m.wake_mode === "anything" && isVisible) ||
        (state === "stopped" && isMentioned);

      if (shouldWakeWorker) {
        const wakeSince = m.wait_since || m.last_read_seq || msg.seq - 1;
        m.wake_mode = "working";
        m.last_nudged_seq = msg.seq;
        woken.push(targetName);
        wakeTargets.push({ name: targetName, record: m, wakeSince });
      }
    }

    this.saveRoster();
    this.emitStateChange();

    for (const target of wakeTargets) {
      if (target.name === "coordinator") {
        const wakeText =
          `[board] new board message #${msg.seq} from @${actor}` +
          `${targetChannel !== MAIN ? ` in #${targetChannel}` : ""}:\n\n${msg.text}`;
        Promise.resolve(this.opts.onWakeCoordinator?.(wakeText, [msg], "board_post")).catch(() => {});
        continue;
      }
      const wakePrompt =
        `[board] new board message #${msg.seq} from @${actor}` +
        `${targetChannel !== MAIN ? ` in #${targetChannel}` : ""}. ` +
        `Call read_board({ since: ${Math.max(0, target.wakeSince)} }) to read what you missed.`;
      void this.deliverWorkerWake(target.name, target.record, wakePrompt, "followUp").catch(() => {});
    }

    return {
      ok: true,
      seq: msg.seq,
      channel: targetChannel,
      woken,
    };
  }

  async readBoard(caller: string, opts: ReadBoardOpts = {}): Promise<ReadBoardResult> {
    const actor = caller || "coordinator";
    const callerRecord = this.roster.members[actor];
    if (!callerRecord) {
      return { ok: false, head: this.headSeq, error: `Unknown caller "${actor}"` };
    }

    if (opts.status) {
      return {
        ok: true,
        head: this.headSeq,
        status: this.buildStatusMap(),
      };
    }

    const registry = channelRegistry(this.board);
    const role = callerRecord.role || inferRole(actor);
    const { visible } = memberView(actor, role, callerRecord.channels ?? null, this.board, registry);

    let filtered: BoardMessage[];
    if (opts.channel === ALL) {
      filtered = this.board;
    } else if (typeof opts.channel === "string" && opts.channel.trim()) {
      const targetChan = opts.channel.trim().toLowerCase();
      filtered = this.board.filter((m) => channelOf(m) === targetChan);
    } else {
      filtered = this.board.filter((_, idx) => visible[idx]);
    }

    let messages: BoardMessage[];
    if (Array.isArray(opts.seqs) && opts.seqs.length > 0) {
      const want = new Set(opts.seqs.map((s) => Number(s)));
      messages = filtered.filter((m) => want.has(m.seq));
    } else {
      const since = typeof opts.since === "number" && Number.isFinite(opts.since) ? Math.max(0, opts.since) : 0;
      const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.min(200, Math.floor(opts.limit))
        : 20;
      messages = filtered.filter((m) => m.seq > since).slice(0, limit);
    }

    const prevRead = callerRecord.last_read_seq;
    let nextRead = prevRead;
    if (messages.length > 0) {
      const maxReturned = messages[messages.length - 1].seq;
      nextRead = Math.max(nextRead, maxReturned);
    } else if (!opts.seqs && typeof opts.since === "number" && opts.since >= this.headSeq) {
      nextRead = Math.max(nextRead, this.headSeq);
    }

    if (nextRead !== prevRead) {
      callerRecord.last_read_seq = nextRead;
      this.saveRoster();
      this.emitStateChange();
    }

    return {
      ok: true,
      head: this.headSeq,
      messages,
      last_read_seq: callerRecord.last_read_seq,
    };
  }

  async waitBoard(caller: string, opts: WaitBoardOpts = {}): Promise<WaitBoardResult> {
    const actor = caller || "coordinator";
    const callerRecord = this.roster.members[actor];
    if (!callerRecord) {
      return { ok: false, parked: false, head: this.headSeq, error: `Unknown caller "${actor}"` };
    }
    if (callerRecord.killed) {
      return { ok: false, parked: false, head: this.headSeq, error: `Caller "${actor}" has been killed` };
    }

    const since = typeof opts.since === "number" && Number.isFinite(opts.since)
      ? Math.max(0, Math.floor(opts.since))
      : callerRecord.last_read_seq;
    const mentionsOnly = opts.mentions_only !== false;

    const registry = channelRegistry(this.board);
    const activeFns = activeAt(registry, this.board);
    const role = callerRecord.role || inferRole(actor);
    const effSet = effectiveChannels(role, callerRecord.channels ?? null, actor);

    const matching: BoardMessage[] = [];
    for (let i = 0; i < this.board.length; i++) {
      const m = this.board[i];
      if (m.seq <= since || m.agent === actor || controlOf(m)) continue;
      const isMatch = mentionsOnly
        ? mentionsIn(m.text, actor, effSet, activeFns[i])
        : seesIn(actor, effSet, m, activeFns[i]);
      if (isMatch) {
        matching.push(m);
      }
    }

    if (matching.length > 0) {
      callerRecord.wake_mode = "working";
      callerRecord.last_park_blocked_seq = this.headSeq;
      this.saveRoster();
      this.emitStateChange();
      return {
        ok: true,
        parked: false,
        wake_mode: "working",
        messages: matching,
        head: this.headSeq,
      };
    }

    const wakeMode = mentionsOnly ? "mentions" : "anything";
    callerRecord.wake_mode = wakeMode;
    callerRecord.wait_since = since;
    if (actor === "coordinator") {
      this.coordinatorWorking = false;
    }
    this.saveRoster();
    this.emitStateChange();

    return {
      ok: true,
      parked: true,
      wake_mode: wakeMode,
      head: this.headSeq,
    };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    await this.workerManager.killAll();
    this.emitStateChange();
  }
}

export function getMemberTranscriptPath(swarmDir: string, memberName: string): string {
  return join(swarmDir, "transcripts", `${memberName}.jsonl`);
}
