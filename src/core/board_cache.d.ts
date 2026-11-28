import type { BoardMessageLike } from "./channels.d.ts";
import type { BoardMessage, ChannelRecord, SwarmRoster } from "./types.ts";

export interface FileStat {
  mtime: number;
  size: number;
  ino: number;
}

export interface CachedBoardResult {
  msgs: BoardMessage[];
  epoch: number;
  mtime: number;
  size: number;
  ino: number;
}

export interface TranscriptSummary {
  steps: number;
  activity: string;
  activityKind: "tool" | "thinking" | "";
  last: {
    type: string;
    status: string;
    error: string;
  } | null;
  idle: boolean;
  replied: boolean;
  replyAsk: string;
  mtime: number;
}

export interface CachedTranscriptResult<TSummary = TranscriptSummary> {
  key: string;
  size?: number;
  mtime?: number;
  ino?: number;
  readOffset?: number;
  completeCount?: number;
  tailLines?: string[];
  isPartial?: boolean;
  summary: TSummary | null;
}

export interface DerivedBoard {
  fullKey: string;
  boardEpoch: number;
  rosterKey: string;
  rosterToken: string;
  channels: ChannelRecord[];
  messages: any[];
  posts: Map<string, { posts: number; lastPostSeq: number; lastPostTime: string; lastPostTs: number | null }>;
  edges: Map<string, { from: string; to: string; count: number; direct: number; viaAll: number }>;
  edgeList: Array<{ from: string; to: string; count: number; direct: number; viaAll: number }>;
  frameMap: Map<string, any>;
  posted: any[];
  summary: any;
}

export const NO_TRANSCRIPT: CachedTranscriptResult<null>;

export function statOf(path: string): FileStat;

export function readBoardCached(path: string): CachedBoardResult;

export function readTranscriptCached<TSummary = TranscriptSummary>(
  path: string,
  summarizeLines: (
    lines: string[],
    totalLines: number,
    mtime: number,
    isPartial?: boolean,
  ) => TSummary | null,
): CachedTranscriptResult<TSummary>;

export function parsePositiveInt(v: unknown): number;

export function findFirstUnreadSeq(
  snap: { messages: any[]; members: any[]; _summary?: any },
  member: string | null | undefined,
  unseenList: number[] | undefined,
  endOffset?: number,
): number;

export function narratorRefSeqs(attention: unknown): number[];

export function prefixViewKey(
  snap: { messages: any[]; members: any[]; view?: any; _viewRefs?: number[]; _summary?: any },
  endOffset: number,
): string;

export function buildPinnedMessages(
  snap: { messages: any[]; members: any[]; frames?: any[]; view?: any; _viewRefs?: number[]; _summary?: any },
  startOffset: number,
): any[];

export function buildTailFields(
  snap: { messages: any[]; members: any[]; channels?: ChannelRecord[]; frames?: any[]; view?: any; _viewRefs?: number[]; _summary?: any },
  tailCount: number,
): Record<string, any> | null;

export function sliceEarlierMessages(
  board: { rosterToken: string; messages: any[]; summary: any },
  query: Record<string, unknown>,
): {
  stale?: boolean;
  notFound?: boolean;
  rosterKey: string;
  offset?: number;
  before?: number;
  totalMessages?: number;
  messages?: any[];
};

export interface DerivedBoardHelpers {
  roleOf: (name: string, m: any) => string;
  isRoleWorker: (name: string, m: any) => boolean;
  boardTimeMs: (t: unknown) => number | null;
  channelAddressees: (
    roster: SwarmRoster,
    names: string[],
    msgs: BoardMessageLike[],
    channels: ChannelRecord[],
  ) => ((i: number, text: string) => { channels: string[]; members: string[] } | null) | null;
  appendPostedFrames?: ((frameMap: Map<string, any>, roster: SwarmRoster, msgs: BoardMessageLike[]) => void) | null;
  maxPostedFrames: number;
}

export function computeDerivedBoard(
  cacheId: string,
  boardKey: string,
  boardEpoch: number,
  roster: SwarmRoster,
  names: string[],
  msgs: BoardMessageLike[],
  remote: { channels?: ChannelRecord[] | null } | null,
  helpers: DerivedBoardHelpers,
): DerivedBoard;
