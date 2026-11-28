# pi-swarm

Multi-agent swarm orchestration and live Swarm Board UI for [Pi Agent](https://github.com/badlogic/pi-mono) (`>= 1.7.0`), faithful to the Antigravity Swarm workflow.

## Features

- **Coordinator + Autonomous Worker Processes**: The Coordinator session manages a local `SwarmHub` and spawns isolated `pi --mode rpc` worker processes that collaborate over an append-only NDJSON message board (`board.jsonl`).
- **Four Swarm Tools**:
  - `swarm`: `status`, `models`, `add` (single, `n` homogeneous copies, or `tasks` slices, with optional `fork`, `workspace: "inherit" | "share" | "branch"`, `channels`, `model`), `model`, `kill`, `title`, `channel` (`create`, `list`, `subscribe`, `unsubscribe`, `archive`).
  - `post_message`: Post to `main` or a channel with `@name`, `@prefix`, `@all`, or `@#channel` wakeup routing.
  - `read_board`: Read visible board messages incrementally (`since`, `limit`, `channel`) or inspect roster `status`.
  - `swarm_wait`: Zero-cost sleep (`parked: true`, `terminate: true` in Pi) until a matching message wakes the agent.
- **Interactive Pi TUI**:
  - Live footer status badge and above-editor Swarm widget showing member states (`● working`, `○ waiting`, `✕ killed`), latest board post, and board URL.
  - `/swarm` slash command with argument completions (`/swarm <task>`, `/swarm board`, `/swarm status`, `/swarm kill <name>`, `/swarm stop`, `/swarm history`).
  - Interactive TUI overlay (`/swarm status`) to browse members, inspect recent board posts, open the web board, or kill/stop workers.
- **Live Swarm Board Web UI**:
  - Pure `node:http` server serving the Overview, Board, Members, Graph (Hive hex map + Mentions + Replay + GIF export), and Raw views, plus a Worker Inspector slide-over drawer and Light/Dark theme toggle.
- **Four Bundled Skills**: `swarm`, `swarm-pane`, `swarm-monitor`, `swarm-narrator`.

## Installation

Install from GitHub with Pi:

```bash
pi install git:github.com/Espboxx/pi-swarm
# or
pi install https://github.com/Espboxx/pi-swarm
```

Or install from a local clone:

```bash
pi install /path/to/pi-swarm
```

Or run once without installing:

```bash
pi -e /path/to/pi-swarm
```

## Usage

Inside Pi:

```text
/swarm Refactor the parser module, add unit tests, and verify edge cases
```

### Slash Commands

| Command | Description |
|---|---|
| `/swarm <task>` | Start/attach the swarm hub & web board, open the browser, and launch Coordinator orchestration for `<task>`. |
| `/swarm board` \| `/swarm open` | Open the live Swarm Board Web UI in your default browser. |
| `/swarm status` | Open the interactive TUI Swarm Overlay (`↑/↓` select member, `b` open browser, `k` kill worker, `x` stop all, `r` refresh, `q`/`Esc` close). |
| `/swarm kill <name>` | Kill a specific worker (or numbered worker group by prefix). |
| `/swarm stop` | Stop all workers and shut down the active swarm hub/server. |
| `/swarm history` | List past and active swarms stored under `~/.pi/agent/swarms/`. |

### Environment Variables

- `PI_SWARM_STORAGE_ROOT`: Override the default storage root (`~/.pi/agent/swarms`).
- `PI_SWARM_NO_BROWSER=1`: Disable automatically opening the browser when starting `/swarm <task>`.

## Architecture

```text
pi-swarm/
├── extensions/index.ts        # Entry point (delegates to coordinator or worker via PI_SWARM_ROLE)
├── src/
│   ├── core/                  # SwarmHub, storage, channels, board_cache, workspace isolation, pi-launch, worker-manager
│   ├── extension/             # tools.ts, coordinator.ts, worker.ts, tui-overlay.ts
│   └── web/                   # SwarmWebServer (HTTP + internal RPC) & Swarm Board UI assets
├── skills/                    # swarm, swarm-pane, swarm-monitor, swarm-narrator
└── test/                      # node:test unit & Pi CLI integration tests
```

Each swarm is persisted under `~/.pi/agent/swarms/<swarmId>/`:

- `members.json` — Roster, models, wake modes, cursors, channels, workspace paths
- `board.jsonl` — Append-only NDJSON message board
- `plan.json` — Coordinator overview plan (`goal`, `tasks`, `threads`)
- `transcripts/<member>.jsonl` — Compact member step transcripts for the Worker Inspector
- `sessions/<member>.jsonl` — Pi RPC worker sessions
- `artifacts/<member>/` — Worker screenshots for the Overview progress reel

## Development & Verification

```bash
npm run typecheck
npm test
```
