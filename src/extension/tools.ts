import { Type, type Static } from "typebox";
import type {
    AgentToolResult,
    ExtensionAPI,
    Theme,
    ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export interface SwarmClient {
    swarmAction(params: Record<string, unknown>): Promise<{
        ok: boolean;
        result?: any;
        error?: string;
    }>;
    postMessage(
        text: string,
        channel?: string,
    ): Promise<{
        ok: boolean;
        seq?: number;
        channel?: string;
        woken?: string[];
        error?: string;
    }>;
    readBoard(opts: {
        since?: number;
        limit?: number;
        channel?: string;
        status?: boolean;
    }): Promise<{
        ok: boolean;
        head?: number;
        messages?: any[];
        status?: any;
        last_read_seq?: number;
        error?: string;
    }>;
    waitBoard(opts: {
        since?: number;
        mentions_only?: boolean;
    }): Promise<{
        ok: boolean;
        parked: boolean;
        wake_mode?: string;
        messages?: any[];
        head?: number;
        error?: string;
    }>;
}

const SwarmToolParams = Type.Object({
    action: Type.Union(
        [
            Type.Literal("status"),
            Type.Literal("models"),
            Type.Literal("add"),
            Type.Literal("model"),
            Type.Literal("kill"),
            Type.Literal("title"),
            Type.Literal("channel"),
        ],
        {
            description:
                "Swarm action: status, models, add, model, kill, title, or channel",
        },
    ),
    name: Type.Optional(
        Type.String({
            description:
                "Worker name (for add/model/kill/channel subscribe/unsubscribe), or group prefix for kill",
        }),
    ),
    brief: Type.Optional(
        Type.String({
            description:
                "Worker assignment brief (for add); publicly posted to the board as @name <brief>",
        }),
    ),
    model: Type.Optional(
        Type.String({
            description:
                "Model id or provider/id (for add or model). Omit on add to inherit coordinator model.",
        }),
    ),
    n: Type.Optional(
        Type.Number({
            description:
                "Spawn N homogeneous workers named <name>-1..<name>-<n> (for add)",
        }),
    ),
    tasks: Type.Optional(
        Type.Array(Type.String(), {
            description:
                "Per-worker task slices (<name>-1..<name>-<k>), each combined with brief (for add)",
        }),
    ),
    fork: Type.Optional(
        Type.String({
            description:
                "Fork conversation/session history from an existing member name or 'coordinator' (for add)",
        }),
    ),
    workspace: Type.Optional(
        Type.Union(
            [
                Type.Literal("inherit"),
                Type.Literal("share"),
                Type.Literal("branch"),
            ],
            {
                description:
                    "Workspace isolation mode: inherit (default), share (git worktree), or branch (local clone)",
            },
        ),
    ),
    channels: Type.Optional(
        Type.Array(Type.String(), {
            description: "Channel subscriptions for newly added worker(s)",
        }),
    ),
    title: Type.Optional(
        Type.String({
            description: "Short swarm title (coordinator only, action='title')",
        }),
    ),
    all: Type.Optional(
        Type.Boolean({
            description: "Include all catalog models when action='models'",
        }),
    ),
    op: Type.Optional(
        Type.Union(
            [
                Type.Literal("create"),
                Type.Literal("list"),
                Type.Literal("subscribe"),
                Type.Literal("unsubscribe"),
                Type.Literal("archive"),
            ],
            {
                description: "Channel operation when action='channel'",
            },
        ),
    ),
    channel: Type.Optional(
        Type.String({
            description: "Channel name when action='channel'",
        }),
    ),
    topic: Type.Optional(
        Type.String({
            description: "Channel topic when action='channel' and op='create'",
        }),
    ),
});

const PostMessageParams = Type.Object({
    text: Type.String({
        description:
            "Message to post to the swarm board. Include @name, @all, or @#channel to wake target members.",
    }),
    channel: Type.Optional(
        Type.String({
            description:
                "Target channel (defaults to your primary channel or 'main')",
        }),
    ),
});

const ReadBoardParams = Type.Object({
    since: Type.Optional(
        Type.Number({
            description:
                "Return messages with seq > since (pass 0 to read from the beginning)",
        }),
    ),
    limit: Type.Optional(
        Type.Number({
            description: "Maximum number of messages to return (default 50)",
        }),
    ),
    channel: Type.Optional(
        Type.String({
            description:
                "Channel to read ('*' for all channels; omit for your subscribed view)",
        }),
    ),
    status: Type.Optional(
        Type.Boolean({
            description:
                "When true, return the roster status instead of messages",
        }),
    ),
});

const SwarmWaitParams = Type.Object({
    since: Type.Optional(
        Type.Number({
            description:
                "Highest seq you have actually read (not the board head); wakes immediately if newer matching posts exist",
        }),
    ),
    mentions_only: Type.Optional(
        Type.Boolean({
            description:
                "Wake only on @your-name/@prefix/@all/@#your-channel (default true); false wakes on any visible post",
        }),
    ),
});

type SwarmToolInput = Static<typeof SwarmToolParams>;
type PostMessageInput = Static<typeof PostMessageParams>;
type ReadBoardInput = Static<typeof ReadBoardParams>;
type SwarmWaitInput = Static<typeof SwarmWaitParams>;

function reuseText(context: { lastComponent?: unknown }, text: string): Text {
    if (context.lastComponent instanceof Text) {
        context.lastComponent.setText(text);
        return context.lastComponent;
    }
    return new Text(text, 0, 0);
}

function oneLine(text: string, max = 72): string {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean.length <= max) return clean;
    return `${clean.slice(0, max - 3)}...`;
}

function getResultText(result: AgentToolResult<any>): string {
    for (const block of result.content) {
        if (block.type === "text") return block.text;
    }
    return "";
}

function summarizeSwarmResult(details: any, expanded: boolean, theme: Theme): string {
    const payload = details?.result ?? details;
    if (!payload || typeof payload !== "object") {
        return theme.fg("toolOutput", String(details ?? ""));
    }

    const lines: string[] = [];

    if (payload.members && typeof payload.members === "object") {
        const memberList: Array<any> = Array.isArray(payload.members)
            ? payload.members
            : Object.entries(payload.members).map(([name, info]) => ({
                  name,
                  ...(info && typeof info === "object" ? info : {}),
              }));
        const working = memberList.filter((m: any) => m.state === "working").length;
        const waiting = memberList.filter((m: any) => m.state === "waiting").length;
        const stopped = memberList.filter((m: any) => m.state === "stopped").length;
        const killed = memberList.filter((m: any) => m.state === "killed").length;
        lines.push(
            `${theme.fg("success", "✓")} ${payload.title || "Swarm"} · ` +
                `${working} working, ${waiting} waiting` +
                (stopped ? `, ${stopped} stopped` : "") +
                (killed ? `, ${killed} killed` : "") +
                (payload.head !== undefined ? ` · head #${payload.head}` : ""),
        );
        for (const m of memberList) {
            const icon =
                m.state === "working"
                    ? theme.fg("accent", "●")
                    : m.state === "waiting"
                      ? theme.fg("success", "○")
                      : m.state === "killed"
                        ? theme.fg("error", "✕")
                        : theme.fg("muted", "◌");
            const ch = Array.isArray(m.channels) && m.channels.length ? ` [${m.channels.join(",")}]` : "";
            lines.push(`  ${icon} ${m.name} (${m.state}) · ${m.model || "default"}${ch}`);
        }
        if (payload.open_board) {
            lines.push(theme.fg("muted", `  Board: ${payload.open_board}`));
        }
    } else if (Array.isArray(payload.added)) {
        const addedLabels = payload.added.map((a: any) =>
            typeof a === "string"
                ? a
                : a?.name
                  ? `${a.name}${a.brief_seq ? ` (#${a.brief_seq})` : ""}`
                  : String(a),
        );
        lines.push(
            `${theme.fg("success", "✓")} Added ${addedLabels.join(", ")}` +
                (payload.head !== undefined ? ` · head #${payload.head}` : ""),
        );
        if (payload.open_board) {
            lines.push(theme.fg("muted", `  Board: ${payload.open_board}`));
        }
    } else if (payload.name && payload.model) {
        lines.push(`${theme.fg("success", "✓")} Switched ${payload.name} to ${payload.model}`);
    } else if (payload.name && payload.seq !== undefined && !payload.killed) {
        lines.push(`${theme.fg("success", "✓")} Added ${payload.name} (#${payload.seq})`);
        if (payload.open_board) {
            lines.push(theme.fg("muted", `  Board: ${payload.open_board}`));
        }
    } else if (Array.isArray(payload.models)) {
        lines.push(`${theme.fg("success", "✓")} ${payload.models.length} model(s) available`);
        const preview = expanded ? payload.models : payload.models.slice(0, 6);
        for (const m of preview) {
            const id = typeof m === "string" ? m : `${m.provider ? m.provider + "/" : ""}${m.id || m.name}`;
            lines.push(theme.fg("muted", `  - ${id}`));
        }
        if (!expanded && payload.models.length > 6) {
            lines.push(theme.fg("muted", `  ... (${payload.models.length - 6} more)`));
        }
    } else if (payload.killed) {
        const list = Array.isArray(payload.killed) ? payload.killed.join(", ") : String(payload.killed);
        lines.push(`${theme.fg("success", "✓")} Killed ${list}`);
    } else if (payload.title) {
        lines.push(`${theme.fg("success", "✓")} Title set: ${payload.title}`);
    } else {
        lines.push(`${theme.fg("success", "✓")} ${oneLine(JSON.stringify(payload), 120)}`);
    }

    if (expanded && !Array.isArray(payload.members) && !Array.isArray(payload.models)) {
        lines.push(theme.fg("dim", JSON.stringify(payload, null, 2)));
    }
    return lines.join("\n");
}

export function registerSwarmTools(pi: ExtensionAPI, client: SwarmClient): void {
    pi.registerTool({
        name: "swarm",
        label: "Swarm",
        description:
            "Manage the agent swarm: inspect status, list models, add/fork/kill workers, switch models, set swarm title, and manage channels.",
        promptSnippet: "Manage swarm workers, models, title, and channels",
        executionMode: "sequential",
        parameters: SwarmToolParams,
        async execute(_toolCallId, params: SwarmToolInput) {
            const res = await client.swarmAction(params as unknown as Record<string, unknown>);
            if (!res.ok) {
                return {
                    content: [{ type: "text", text: res.error || "swarm action failed" }],
                    details: res,
                    isError: true,
                };
            }
            const payload = res.result ?? res;
            return {
                content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
                details: res,
            };
        },
        renderCall(args: SwarmToolInput, theme: Theme, context: { lastComponent?: unknown }) {
            const parts: string[] = [theme.fg("toolTitle", theme.bold("swarm")), theme.fg("accent", args.action)];
            if (args.name) parts.push(theme.fg("text", args.name));
            if (args.op) parts.push(theme.fg("muted", args.op));
            if (args.channel) parts.push(theme.fg("accent", `#${args.channel}`));
            if (args.title) parts.push(theme.fg("muted", `"${oneLine(args.title, 40)}"`));
            if (args.model) parts.push(theme.fg("muted", `model=${args.model}`));
            if (args.n !== undefined) parts.push(theme.fg("muted", `n=${args.n}`));
            if (args.tasks?.length) parts.push(theme.fg("muted", `tasks=${args.tasks.length}`));
            if (args.workspace && args.workspace !== "inherit") parts.push(theme.fg("muted", `ws=${args.workspace}`));
            if (args.fork) parts.push(theme.fg("muted", `fork=${args.fork}`));
            return reuseText(context, parts.join(" "));
        },
        renderResult(
            result: AgentToolResult<any>,
            options: ToolRenderResultOptions,
            theme: Theme,
            context: { lastComponent?: unknown },
        ) {
            if (options.isPartial) {
                return reuseText(context, theme.fg("muted", "Running swarm action..."));
            }
            if (result.isError || result.details?.ok === false) {
                const msg = result.details?.error || getResultText(result) || "Swarm action failed";
                return reuseText(context, theme.fg("error", `✕ ${msg}`));
            }
            return reuseText(context, summarizeSwarmResult(result.details, options.expanded, theme));
        },
    });

    pi.registerTool({
        name: "post_message",
        label: "Post Message",
        description:
            "Post a message to the shared swarm board. Mention @name, @all, or @#channel to wake target members.",
        promptSnippet: "Post a message to the swarm board (@name to wake)",
        executionMode: "sequential",
        parameters: PostMessageParams,
        async execute(_toolCallId, params: PostMessageInput) {
            const res = await client.postMessage(params.text, params.channel);
            if (!res.ok) {
                return {
                    content: [{ type: "text", text: res.error || "post_message failed" }],
                    details: res,
                    isError: true,
                };
            }
            return {
                content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
                details: res,
            };
        },
        renderCall(args: PostMessageInput, theme: Theme, context: { lastComponent?: unknown }) {
            const chan = args.channel ? ` #${args.channel}` : "";
            const preview = oneLine(args.text || "", 64);
            return reuseText(
                context,
                `${theme.fg("toolTitle", theme.bold("post_message"))}${theme.fg("accent", chan)} ${theme.fg("muted", preview)}`,
            );
        },
        renderResult(
            result: AgentToolResult<any>,
            options: ToolRenderResultOptions,
            theme: Theme,
            context: { lastComponent?: unknown },
        ) {
            if (options.isPartial) {
                return reuseText(context, theme.fg("muted", "Posting to board..."));
            }
            if (result.isError || result.details?.ok === false) {
                const msg = result.details?.error || getResultText(result) || "post_message failed";
                return reuseText(context, theme.fg("error", `✕ ${msg}`));
            }
            const d = result.details || {};
            const chan = d.channel && d.channel !== "main" ? ` in #${d.channel}` : "";
            const woken = Array.isArray(d.woken) && d.woken.length ? ` · woke ${d.woken.join(", ")}` : "";
            return reuseText(
                context,
                `${theme.fg("success", "✓")} Posted #${d.seq ?? "?"}${chan}${theme.fg("muted", woken)}`,
            );
        },
    });

    pi.registerTool({
        name: "read_board",
        label: "Read Board",
        description:
            "Read messages from the swarm board (oldest first) or inspect member status when status=true.",
        promptSnippet: "Read swarm board messages or roster status",
        parameters: ReadBoardParams,
        async execute(_toolCallId, params: ReadBoardInput) {
            const res = await client.readBoard(params);
            if (!res.ok) {
                return {
                    content: [{ type: "text", text: res.error || "read_board failed" }],
                    details: res,
                    isError: true,
                };
            }
            return {
                content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
                details: res,
            };
        },
        renderCall(args: ReadBoardInput, theme: Theme, context: { lastComponent?: unknown }) {
            const opts: string[] = [];
            if (args.status) opts.push("status=true");
            if (args.since !== undefined) opts.push(`since=${args.since}`);
            if (args.channel) opts.push(`channel=${args.channel}`);
            if (args.limit !== undefined) opts.push(`limit=${args.limit}`);
            return reuseText(
                context,
                `${theme.fg("toolTitle", theme.bold("read_board"))} ${theme.fg("muted", opts.join(" "))}`.trim(),
            );
        },
        renderResult(
            result: AgentToolResult<any>,
            options: ToolRenderResultOptions,
            theme: Theme,
            context: { lastComponent?: unknown },
        ) {
            if (options.isPartial) {
                return reuseText(context, theme.fg("muted", "Reading board..."));
            }
            if (result.isError || result.details?.ok === false) {
                const msg = result.details?.error || getResultText(result) || "read_board failed";
                return reuseText(context, theme.fg("error", `✕ ${msg}`));
            }
            const d = result.details || {};
            if (d.status) {
                const count = Array.isArray(d.status?.members) ? d.status.members.length : Object.keys(d.status).length;
                return reuseText(
                    context,
                    `${theme.fg("success", "✓")} Roster status (${count} members · head #${d.head ?? 0})`,
                );
            }
            const msgs: any[] = Array.isArray(d.messages) ? d.messages : [];
            const header = `${theme.fg("success", "✓")} ${msgs.length} message(s) ${theme.fg("muted", `(head #${d.head ?? 0})`)}`;
            if (!options.expanded || msgs.length === 0) {
                return reuseText(context, header);
            }
            const lines = [header];
            for (const m of msgs.slice(-15)) {
                const ch = m.channel && m.channel !== "main" ? ` [#${m.channel}]` : "";
                lines.push(theme.fg("toolOutput", `  #${m.seq} ${m.agent}${ch}: ${oneLine(m.text || "", 90)}`));
            }
            return reuseText(context, lines.join("\n"));
        },
    });

    pi.registerTool({
        name: "swarm_wait",
        label: "Swarm Wait",
        description:
            "Park on the swarm board (0 token cost) until a matching message arrives after `since`. Call this as your final tool call when going idle.",
        promptSnippet: "Sleep on the swarm board until woken by a post",
        executionMode: "sequential",
        parameters: SwarmWaitParams,
        async execute(_toolCallId, params: SwarmWaitInput) {
            const res = await client.waitBoard(params);
            if (!res.ok) {
                return {
                    content: [{ type: "text", text: res.error || "swarm_wait failed" }],
                    details: res,
                    isError: true,
                };
            }
            if (res.parked) {
                return {
                    content: [
                        {
                            type: "text",
                            text: "Parked on the board (asleep, 0 token cost). You will be woken automatically when a matching post arrives.",
                        },
                    ],
                    details: {
                        parked: true,
                        wake_mode: res.wake_mode,
                        head: res.head,
                    },
                    terminate: true,
                };
            }
            return {
                content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
                details: res,
            };
        },
        renderCall(args: SwarmWaitInput, theme: Theme, context: { lastComponent?: unknown }) {
            const opts: string[] = [];
            if (args.since !== undefined) opts.push(`since=${args.since}`);
            if (args.mentions_only !== undefined) opts.push(`mentions_only=${args.mentions_only}`);
            return reuseText(
                context,
                `${theme.fg("toolTitle", theme.bold("swarm_wait"))} ${theme.fg("muted", opts.join(" "))}`.trim(),
            );
        },
        renderResult(
            result: AgentToolResult<any>,
            options: ToolRenderResultOptions,
            theme: Theme,
            context: { lastComponent?: unknown },
        ) {
            if (options.isPartial) {
                return reuseText(context, theme.fg("muted", "Checking board..."));
            }
            if (result.isError || result.details?.ok === false) {
                const msg = result.details?.error || getResultText(result) || "swarm_wait failed";
                return reuseText(context, theme.fg("error", `✕ ${msg}`));
            }
            const d = result.details || {};
            if (d.parked) {
                return reuseText(
                    context,
                    `${theme.fg("accent", "⏸ Parked")} ${theme.fg("muted", `(${d.wake_mode || "mentions"} · head #${d.head ?? 0})`)}`,
                );
            }
            const count = Array.isArray(d.messages) ? d.messages.length : 0;
            return reuseText(
                context,
                `${theme.fg("success", "▶ Caught up")}: ${count} new message(s) ${theme.fg("muted", `(head #${d.head ?? 0})`)}`,
            );
        },
    });
}
