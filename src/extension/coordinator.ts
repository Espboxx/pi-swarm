import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { SwarmHub } from "../core/hub.js";
import { getStorageRoot, getSwarmDir, listSwarms, readBoard } from "../core/storage.js";
import type { SwarmModelInfo, TranscriptToolCall } from "../core/types.js";
import { SwarmWebServer } from "../web/server.js";
import { registerSwarmTools, type SwarmClient } from "./tools.js";
import { showSwarmOverlay, type OverlaySnapshot, type SwarmOverlayActions } from "./tui-overlay.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, "../..");

export function openBrowserUrl(url: string): void {
    if (!url || process.env.PI_SWARM_NO_BROWSER === "1") return;
    try {
        if (process.platform === "win32") {
            const child = spawn("cmd", ["/c", "start", "", url], {
                detached: true,
                stdio: "ignore",
                windowsHide: true,
            });
            child.unref();
        } else if (process.platform === "darwin") {
            const child = spawn("open", [url], {
                detached: true,
                stdio: "ignore",
            });
            child.unref();
        } else {
            const child = spawn("xdg-open", [url], {
                detached: true,
                stdio: "ignore",
            });
            child.unref();
        }
    } catch {
        // Ignore browser launch errors in headless environments
    }
}

function extractMessageText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content) {
        if (block && typeof block === "object" && (block as any).type === "text" && typeof (block as any).text === "string") {
            parts.push((block as any).text);
        }
    }
    return parts.join("\n").trim();
}

function extractThinkingText(content: unknown): string {
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content) {
        if (block && typeof block === "object" && (block as any).type === "thinking" && typeof (block as any).thinking === "string") {
            parts.push((block as any).thinking);
        }
    }
    return parts.join("\n").trim();
}

function extractToolCalls(content: unknown): TranscriptToolCall[] {
    if (!Array.isArray(content)) return [];
    const calls: TranscriptToolCall[] = [];
    for (const block of content) {
        if (block && typeof block === "object" && (block as any).type === "toolCall") {
            const name = String((block as any).name || "");
            const args =
                (block as any).arguments && typeof (block as any).arguments === "object"
                    ? (block as any).arguments
                    : undefined;
            if (name) {
                calls.push({ name, ...(args ? { args } : {}) });
            }
        }
    }
    return calls;
}

function formatOneLine(text: string, max = 80): string {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean.length <= max) return clean;
    return `${clean.slice(0, max - 3)}...`;
}

export function registerCoordinatorExtension(pi: ExtensionAPI): void {
    let hub: SwarmHub | null = null;
    let server: SwarmWebServer | null = null;
    let startPromise: Promise<SwarmHub> | null = null;
    let latestCtx: ExtensionContext | null = null;
    let unsubscribeState: (() => void) | null = null;
    let wakeTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingWakes: string[] = [];
    let swarmActivated = false;

    function buildAvailableModels(ctx: ExtensionContext): SwarmModelInfo[] {
        const current = ctx.model;
        const scopedSet = new Set(
            (ctx.scopedModels || []).map((s) => `${s.model.provider}/${s.model.id}`),
        );
        const available = ctx.modelRegistry.getAvailable();
        const catalog = available.length > 0 ? available : ctx.modelRegistry.getAll();
        return catalog.map((m) => ({
            id: m.id,
            provider: m.provider,
            name: m.name,
            displayName: `${m.provider}/${m.id}`,
            current: Boolean(current && current.provider === m.provider && current.id === m.id),
            scoped: scopedSet.size === 0 ? true : scopedSet.has(`${m.provider}/${m.id}`),
        }));
    }

    function scheduleCoordinatorWake(wakeText: string): void {
        pendingWakes.push(wakeText);
        if (wakeTimer) {
            clearTimeout(wakeTimer);
        }
        wakeTimer = setTimeout(() => {
            wakeTimer = null;
            if (pendingWakes.length === 0) return;
            const combined = pendingWakes.join("\n\n---\n\n");
            pendingWakes = [];
            try {
                pi.sendMessage(
                    {
                        customType: "swarm-wake",
                        content: combined,
                        display: true,
                    },
                    {
                        triggerTurn: true,
                        deliverAs: "followUp",
                    },
                );
            } catch {
                // Runtime may have shut down
            }
        }, 300);
        if (typeof wakeTimer.unref === "function") {
            wakeTimer.unref();
        }
    }

    function updateTui(ctx: ExtensionContext | null): void {
        if (!ctx || !ctx.hasUI) return;
        if (!hub) {
            ctx.ui.setStatus("swarm", undefined);
            ctx.ui.setWidget("swarm", undefined);
            return;
        }
        const summary = hub.getSnapshotSummary();
        const workers = summary.members.filter((m) => m.name !== "coordinator");
        if (!swarmActivated && workers.length === 0 && !summary.title) {
            ctx.ui.setStatus("swarm", undefined);
            ctx.ui.setWidget("swarm", undefined);
            return;
        }

        const working = workers.filter((m) => m.state === "working").length;
        const waiting = workers.filter((m) => m.state === "waiting").length;
        const title = summary.title || summary.swarmId;
        ctx.ui.setStatus("swarm", `🐝 ${title} (${working}● ${waiting}○ · #${summary.head})`);

        const theme = ctx.ui.theme;
        const chips = workers.map((m) => {
            if (m.state === "working") return theme.fg("accent", `● ${m.name}`);
            if (m.state === "waiting") return theme.fg("success", `○ ${m.name}`);
            if (m.state === "killed") return theme.fg("error", `✕ ${m.name}`);
            return theme.fg("muted", `◌ ${m.name}`);
        });

        const widgetLines: string[] = [];
        widgetLines.push(
            `${theme.bold(theme.fg("accent", "🐝 Swarm:"))} ${theme.bold(title)} ${theme.fg("muted", `(head #${summary.head})`)}`,
        );
        if (chips.length > 0) {
            widgetLines.push(`  ${chips.join(theme.fg("dim", "  "))}`);
        } else {
            widgetLines.push(theme.fg("muted", "  No workers spawned yet."));
        }
        if (summary.latestPost) {
            const ch =
                summary.latestPost.channel && summary.latestPost.channel !== "main"
                    ? ` [#${summary.latestPost.channel}]`
                    : "";
            widgetLines.push(
                theme.fg(
                    "muted",
                    `  Latest #${summary.latestPost.seq} @${summary.latestPost.agent}${ch}: ${formatOneLine(summary.latestPost.text, 72)}`,
                ),
            );
        }
        if (summary.boardUrl) {
            widgetLines.push(theme.fg("mdLinkUrl", `  Board: ${summary.boardUrl}`));
        }
        ctx.ui.setWidget("swarm", widgetLines, { placement: "aboveEditor" });
    }

    async function ensureHubStarted(ctx: ExtensionContext): Promise<SwarmHub> {
        latestCtx = ctx;
        if (hub) return hub;
        if (startPromise) return startPromise;

        startPromise = (async () => {
            const swarmId = ctx.sessionManager.getSessionId() || `swarm-${Date.now()}`;
            const token = randomBytes(24).toString("hex");
            const storageRoot = getStorageRoot();
            const createdHub = new SwarmHub({
                swarmId,
                cwd: ctx.cwd,
                storageRoot,
                token,
                packageRoot: PACKAGE_ROOT,
                coordinatorModel: ctx.model?.id,
                coordinatorProvider: ctx.model?.provider,
                coordinatorThinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(),
                coordinatorSessionFile: ctx.sessionManager.getSessionFile(),
                listModels: () => buildAvailableModels(latestCtx ?? ctx),
                onWakeCoordinator: (wakeText) => {
                    scheduleCoordinatorWake(wakeText);
                },
                onSwitchCoordinatorModel: async (provider, modelId) => {
                    const activeCtx = latestCtx ?? ctx;
                    const found = activeCtx.modelRegistry.find(provider, modelId);
                    if (!found) {
                        throw new Error(`Model "${provider}/${modelId}" not found in registry`);
                    }
                    const ok = await pi.setModel(found);
                    if (!ok) {
                        throw new Error(`Failed to switch coordinator model to "${provider}/${modelId}" (missing auth?)`);
                    }
                },
            });

            const createdServer = new SwarmWebServer({
                hub: createdHub,
                storageRoot: createdHub.getStorageRoot(),
                token,
                port: 0,
                host: "127.0.0.1",
            });
            const started = await createdServer.start();
            const boardUrl = `${started.url}/?conversationId=${encodeURIComponent(createdHub.getSwarmId())}`;
            createdHub.setHubUrl(started.url);
            createdHub.setBoardUrl(boardUrl);

            hub = createdHub;
            server = createdServer;
            process.env.PI_SWARM_DIR = createdHub.getSwarmDir();

            unsubscribeState = createdHub.onStateChange(() => {
                updateTui(latestCtx);
            });
            updateTui(latestCtx);
            return createdHub;
        })().finally(() => {
            startPromise = null;
        });

        return startPromise;
    }

    async function shutdownSwarm(ctx: ExtensionContext | null): Promise<void> {
        if (wakeTimer) {
            clearTimeout(wakeTimer);
            wakeTimer = null;
        }
        pendingWakes = [];
        swarmActivated = false;
        if (unsubscribeState) {
            unsubscribeState();
            unsubscribeState = null;
        }
        const activeHub = hub;
        const activeServer = server;
        hub = null;
        server = null;
        startPromise = null;
        if (activeHub) {
            await activeHub.shutdown().catch(() => {});
        }
        if (activeServer) {
            await activeServer.stop().catch(() => {});
        }
        updateTui(ctx ?? latestCtx);
    }

    function makeOverlayActions(activeHub: SwarmHub): SwarmOverlayActions {
        return {
            getSnapshot: (): OverlaySnapshot => {
                const summary = activeHub.getSnapshotSummary();
                const messages = readBoard(activeHub.getSwarmDir());
                return {
                    swarmId: summary.swarmId,
                    title: summary.title,
                    boardUrl: summary.boardUrl,
                    head: summary.head,
                    members: summary.members.map((m) => ({
                        name: m.name,
                        role: m.role,
                        state: m.state,
                        model: m.model,
                        channels: m.channels,
                        workspace_mode: m.workspace_mode,
                    })),
                    recentMessages: messages.slice(-12),
                };
            },
            openBrowser: (url) => openBrowserUrl(url),
            killWorker: (name) =>
                activeHub.handleSwarmAction("coordinator", { action: "kill", name }),
            stopAll: async () => {
                await shutdownSwarm(latestCtx);
            },
        };
    }

    const client: SwarmClient = {
        async swarmAction(params) {
            const ctx = latestCtx;
            if (!ctx) return { ok: false, error: "Extension context is not initialized yet" };
            swarmActivated = true;
            const activeHub = await ensureHubStarted(ctx);
            const res = await activeHub.handleSwarmAction("coordinator", params as any);
            updateTui(ctx);
            return res;
        },
        async postMessage(text, channel) {
            const ctx = latestCtx;
            if (!ctx) return { ok: false, error: "Extension context is not initialized yet" };
            swarmActivated = true;
            const activeHub = await ensureHubStarted(ctx);
            const res = await activeHub.postMessage("coordinator", text, channel);
            updateTui(ctx);
            return res;
        },
        async readBoard(opts) {
            const ctx = latestCtx;
            if (!ctx) return { ok: false, error: "Extension context is not initialized yet" };
            const activeHub = await ensureHubStarted(ctx);
            const res = await activeHub.readBoard("coordinator", opts);
            updateTui(ctx);
            return res;
        },
        async waitBoard(opts) {
            const ctx = latestCtx;
            if (!ctx) return { ok: false, parked: false, error: "Extension context is not initialized yet" };
            const activeHub = await ensureHubStarted(ctx);
            const res = await activeHub.waitBoard("coordinator", opts);
            updateTui(ctx);
            return res;
        },
    };

    registerSwarmTools(pi, client);

    // Lifecycle & Transcript Recording Hooks
    pi.on("session_start", async (_event, ctx) => {
        latestCtx = ctx;
        const sessionId = ctx.sessionManager.getSessionId();
        if (sessionId) {
            const swarmDir = getSwarmDir(sessionId);
            if (existsSync(join(swarmDir, "members.json"))) {
                swarmActivated = true;
                await ensureHubStarted(ctx).catch(() => {});
            }
        }
        updateTui(ctx);
    });

    pi.on("before_agent_start", async (event, ctx) => {
        latestCtx = ctx;
        if (!hub) return undefined;
        const summary = hub.getSnapshotSummary();
        const hasWorkers = summary.members.some((m) => m.name !== "coordinator");
        if (!swarmActivated && !hasWorkers) return undefined;

        const planPath = join(hub.getSwarmDir(), "plan.json");
        const memberLines = summary.members
            .filter((m) => m.name !== "coordinator")
            .map(
                (m) =>
                    `- ${m.name} (${m.role}, ${m.state}, model=${m.model || "default"}, unread=${m.unread})`,
            );

        const activeBlock = [
            "<active_swarm>",
            `Swarm ID: ${summary.swarmId}`,
            `Swarm Dir ($PI_SWARM_DIR): ${hub.getSwarmDir()}`,
            `Plan file: ${planPath}`,
            `open_board: ${summary.boardUrl}`,
            `Board head: #${summary.head}`,
            memberLines.length > 0 ? `Members:\n${memberLines.join("\n")}` : "Members: none yet",
            "</active_swarm>",
        ].join("\n");

        return {
            systemPrompt: `${event.systemPrompt}\n\n${activeBlock}`,
        };
    });

    pi.on("agent_start", async (_event, ctx) => {
        latestCtx = ctx;
        if (hub) {
            hub.setCoordinatorWorking(true);
            updateTui(ctx);
        }
    });

    pi.on("tool_execution_start", async (event, ctx) => {
        latestCtx = ctx;
        if (!hub) return;
        hub.recordCoordinatorStep({
            type: "GENERIC",
            status: "RUNNING",
            tool_name: event.toolName,
            tool_call_id: event.toolCallId,
        });
    });

    pi.on("tool_execution_end", async (event, ctx) => {
        latestCtx = ctx;
        if (!hub) return;
        const resultContent = extractMessageText(event.result?.content);
        hub.recordCoordinatorStep({
            type: "GENERIC",
            status: event.isError ? "ERROR" : "DONE",
            tool_name: event.toolName,
            tool_call_id: event.toolCallId,
            ...(resultContent ? { content: resultContent.slice(0, 1200) } : {}),
        });
    });

    pi.on("message_end", async (event, ctx) => {
        latestCtx = ctx;
        if (!hub) return;
        const msg = event.message as any;
        if (!msg) return;
        if (msg.role === "user") {
            const text = extractMessageText(msg.content);
            if (text) {
                hub.recordCoordinatorStep({
                    type: "USER_INPUT",
                    content: text,
                });
            }
        } else if (msg.role === "assistant") {
            const thinking = extractThinkingText(msg.content);
            const content = extractMessageText(msg.content);
            const toolCalls = extractToolCalls(msg.content);
            if (thinking || content || toolCalls.length > 0) {
                hub.recordCoordinatorStep({
                    type: "PLANNER_RESPONSE",
                    ...(thinking ? { thinking } : {}),
                    ...(content ? { content } : {}),
                    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                });
            }
            if (msg.stopReason === "error" && msg.errorMessage) {
                hub.recordCoordinatorStep({
                    type: "ERROR_MESSAGE",
                    error: String(msg.errorMessage),
                });
            }
        }
    });

    pi.on("turn_end", async (_event, ctx) => {
        latestCtx = ctx;
        updateTui(ctx);
    });

    pi.on("agent_end", async (_event, ctx) => {
        latestCtx = ctx;
        if (hub) {
            hub.setCoordinatorWorking(false);
            updateTui(ctx);
        }
    });

    pi.on("agent_settled", async (_event, ctx) => {
        latestCtx = ctx;
        if (hub) {
            hub.setCoordinatorWorking(false);
            updateTui(ctx);
        }
    });

    pi.on("session_shutdown", async (_event, ctx) => {
        await shutdownSwarm(ctx);
    });

    // /swarm slash command
    pi.registerCommand("swarm", {
        description:
            "Manage or start an Antigravity-style multi-agent swarm (/swarm <task> | board | status | kill <name> | stop | history)",
        getArgumentCompletions(prefix: string) {
            const trimmed = prefix.trimStart();
            const subcommands = [
                { value: "board", label: "board", description: "Open Swarm Board Web UI in browser" },
                { value: "open", label: "open", description: "Open Swarm Board Web UI in browser" },
                { value: "status", label: "status", description: "Open interactive Swarm TUI overlay" },
                { value: "kill ", label: "kill <name>", description: "Kill a worker or numbered group" },
                { value: "stop", label: "stop", description: "Stop all workers and shut down swarm" },
                { value: "history", label: "history", description: "List past and active swarms" },
            ];
            if (trimmed.startsWith("kill ") && hub) {
                const namePrefix = trimmed.slice(5).trim().toLowerCase();
                const roster = hub.getRoster();
                return Object.entries(roster.members)
                    .filter(([name, m]) => name !== "coordinator" && !m.killed && name.startsWith(namePrefix))
                    .map(([name, m]) => ({
                        value: `kill ${name}`,
                        label: `kill ${name}`,
                        description: `${m.role} (${m.model || "default"})`,
                    }));
            }
            if (!trimmed) return subcommands;
            const filtered = subcommands.filter((item) => item.value.startsWith(trimmed.toLowerCase()));
            return filtered.length > 0 ? filtered : null;
        },
        async handler(args, ctx) {
            latestCtx = ctx;
            const raw = args.trim();
            const lower = raw.toLowerCase();

            if (!raw || lower === "status") {
                const activeHub = await ensureHubStarted(ctx);
                if (ctx.hasUI && ctx.mode === "tui") {
                    await showSwarmOverlay(ctx, makeOverlayActions(activeHub));
                } else {
                    const summary = activeHub.getSnapshotSummary();
                    ctx.ui.notify(
                        `Swarm ${summary.title || summary.swarmId}: ${summary.members.length} member(s), head #${summary.head}, Board: ${summary.boardUrl}`,
                        "info",
                    );
                }
                return;
            }

            if (lower === "board" || lower === "open") {
                swarmActivated = true;
                const activeHub = await ensureHubStarted(ctx);
                const url = activeHub.getBoardUrl();
                openBrowserUrl(url);
                ctx.ui.notify(`Swarm Board: ${url}`, "info");
                return;
            }

            if (lower === "stop") {
                if (!hub) {
                    ctx.ui.notify("No active swarm in this session.", "info");
                    return;
                }
                await shutdownSwarm(ctx);
                ctx.ui.notify("Swarm stopped and shut down.", "info");
                return;
            }

            if (lower === "history") {
                const swarms = listSwarms();
                if (swarms.length === 0) {
                    ctx.ui.notify("No swarms recorded in ~/.pi/agent/swarms.", "info");
                    return;
                }
                const lines = swarms.slice(0, 15).map((s) => {
                    const when = new Date(s.mtime).toLocaleString();
                    return `- ${s.id} | "${s.title || "(untitled)"}" | ${s.activeCount}/${s.memberCount} active | head #${s.head} | ${when}`;
                });
                if (ctx.hasUI) {
                    ctx.ui.notify(lines.join("\n"), "info");
                }
                return;
            }

            if (lower.startsWith("kill ") || lower === "kill") {
                const target = raw.slice(4).trim();
                if (!target) {
                    ctx.ui.notify("Usage: /swarm kill <worker-name>", "warning");
                    return;
                }
                if (!hub) {
                    ctx.ui.notify("No active swarm in this session.", "warning");
                    return;
                }
                const res = await hub.handleSwarmAction("coordinator", {
                    action: "kill",
                    name: target,
                });
                updateTui(ctx);
                if (res.ok) {
                    ctx.ui.notify(`Killed: ${target}`, "info");
                } else {
                    ctx.ui.notify(res.error || `Failed to kill ${target}`, "error");
                }
                return;
            }

            // /swarm <task>
            swarmActivated = true;
            const activeHub = await ensureHubStarted(ctx);
            const boardUrl = activeHub.getBoardUrl();
            const planPath = join(activeHub.getSwarmDir(), "plan.json");
            openBrowserUrl(boardUrl);
            updateTui(ctx);

            const prompt = [
                `Start and coordinate a swarm for the following task:`,
                "",
                raw,
                "",
                "Instructions:",
                "1. Follow the `swarm` and `swarm-pane` skills.",
                `2. Set a concise swarm title with \`swarm{action:"title"}\`, split the work cleanly into non-overlapping workers (plus verifier if needed), and spawn them with \`swarm{action:"add"}\`.`,
                `3. Write the overview plan to \`${planPath}\` once workers are added.`,
                `4. End your initial reply with the board URL on its own line: \`${boardUrl}\`.`,
            ].join("\n");

            pi.sendUserMessage(prompt, {
                deliverAs: ctx.isIdle() ? undefined : "followUp",
            });
        },
    });
}
