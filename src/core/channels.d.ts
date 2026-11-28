import type { BoardControl, ChannelRecord } from "./types.ts";

export type ChannelInfo = ChannelRecord;

export interface BoardMessageLike {
  seq?: number;
  agent?: string;
  text?: string;
  time?: string;
  channel?: string;
  control?: unknown;
}

export const MAIN = "main";
export const ALL = "*";

export function mentionsOf(
  text: string | undefined | null,
  names: string[],
): { mentions: string[]; all: boolean };

export function mentions(text: string | undefined | null, name: string): boolean;

export function channelOf(m: { channel?: string } | null | undefined): string;

export function controlOf(m: { control?: unknown } | null | undefined): BoardControl | null;

export function effectiveChannels(
  role: string | undefined | null,
  set: string[] | null | undefined,
  name?: string,
): string[];

export function channelsAt(
  name: string,
  current: string[] | null | undefined,
  msgs: BoardMessageLike[],
): Array<string[] | null>;

export function channelMentions(text: string | undefined | null): string[];

export function mentionsIn(
  text: string | undefined | null,
  name: string,
  set: string[],
  active: ((c: string) => boolean) | null | undefined,
): boolean;

export function activeAt(
  registry: ChannelRecord[] | null | undefined,
  msgs: BoardMessageLike[],
): Array<((c: string) => boolean) | null>;

export function seesIn(
  name: string,
  set: string[],
  msg: BoardMessageLike,
  active: ((c: string) => boolean) | null | undefined,
): boolean;

export function countsUnread(msg: BoardMessageLike): boolean;

export function memberView(
  name: string,
  role: string | undefined | null,
  current: string[] | null | undefined,
  msgs: BoardMessageLike[],
  registry: ChannelRecord[] | null | undefined,
): { visible: boolean[]; unread: boolean[] };

export function channelRegistry(msgs: BoardMessageLike[]): ChannelRecord[];

export function currentChannels(
  name: string,
  stored: string[] | null | undefined,
  msgs: BoardMessageLike[],
): string[] | null;

export function visibleUnread(
  name: string,
  role: string | undefined | null,
  current: string[] | null | undefined,
  msgs: BoardMessageLike[],
  lastRead: number,
  registry: ChannelRecord[] | null | undefined,
): number;
