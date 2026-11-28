import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolvePiEntrypoint } from "./pi-launch.ts";
import { appendTranscriptStep, getTranscriptStepCount } from "./storage.ts";
import type { TranscriptStep, TranscriptToolCall } from "./types.ts";

export interface WorkerSpawnOptions {
  name: string;
  conversationId: string;
  cwd: string;
  swarmId: string;
  swarmDir: string;
  storageRoot: string;
  hubUrl: string;
  token: string;
  artifactDir: string;
  sessionsDir: string;
  transcriptPath: string;
  packageRoot: string;
  sessionFile?: string;
  forkFromSessionFile?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  channels?: string[] | null;
  appendSystemPrompt?: string;
}

interface PendingRpcCall {
  command: string;
  resolve: (data: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ManagedWorker {
  name: string;
  proc: ChildProcessWithoutNullStreams | null;
  transcriptPath: string;
  nextStepIndex: number;
  isWorking: boolean;
  sessionFile?: string;
  conversationId: string;
  pending: Map<string, PendingRpcCall>;
  stdoutBuffer: string;
  stderrTail: string;
  rpcSeq: number;
  exited: boolean;
  readyPromise: Promise<void>;
}

export interface WorkerManagerCallbacks {
  onWorkerIdle?: (name: string) => void;
  onWorkerExit?: (name: string, code: number | null, signal: NodeJS.Signals | null) => void;
  onSessionResolved?: (name: string, sessionFile: string, sessionId: string) => void;
  onTranscriptUpdate?: (name: string) => void;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if ((block as any).type === "text" && typeof (block as any).text === "string") {
      parts.push((block as any).text);
    }
  }
  return parts.join("\n").trim();
}

function extractAssistantParts(message: any): {
  thinking: string;
  content: string;
  toolCalls: TranscriptToolCall[];
} {
  const thinkingParts: string[] = [];
  const textParts: string[] = [];
  const toolCalls: TranscriptToolCall[] = [];
  const blocks = Array.isArray(message?.content) ? message.content : [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
      thinkingParts.push(block.thinking);
    } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      textParts.push(block.text);
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      toolCalls.push({
        name: block.name,
        args: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
      });
    }
  }

  return {
    thinking: thinkingParts.join("\n\n"),
    content: textParts.join("\n").trim(),
    toolCalls,
  };
}

function extractToolResultText(result: any): string {
  if (!result || typeof result !== "object") return "";
  if (typeof result.error === "string" && result.error) return result.error;
  return extractTextFromContent(result.content);
}

export class WorkerManager {
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly callbacks: WorkerManagerCallbacks;
  private piEntrypointCache: string | null = null;

  constructor(callbacks: WorkerManagerCallbacks = {}) {
    this.callbacks = callbacks;
  }

  private getPiEntrypoint(): string {
    if (!this.piEntrypointCache) {
      this.piEntrypointCache = resolvePiEntrypoint();
    }
    return this.piEntrypointCache;
  }

  isWorkerAlive(name: string): boolean {
    const w = this.workers.get(name);
    return Boolean(w && w.proc && !w.exited && w.proc.exitCode === null);
  }

  isWorkerWorking(name: string): boolean {
    const w = this.workers.get(name);
    return Boolean(w && this.isWorkerAlive(name) && w.isWorking);
  }

  hasWorker(name: string): boolean {
    return this.workers.has(name);
  }

  getSessionFile(name: string): string | undefined {
    return this.workers.get(name)?.sessionFile;
  }

  async spawnOrEnsureWorker(opts: WorkerSpawnOptions): Promise<void> {
    const existing = this.workers.get(opts.name);
    if (existing && this.isWorkerAlive(opts.name)) {
      await existing.readyPromise;
      return;
    }

    const piEntry = this.getPiEntrypoint();
    const args: string[] = ["--mode", "rpc", "--extension", opts.packageRoot];

    if (opts.sessionFile && existsSync(opts.sessionFile)) {
      args.push("--session", opts.sessionFile);
    } else if (opts.forkFromSessionFile && existsSync(opts.forkFromSessionFile)) {
      args.push(
        "--fork",
        opts.forkFromSessionFile,
        "--session-dir",
        opts.sessionsDir,
        "--session-id",
        opts.conversationId,
      );
    } else {
      args.push("--session-dir", opts.sessionsDir, "--session-id", opts.conversationId);
    }

    if (opts.provider && opts.model) {
      args.push("--provider", opts.provider, "--model", opts.model);
    } else if (opts.model) {
      args.push("--model", opts.model);
    }

    if (opts.thinkingLevel) {
      args.push("--thinking", opts.thinkingLevel);
    }
    if (opts.appendSystemPrompt) {
      args.push("--append-system-prompt", opts.appendSystemPrompt);
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_SWARM_ROLE: "worker",
      PI_SWARM_MEMBER: opts.name,
      PI_SWARM_NAME: opts.name,
      PI_SWARM_SWARM_ID: opts.swarmId,
      PI_SWARM_DIR: opts.swarmDir,
      PI_SWARM_STORAGE_ROOT: opts.storageRoot,
      PI_SWARM_HUB_URL: opts.hubUrl,
      PI_SWARM_TOKEN: opts.token,
      PI_SWARM_ARTIFACT_DIR: opts.artifactDir,
      PI_SWARM_CONVERSATION_ID: opts.conversationId,
      ...(opts.channels && opts.channels.length > 0
        ? { PI_SWARM_CHANNELS: JSON.stringify(opts.channels) }
        : {}),
    };

    const proc = spawn(process.execPath, [piEntry, ...args], {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const worker: ManagedWorker = {
      name: opts.name,
      proc,
      transcriptPath: opts.transcriptPath,
      nextStepIndex: getTranscriptStepCount(opts.transcriptPath),
      isWorking: false,
      sessionFile: opts.sessionFile,
      conversationId: opts.conversationId,
      pending: new Map(),
      stdoutBuffer: "",
      stderrTail: "",
      rpcSeq: 0,
      exited: false,
      readyPromise: Promise.resolve(),
    };

    this.workers.set(opts.name, worker);

    proc.stdout.setEncoding("utf-8");
    proc.stdout.on("data", (chunk: string) => {
      this.handleStdoutChunk(worker, chunk);
    });

    proc.stderr.setEncoding("utf-8");
    proc.stderr.on("data", (chunk: string) => {
      worker.stderrTail = (worker.stderrTail + chunk).slice(-4096);
    });

    proc.on("error", (err) => {
      this.handleProcessExit(worker, null, null, err);
    });

    proc.on("exit", (code, signal) => {
      this.handleProcessExit(worker, code, signal);
    });

    worker.readyPromise = this.sendRpcCommand(worker, { type: "get_state" }, 30_000)
      .then((state) => {
        if (state && typeof state === "object") {
          if (typeof state.sessionFile === "string" && state.sessionFile) {
            worker.sessionFile = state.sessionFile;
          }
          if (typeof state.sessionId === "string" && state.sessionId) {
            worker.conversationId = state.sessionId;
          }
          if (worker.sessionFile) {
            this.callbacks.onSessionResolved?.(worker.name, worker.sessionFile, worker.conversationId);
          }
        }
      })
      .catch((err) => {
        if (!worker.exited) {
          this.appendStep(worker, {
            type: "ERROR_MESSAGE",
            error: `Worker initialization failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      });

    await worker.readyPromise;
  }

  async sendPrompt(
    name: string,
    message: string,
    streamingBehavior: "steer" | "followUp" = "followUp",
  ): Promise<void> {
    const worker = this.workers.get(name);
    if (!worker || !this.isWorkerAlive(name)) {
      throw new Error(`Worker "${name}" is not running`);
    }
    await worker.readyPromise;
    if (!this.isWorkerAlive(name)) {
      throw new Error(`Worker "${name}" exited before accepting prompt${worker.stderrTail ? `: ${worker.stderrTail.trim()}` : ""}`);
    }
    worker.isWorking = true;
    await this.sendRpcCommand(worker, {
      type: "prompt",
      message,
      streamingBehavior,
    });
  }

  async setModel(name: string, provider: string, modelId: string): Promise<void> {
    const worker = this.workers.get(name);
    if (!worker || !this.isWorkerAlive(name)) {
      throw new Error(`Worker "${name}" is not running`);
    }
    await worker.readyPromise;
    await this.sendRpcCommand(worker, {
      type: "set_model",
      provider,
      modelId,
    });
  }

  async killWorker(name: string): Promise<void> {
    const worker = this.workers.get(name);
    if (!worker) return;
    const proc = worker.proc;
    if (!proc || worker.exited || proc.exitCode !== null) {
      this.workers.delete(name);
      return;
    }

    worker.exited = true;
    for (const [id, pending] of worker.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Worker "${name}" killed`));
      worker.pending.delete(id);
    }

    try {
      proc.stdin.write(JSON.stringify({ type: "abort" }) + "\n");
      proc.stdin.end();
    } catch {}

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      proc.once("exit", done);
      try {
        proc.kill("SIGTERM");
      } catch {}
      const killTimer = setTimeout(() => {
        if (proc.exitCode !== null) {
          done();
          return;
        }
        const pid = proc.pid;
        if (process.platform === "win32" && pid) {
          execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {
            done();
          });
        } else {
          try {
            proc.kill("SIGKILL");
          } catch {}
          done();
        }
      }, 1200);
    });

    this.workers.delete(name);
  }

  async killAll(): Promise<void> {
    const names = [...this.workers.keys()];
    await Promise.all(names.map((n) => this.killWorker(n)));
  }

  private sendRpcCommand(
    worker: ManagedWorker,
    cmd: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<any> {
    if (!worker.proc || worker.exited || worker.proc.exitCode !== null) {
      return Promise.reject(new Error(`Worker "${worker.name}" process is not alive`));
    }
    const id = `rpc-${++worker.rpcSeq}`;
    const payload = JSON.stringify({ id, ...cmd }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.pending.delete(id);
        reject(new Error(`RPC command "${String(cmd.type)}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      worker.pending.set(id, {
        command: String(cmd.type),
        resolve,
        reject,
        timer,
      });
      try {
        worker.proc!.stdin.write(payload);
      } catch (err) {
        clearTimeout(timer);
        worker.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdoutChunk(worker: ManagedWorker, chunk: string): void {
    worker.stdoutBuffer += chunk;
    let nlIdx: number;
    while ((nlIdx = worker.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = worker.stdoutBuffer.slice(0, nlIdx).replace(/\r$/, "");
      worker.stdoutBuffer = worker.stdoutBuffer.slice(nlIdx + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.handleRpcMessage(worker, msg);
    }
  }

  private handleRpcMessage(worker: ManagedWorker, msg: any): void {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "response" && typeof msg.id === "string") {
      const pending = worker.pending.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        worker.pending.delete(msg.id);
        if (msg.success) {
          pending.resolve(msg.data);
        } else {
          pending.reject(new Error(msg.error || `RPC command "${pending.command}" failed`));
        }
      }
      return;
    }

    if (msg.type === "extension_ui_request" && typeof msg.id === "string") {
      if (msg.method === "select" || msg.method === "confirm" || msg.method === "input" || msg.method === "editor") {
        try {
          worker.proc?.stdin.write(
            JSON.stringify({ type: "extension_ui_response", id: msg.id, cancelled: true }) + "\n",
          );
        } catch {}
      }
      return;
    }

    this.handleSessionEvent(worker, msg);
  }

  private appendStep(worker: ManagedWorker, step: Omit<TranscriptStep, "step_index">): void {
    const fullStep: TranscriptStep = {
      ...step,
      step_index: worker.nextStepIndex++,
      timestamp: step.timestamp || new Date().toISOString(),
    };
    appendTranscriptStep(worker.transcriptPath, fullStep);
    this.callbacks.onTranscriptUpdate?.(worker.name);
  }

  private handleSessionEvent(worker: ManagedWorker, event: any): void {
    switch (event.type) {
      case "agent_start": {
        worker.isWorking = true;
        this.callbacks.onTranscriptUpdate?.(worker.name);
        break;
      }
      case "message_end": {
        const message = event.message;
        if (!message || typeof message !== "object") break;
        if (message.role === "user" || message.role === "custom") {
          const content = extractTextFromContent(message.content);
          if (content) {
            this.appendStep(worker, {
              type: "USER_INPUT",
              content,
            });
          }
        } else if (message.role === "assistant") {
          const { thinking, content, toolCalls } = extractAssistantParts(message);
          if (thinking || content || toolCalls.length > 0) {
            this.appendStep(worker, {
              type: "PLANNER_RESPONSE",
              ...(thinking ? { thinking } : {}),
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              ...(content ? { content } : {}),
            });
          }
          if (message.stopReason === "error") {
            this.appendStep(worker, {
              type: "ERROR_MESSAGE",
              error: typeof message.errorMessage === "string" && message.errorMessage
                ? message.errorMessage
                : "model error",
            });
          }
        }
        break;
      }
      case "tool_execution_end": {
        const resultText = extractToolResultText(event.result);
        this.appendStep(worker, {
          type: "GENERIC",
          status: event.isError ? "ERROR" : "DONE",
          tool_name: typeof event.toolName === "string" ? event.toolName : undefined,
          tool_call_id: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
          ...(resultText ? { content: resultText.slice(0, 4000) } : {}),
          ...(event.isError ? { error: (resultText || "tool failed").slice(0, 1000) } : {}),
        });
        break;
      }
      case "auto_retry_end": {
        if (!event.success && event.finalError) {
          this.appendStep(worker, {
            type: "ERROR_MESSAGE",
            error: String(event.finalError),
          });
        }
        break;
      }
      case "extension_error": {
        this.appendStep(worker, {
          type: "ERROR_MESSAGE",
          error: `Extension error (${event.event || "unknown"}): ${event.error || "failed"}`,
        });
        break;
      }
      case "agent_end": {
        if (!event.willRetry) {
          worker.isWorking = false;
          this.callbacks.onWorkerIdle?.(worker.name);
        }
        break;
      }
      case "agent_settled": {
        worker.isWorking = false;
        this.callbacks.onWorkerIdle?.(worker.name);
        break;
      }
      default:
        break;
    }
  }

  private handleProcessExit(
    worker: ManagedWorker,
    code: number | null,
    signal: NodeJS.Signals | null,
    err?: Error,
  ): void {
    const wasManual = worker.exited;
    worker.exited = true;
    worker.isWorking = false;
    worker.proc = null;

    for (const [id, pending] of worker.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        err || new Error(`Worker "${worker.name}" exited (${(signal || code) ?? "unknown"})`),
      );
      worker.pending.delete(id);
    }

    if (!wasManual && (err || (code !== null && code !== 0))) {
      const detail = worker.stderrTail.trim();
      this.appendStep(worker, {
        type: "ERROR_MESSAGE",
        error: err
          ? err.message
          : `Worker exited with code ${code}${detail ? `: ${detail.slice(-400)}` : ""}`,
      });
    }

    this.callbacks.onWorkerExit?.(worker.name, code, signal);
  }
}
