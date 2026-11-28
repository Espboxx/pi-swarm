export type MemberRole = "coordinator" | "worker" | "monitor" | "narrator";
export type WakeMode = "" | "working" | "mentions" | "anything";
export type WorkspaceMode = "inherit" | "share" | "branch";
export type MemberState = "working" | "waiting" | "stopped" | "killed";

export type BoardControlOp = "create" | "archive" | "subscribe" | "unsubscribe";

export interface BoardControl {
  op: BoardControlOp;
  channel: string;
  topic?: string;
  members?: string[];
  prev?: Record<string, string[] | null>;
  next?: Record<string, string[] | null>;
}

export interface BoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  channel?: string;
  control?: BoardControl;
}

export interface ChannelRecord {
  name: string;
  topic: string;
  created_by: string;
  archived: boolean;
}

export interface SwarmMemberRecord {
  conversation_id: string;
  model: string;
  provider?: string;
  thinking_level?: string;
  role: MemberRole;
  wake_mode: WakeMode;
  wait_since: number;
  last_read_seq: number;
  last_nudged_seq: number;
  last_park_blocked_seq: number;
  killed: boolean;
  workspace_mode?: WorkspaceMode;
  workspace?: string;
  channels?: string[] | null;
  added_by?: string;
  session_file?: string;
}

export interface SwarmRoster {
  title: string;
  members: Record<string, SwarmMemberRecord>;
}

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmPlan {
  goal?: {
    title: string;
    line: string;
  };
  tasks?: Record<string, string>;
  threads?: SwarmPlanThread[];
}

export interface TranscriptToolCall {
  name: string;
  args?: Record<string, unknown>;
}

export interface TranscriptStep {
  type: "USER_INPUT" | "PLANNER_RESPONSE" | "GENERIC" | "ERROR_MESSAGE";
  step_index: number;
  thinking?: string;
  tool_calls?: TranscriptToolCall[];
  content?: string;
  status?: "DONE" | "ERROR" | "RUNNING";
  tool_name?: string;
  tool_call_id?: string;
  error?: string;
  timestamp?: string;
}

export interface SwarmModelInfo {
  id: string;
  provider: string;
  name?: string;
  displayName?: string;
  current?: boolean;
  scoped?: boolean;
  quota_remaining?: number | string;
  quota_resets?: string;
  quota_note?: string;
}

export type SwarmActionType =
  | "status"
  | "models"
  | "add"
  | "model"
  | "kill"
  | "title"
  | "channel";

export type ChannelActionOp =
  | "create"
  | "archive"
  | "subscribe"
  | "unsubscribe"
  | "list";

export interface SwarmActionParams {
  action: SwarmActionType;
  name?: string;
  brief?: string;
  model?: string;
  n?: number;
  tasks?: string[];
  fork?: string;
  workspace?: WorkspaceMode;
  channels?: string[];
  title?: string;
  all?: boolean;
  op?: ChannelActionOp;
  channel?: string;
  topic?: string;
}

export interface SwarmActionResult {
  ok: boolean;
  result?: any;
  error?: string;
}

export interface PostMessageResult {
  ok: boolean;
  seq?: number;
  channel?: string;
  woken?: string[];
  error?: string;
}

export interface ReadBoardOpts {
  since?: number;
  limit?: number;
  channel?: string;
  status?: boolean;
  seqs?: number[];
}

export interface ReadBoardResult {
  ok: boolean;
  head: number;
  messages?: BoardMessage[];
  status?: Record<string, MemberStatusInfo>;
  last_read_seq?: number;
  error?: string;
}

export interface WaitBoardOpts {
  since?: number;
  mentions_only?: boolean;
}

export interface WaitBoardResult {
  ok: boolean;
  parked: boolean;
  wake_mode?: WakeMode;
  messages?: BoardMessage[];
  head: number;
  error?: string;
}

export interface MemberStatusInfo {
  role: MemberRole;
  state: MemberState;
  conversation_id: string;
  model: string;
  provider?: string;
  wake_mode: WakeMode;
  wait_since: number;
  last_read_seq: number;
  last_post_seq?: number;
  last_post_time?: string;
  unread: number;
  killed: boolean;
  workspace_mode?: WorkspaceMode;
  workspace?: string;
  channels?: string[];
  added_by?: string;
}

export interface SwarmSnapshotMemberSummary {
  name: string;
  role: MemberRole;
  state: MemberState;
  model: string;
  provider?: string;
  unread: number;
  killed: boolean;
  workspace_mode?: WorkspaceMode;
  workspace?: string;
  channels?: string[];
}

export interface SwarmSnapshotSummary {
  swarmId: string;
  title: string;
  boardUrl: string;
  head: number;
  members: SwarmSnapshotMemberSummary[];
  latestPost?: BoardMessage | null;
}

export interface SwarmSummaryEntry {
  id: string;
  title: string;
  mtime: number;
  dir: string;
  head: number;
  memberCount: number;
  activeCount: number;
}
