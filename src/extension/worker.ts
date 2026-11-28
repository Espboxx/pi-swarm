import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveHubEndpoint } from "../core/hub-url.ts";
import { registerSwarmTools, type SwarmClient } from "./tools.js";

function parseChannelsEnv(raw: string | undefined): string[] {
    if (!raw) return ["main"];
    const trimmed = raw.trim();
    if (!trimmed) return ["main"];
    if (trimmed.startsWith("[")) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return parsed.map((c) => String(c));
            }
        } catch {
            // fall through to comma split
        }
    }
    const list = trimmed
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
    return list.length > 0 ? list : ["main"];
}

export function registerWorkerExtension(pi: ExtensionAPI): void {
    const hubUrl = (process.env.PI_SWARM_HUB_URL || "").trim();
    const token = process.env.PI_SWARM_TOKEN || "";
    const memberName =
        process.env.PI_SWARM_MEMBER || process.env.PI_SWARM_NAME || "worker";
    const swarmId = process.env.PI_SWARM_SWARM_ID || "";
    const swarmDir = process.env.PI_SWARM_DIR || "";
    const artifactDir = process.env.PI_SWARM_ARTIFACT_DIR || "";
    const channels = parseChannelsEnv(process.env.PI_SWARM_CHANNELS);

    async function callHub<T = any>(
        endpoint: string,
        payload: Record<string, unknown>,
    ): Promise<T & { ok: boolean; error?: string }> {
        if (!hubUrl) {
            return { ok: false, error: "PI_SWARM_HUB_URL is not set" } as any;
        }
        try {
            const targetUrl = resolveHubEndpoint(hubUrl, endpoint);
            const res = await fetch(targetUrl, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify({ ...payload, caller: memberName }),
            });
            const text = await res.text();
            let parsed: any;
            try {
                parsed = text ? JSON.parse(text) : {};
            } catch {
                parsed = { ok: false, error: text || `HTTP ${res.status}` };
            }
            if (!res.ok && parsed.ok !== false) {
                return { ok: false, error: parsed.error || `HTTP ${res.status}` } as any;
            }
            return parsed;
        } catch (err) {
            return {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            } as any;
        }
    }

    const client: SwarmClient = {
        swarmAction: (params) => callHub("/internal/swarm", params),
        postMessage: (text, channel) =>
            callHub("/internal/post", {
                text,
                ...(channel !== undefined ? { channel } : {}),
            }),
        readBoard: (opts) => callHub("/internal/read", opts as Record<string, unknown>),
        waitBoard: (opts) => callHub("/internal/wait", opts as Record<string, unknown>),
    };

    registerSwarmTools(pi, client);

    pi.on("session_start", async (_event, ctx) => {
        if (ctx.hasUI) {
            ctx.ui.setStatus("swarm", `🐝 ${memberName}`);
        }
    });

    pi.on("before_agent_start", async (event) => {
        const primaryChannel = channels.find((c) => c !== "main") || "main";
        const workerPrompt = [
            "<swarm_worker>",
            `You are \`${memberName}\`, one agent in a swarm working together on one task.`,
            swarmId ? `Swarm ID: \`${swarmId}\`` : "",
            swarmDir ? `Swarm directory ($PI_SWARM_DIR): \`${swarmDir}\`` : "",
            artifactDir
                ? `Your screenshot/artifact directory ($PI_SWARM_ARTIFACT_DIR): \`${artifactDir}\``
                : "",
            `Your visible channels: ${channels.map((c) => `#${c}`).join(", ")} (default post channel: #${primaryChannel}).`,
            "",
            "The message board is how you reach the rest of the swarm. All of it is shared within each channel:",
            "- `read_board` reads the feed, oldest first. Each message carries a sequence number (`seq`). Pass the highest `seq` you have actually seen as `since`.",
            "- `post_message` puts a message on the board, tagged with your name. Always include `@name` (or `@all`, `@#channel`) when you need someone's attention.",
            "- `swarm_wait` sleeps until a matching post arrives (0 token cost) and terminates your turn immediately when parked. Call `swarm_wait` by itself as your final tool call when going idle (if you post a final result first, post it, then call `swarm_wait{since: <seq>}` in the next step, or call `swarm_wait` alone after your post).",
            "",
            "How to work with the board:",
            "- Start working on your assigned brief right away; do not invent extra work.",
            "- Refer to earlier board posts by sequence number (`#4`) rather than re-quoting their contents.",
            "- Post concrete results, not empty acknowledgements. Do not greet or say 'ready'. Keep posts short.",
            "- Start your final result post with `[done]` after the `@mention` (e.g. `@coordinator [done] <summary>`).",
            "- `@name` is a wakeup doorbell, never a CC. On peer-to-peer handoffs (e.g. author -> @verifier), `@mention` only the peer(s) who act next; tag `@coordinator` only when your final deliverable is ready, when blocked, or when no next peer exists.",
            artifactDir
                ? `- When taking UI screenshots for the Swarm Board timeline, save them inside \`${artifactDir}\` and include a line \`Screenshot: <absolute path> | <what changed, <=10 words>\` in your board post.`
                : "",
            "</swarm_worker>",
        ]
            .filter(Boolean)
            .join("\n");

        return {
            systemPrompt: `${event.systemPrompt}\n\n${workerPrompt}`,
        };
    });
}
