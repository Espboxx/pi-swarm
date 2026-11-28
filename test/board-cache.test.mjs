import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPinnedMessages,
  buildTailFields,
  computeDerivedBoard,
  findFirstUnreadSeq,
  readBoardCached,
  sliceEarlierMessages,
} from "../src/core/board_cache.mjs";
import { MAIN } from "../src/core/channels.mjs";

const tempDirs = [];
function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-swarm-bcache-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeMsg(seq, agent, text, extra = {}) {
  return {
    seq,
    agent,
    text,
    time: `2026-11-28 10:00:${String(seq % 60).padStart(2, "0")}`,
    ...extra,
  };
}

describe("board_cache.mjs — incremental reads, tail pinning & pagination", () => {
  it("reads missing, initial, incrementally appended, and truncated board.jsonl files", () => {
    const dir = makeTmpDir();
    const boardPath = join(dir, "board.jsonl");

    const missing = readBoardCached(boardPath);
    assert.deepEqual(missing.msgs, []);
    assert.equal(missing.epoch, 0);
    assert.equal(missing.size, -1);

    // Write 2 complete lines + 1 torn/un-newlined line
    writeFileSync(
      boardPath,
      [
        JSON.stringify(makeMsg(1, "coordinator", "@alice start")),
        JSON.stringify(makeMsg(2, "alice", "working")),
      ].join("\n") + "\n",
      "utf-8",
    );

    const first = readBoardCached(boardPath);
    assert.equal(first.msgs.length, 2);
    assert.ok(first.epoch > 0);
    const epoch1 = first.epoch;

    // Immediate re-read hits cache
    const hit = readBoardCached(boardPath);
    assert.equal(hit.msgs.length, 2);
    assert.equal(hit.epoch, epoch1);

    // Append complete line: incremental append keeps epoch stable
    appendFileSync(boardPath, JSON.stringify(makeMsg(3, "alice", "@coordinator [done]")) + "\n", "utf-8");
    const appended = readBoardCached(boardPath);
    assert.equal(appended.msgs.length, 3);
    assert.equal(appended.epoch, epoch1);
    assert.equal(appended.msgs[2].seq, 3);

    // Rewrite/truncate file: epoch bumps and reflects new content
    writeFileSync(boardPath, JSON.stringify(makeMsg(1, "coordinator", "reset")) + "\n", "utf-8");
    const reset = readBoardCached(boardPath);
    assert.equal(reset.msgs.length, 1);
    assert.equal(reset.msgs[0].text, "reset");
    assert.ok(reset.epoch > epoch1);
  });

  it("builds tail=N fields with pinnedMessages and slices earlier messages with pagination", () => {
    const roster = {
      title: "Cache Test",
      members: {
        coordinator: { role: "coordinator", killed: false, wake_mode: "working", wait_since: 0, last_read_seq: 1 },
        alice: { role: "worker", killed: false, wake_mode: "working", wait_since: 2, last_read_seq: 2 },
        bob: { role: "worker", killed: false, wake_mode: "mentions", wait_since: 8, last_read_seq: 8 },
        narrator: { role: "narrator", killed: false, wake_mode: "mentions", wait_since: 8, last_read_seq: 8 },
      },
    };
    const names = Object.keys(roster.members);
    const rawMsgs = [
      makeMsg(1, "coordinator", "@alice Build core module"),
      makeMsg(2, "coordinator", "@bob Build UI module"),
      makeMsg(3, "alice", "Started core work\nScreenshot: C:\\swarms\\test\\artifacts\\alice\\step1.png | Initial frame"),
      makeMsg(4, "bob", "Started UI work"),
      makeMsg(5, "alice", "Progress 1"),
      makeMsg(6, "bob", "Progress 2"),
      makeMsg(7, "coordinator", "@alice Please check edge case"),
      makeMsg(8, "ghost", "External note"),
      makeMsg(9, "bob", "Progress 3"),
      makeMsg(10, "coordinator", "Final check"),
    ];

    const derived = computeDerivedBoard(
      "test-cache-id",
      "k1",
      1,
      roster,
      names,
      rawMsgs,
      null,
      {
        roleOf: (n, m) => m?.role || (n === "narrator" ? "narrator" : "worker"),
        isRoleWorker: (n, m) => m?.role === "narrator" || n === "narrator",
        boardTimeMs: (t) => Date.parse(String(t).replace(" ", "T")),
        channelAddressees: () => null,
        appendPostedFrames: (out, _r, msgs) => {
          for (const m of msgs) {
            const match = /Screenshot:\s*([^\s|]+)\s*\|\s*(.+)/i.exec(m.text || "");
            if (match) out.set(match[1], { path: match[1], seq: m.seq, caption: match[2] });
          }
        },
        maxPostedFrames: 24,
      },
    );

    const snap = {
      messages: derived.messages,
      members: [
        { name: "coordinator", role: "coordinator", status: "working", killed: false, wait_since: 0, last_read_seq: 1 },
        { name: "alice", role: "worker", status: "working", killed: false, wait_since: 2, last_read_seq: 2 },
        { name: "bob", role: "worker", status: "waiting", killed: false, wait_since: 8, last_read_seq: 8 },
        { name: "narrator", role: "narrator", narrator: true, roleWorker: true, status: "waiting", killed: false, wait_since: 8, last_read_seq: 8 },
      ],
      frames: derived.posted,
      view: {
        json: {
          attention: [{ seq: 4, refs: [{ seq: 4 }] }],
          reel: { frames: [{ path: "D:/swarms/test/artifacts/alice/step1.png", seq: 3 }] },
        },
      },
      _summary: derived.summary,
    };

    // Tail of 2 => [seq 9, seq 10], startOffset = 8
    const tailFields = buildTailFields(snap, 2);
    assert.ok(tailFields);
    assert.equal(tailFields.messages.length, 2);
    assert.equal(tailFields.messagesOffset, 8);
    assert.equal(tailFields.totalMessages, 10);
    assert.equal(tailFields.nonControlCount, 10);
    assert.deepEqual(tailFields.extraPosters, ["ghost"]);

    const pinnedSeqs = tailFields.pinnedMessages.map((m) => m.seq);
    // Must pin firstTeamIdx (1), first briefs (1,2), lastTeamMsgIdx (alice=7, ghost=8, coord=10 omitted so 8),
    // active wakeup for alice (7), narrator ref (4), reel frame (3).
    for (const expectedSeq of [1, 2, 3, 4, 7, 8]) {
      assert.ok(pinnedSeqs.includes(expectedSeq), `expected seq ${expectedSeq} to be pinned (got ${pinnedSeqs})`);
    }
    assert.deepEqual(
      buildPinnedMessages(snap, 8).map((m) => m.seq),
      pinnedSeqs,
    );

    // First unread seq for coordinator (last_read_seq=1) in omitted prefix [0..8) is seq 3 (since seq 2 is coordinator's own post)
    assert.equal(findFirstUnreadSeq(snap, "coordinator", undefined, 8), 3);

    // Paginate earlier messages before index 8 (seq 9)
    const page1 = sliceEarlierMessages(derived, {
      rosterKey: derived.rosterToken,
      before: "8",
      beforeSeq: "9",
      limit: "3",
    });
    assert.equal(page1.stale, undefined);
    assert.equal(page1.offset, 5);
    assert.equal(page1.before, 8);
    assert.deepEqual(page1.messages.map((m) => m.seq), [6, 7, 8]);

    // fromSeq pagination reaches back to seq 3 in chunks of 3 -> start = 8 - ceil((8-2)/3)*3 = 2 (seq 3)
    const pageFrom = sliceEarlierMessages(derived, {
      rosterKey: derived.rosterToken,
      before: "8",
      beforeSeq: "9",
      limit: "3",
      fromSeq: "3",
    });
    assert.equal(pageFrom.offset, 2);
    assert.deepEqual(pageFrom.messages.map((m) => m.seq), [3, 4, 5, 6, 7, 8]);

    // Stale token or mismatched beforeSeq fails closed
    const stale = sliceEarlierMessages(derived, {
      rosterKey: "wrong-token",
      before: "8",
      beforeSeq: "9",
      limit: "3",
    });
    assert.equal(stale.stale, true);
    assert.equal(MAIN, "main");
  });
});
