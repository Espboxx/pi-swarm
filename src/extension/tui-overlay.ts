import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";

export interface OverlayMemberInfo {
    name: string;
    role: string;
    state: "working" | "waiting" | "stopped" | "killed" | string;
    model?: string;
    channels?: string[];
    workspace_mode?: string;
}

export interface OverlayBoardMessage {
    seq: number;
    agent: string;
    text: string;
    time?: string;
    channel?: string;
}

export interface OverlaySnapshot {
    swarmId: string;
    title: string;
    boardUrl: string;
    head: number;
    members: OverlayMemberInfo[];
    recentMessages: OverlayBoardMessage[];
}

export interface SwarmOverlayActions {
    getSnapshot(): Promise<OverlaySnapshot> | OverlaySnapshot;
    openBrowser(url: string): void;
    killWorker(name: string): Promise<{ ok: boolean; error?: string }>;
    stopAll(): Promise<void>;
}

function padLine(content: string, innerWidth: number): string {
    const clipped = truncateToWidth(content, innerWidth, "...");
    const w = visibleWidth(clipped);
    const pad = Math.max(0, innerWidth - w);
    return clipped + " ".repeat(pad);
}

function stateBadge(state: string, theme: Theme): string {
    switch (state) {
        case "working":
            return theme.fg("accent", "● working");
        case "waiting":
            return theme.fg("success", "○ waiting");
        case "stopped":
            return theme.fg("warning", "◌ stopped");
        case "killed":
            return theme.fg("error", "✕ killed ");
        default:
            return theme.fg("muted", `? ${state}`);
    }
}

class SwarmOverlayComponent implements Component {
    private snapshot: OverlaySnapshot;
    private selectedIndex = 0;
    private notice = "";
    private noticeIsError = false;
    private refreshTimer: ReturnType<typeof setInterval> | undefined;
    private disposed = false;
    private busy = false;

    constructor(
        private readonly tui: TUI,
        private readonly theme: Theme,
        private readonly actions: SwarmOverlayActions,
        initialSnapshot: OverlaySnapshot,
        private readonly done: (result: void) => void,
    ) {
        this.snapshot = initialSnapshot;
        this.clampSelection();
        this.refreshTimer = setInterval(() => {
            void this.refresh();
        }, 2000);
        if (typeof this.refreshTimer.unref === "function") {
            this.refreshTimer.unref();
        }
    }

    private clampSelection(): void {
        const len = this.snapshot.members.length;
        if (len === 0) {
            this.selectedIndex = 0;
        } else if (this.selectedIndex >= len) {
            this.selectedIndex = len - 1;
        } else if (this.selectedIndex < 0) {
            this.selectedIndex = 0;
        }
    }

    private async refresh(): Promise<void> {
        if (this.disposed || this.busy) return;
        try {
            this.snapshot = await this.actions.getSnapshot();
            this.clampSelection();
            if (!this.disposed) {
                this.tui.requestRender();
            }
        } catch (err) {
            this.notice = err instanceof Error ? err.message : String(err);
            this.noticeIsError = true;
            if (!this.disposed) {
                this.tui.requestRender();
            }
        }
    }

    handleInput(data: string): void {
        if (matchesKey(data, Key.escape) || data === "q" || data === "Q") {
            this.done(undefined);
            return;
        }

        if (matchesKey(data, Key.up)) {
            if (this.snapshot.members.length > 0) {
                this.selectedIndex =
                    (this.selectedIndex - 1 + this.snapshot.members.length) %
                    this.snapshot.members.length;
                this.tui.requestRender();
            }
            return;
        }

        if (matchesKey(data, Key.down)) {
            if (this.snapshot.members.length > 0) {
                this.selectedIndex = (this.selectedIndex + 1) % this.snapshot.members.length;
                this.tui.requestRender();
            }
            return;
        }

        if (data === "b" || data === "B") {
            if (this.snapshot.boardUrl) {
                this.actions.openBrowser(this.snapshot.boardUrl);
                this.notice = `Opened ${this.snapshot.boardUrl}`;
                this.noticeIsError = false;
            } else {
                this.notice = "Board server is not running yet";
                this.noticeIsError = true;
            }
            this.tui.requestRender();
            return;
        }

        if (data === "r" || data === "R") {
            this.notice = "Refreshed";
            this.noticeIsError = false;
            void this.refresh();
            return;
        }

        if (data === "k" || data === "K") {
            const member = this.snapshot.members[this.selectedIndex];
            if (!member) return;
            if (member.name === "coordinator") {
                this.notice = "Cannot kill coordinator";
                this.noticeIsError = true;
                this.tui.requestRender();
                return;
            }
            if (member.state === "killed") {
                this.notice = `${member.name} is already killed`;
                this.noticeIsError = false;
                this.tui.requestRender();
                return;
            }
            this.busy = true;
            void this.actions
                .killWorker(member.name)
                .then(async (res) => {
                    this.notice = res.ok
                        ? `Killed ${member.name}`
                        : res.error || `Failed to kill ${member.name}`;
                    this.noticeIsError = !res.ok;
                    this.busy = false;
                    await this.refresh();
                })
                .catch((err) => {
                    this.notice = err instanceof Error ? err.message : String(err);
                    this.noticeIsError = true;
                    this.busy = false;
                    this.tui.requestRender();
                });
            return;
        }

        if (data === "x" || data === "X") {
            this.busy = true;
            void this.actions
                .stopAll()
                .then(async () => {
                    this.notice = "Stopped all workers";
                    this.noticeIsError = false;
                    this.busy = false;
                    await this.refresh();
                })
                .catch((err) => {
                    this.notice = err instanceof Error ? err.message : String(err);
                    this.noticeIsError = true;
                    this.busy = false;
                    this.tui.requestRender();
                });
        }
    }

    invalidate(): void {
        // Rendered directly from snapshot state on each draw
    }

    dispose(): void {
        this.disposed = true;
        if (this.refreshTimer) {
            clearInterval(this.refreshTimer);
            this.refreshTimer = undefined;
        }
    }

    render(width: number): readonly string[] {
        const boxWidth = Math.max(40, Math.min(width, 100));
        const innerWidth = boxWidth - 4;
        const border = (s: string) => this.theme.fg("borderAccent", s);
        const row = (text: string) => `${border("│")} ${padLine(text, innerWidth)} ${border("│")}`;
        const divider = () => border(`├${"─".repeat(boxWidth - 2)}┤`);

        const lines: string[] = [];
        lines.push(border(`╭${"─".repeat(boxWidth - 2)}╮`));

        const titleText = `${this.theme.bold(this.theme.fg("accent", "🐝 Swarm"))} ${this.theme.bold(this.snapshot.title || this.snapshot.swarmId)} ${this.theme.fg("muted", `(#${this.snapshot.head})`)}`;
        lines.push(row(titleText));
        lines.push(
            row(
                `${this.theme.fg("muted", "Board:")} ${this.theme.fg("mdLinkUrl", this.snapshot.boardUrl || "(not started)")}`,
            ),
        );
        lines.push(divider());

        lines.push(row(this.theme.bold(this.theme.fg("text", `Members (${this.snapshot.members.length})`))));
        if (this.snapshot.members.length === 0) {
            lines.push(row(this.theme.fg("muted", "  No members yet.")));
        } else {
            for (let i = 0; i < this.snapshot.members.length; i++) {
                const m = this.snapshot.members[i];
                const selected = i === this.selectedIndex;
                const cursor = selected ? this.theme.fg("accent", "›") : " ";
                const nameText = selected ? this.theme.bold(this.theme.fg("accent", m.name)) : this.theme.fg("text", m.name);
                const modelText = m.model ? this.theme.fg("muted", ` · ${m.model}`) : "";
                const chans =
                    Array.isArray(m.channels) && m.channels.length
                        ? this.theme.fg("dim", ` [${m.channels.join(",")}]`)
                        : "";
                const ws =
                    m.workspace_mode && m.workspace_mode !== "inherit"
                        ? this.theme.fg("dim", ` (${m.workspace_mode})`)
                        : "";
                const lineContent = `${cursor} ${stateBadge(m.state, this.theme)}  ${nameText}${modelText}${chans}${ws}`;
                lines.push(row(selected ? this.theme.bg("selectedBg", padLine(lineContent, innerWidth)) : lineContent));
            }
        }

        lines.push(divider());
        lines.push(row(this.theme.bold(this.theme.fg("text", "Recent Board Posts"))));
        const recent = this.snapshot.recentMessages.slice(-8);
        if (recent.length === 0) {
            lines.push(row(this.theme.fg("muted", "  No board posts yet.")));
        } else {
            for (const msg of recent) {
                const ch = msg.channel && msg.channel !== "main" ? ` [#${msg.channel}]` : "";
                const cleanText = String(msg.text || "").replace(/\s+/g, " ").trim();
                const prefix = `${this.theme.fg("muted", `#${msg.seq}`)} ${this.theme.fg("accent", msg.agent)}${this.theme.fg("dim", ch)}: `;
                lines.push(row(`${prefix}${this.theme.fg("text", cleanText)}`));
            }
        }

        lines.push(divider());
        if (this.notice) {
            const styledNotice = this.noticeIsError
                ? this.theme.fg("error", this.notice)
                : this.theme.fg("success", this.notice);
            lines.push(row(styledNotice));
        }
        lines.push(
            row(
                this.theme.fg(
                    "muted",
                    "↑/↓ select  ·  b open browser  ·  k kill worker  ·  x stop all  ·  r refresh  ·  q/Esc close",
                ),
            ),
        );
        lines.push(border(`╰${"─".repeat(boxWidth - 2)}╯`));
        return lines;
    }
}

export async function showSwarmOverlay(
    ctx: ExtensionCommandContext,
    actions: SwarmOverlayActions,
): Promise<void> {
    if (!ctx.hasUI) {
        return;
    }
    const initial = await actions.getSnapshot();
    await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) =>
            new SwarmOverlayComponent(tui, theme, actions, initial, done),
        {
            overlay: true,
            overlayOptions: {
                anchor: "center",
                width: "85%",
                minWidth: 50,
                maxHeight: "85%",
            },
        },
    );
}
