import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALL,
  MAIN,
  activeAt,
  channelMentions,
  channelRegistry,
  channelsAt,
  currentChannels,
  effectiveChannels,
  memberView,
  mentions,
  mentionsIn,
  mentionsOf,
  seesIn,
  visibleUnread,
} from "../src/core/channels.mjs";

describe("channels.mjs — mentions & channel visibility", () => {
  it("matches @name at word boundaries and rejects embedded @", () => {
    assert.equal(mentions("@alice please review", "alice"), true);
    assert.equal(mentions("ping @ALICE! check #4", "alice"), true);
    assert.equal(mentions("email bob@alice.com", "alice"), false);
    assert.equal(mentions("ping @alice_2", "alice"), false);
    assert.equal(mentions("ping @alice-bot", "alice"), false);

    const res = mentionsOf("@alice and @bob_1, not foo@carol", ["alice", "bob_1", "carol"]);
    assert.deepEqual(res.mentions, ["alice", "bob_1"]);
    assert.equal(res.all, false);
  });

  it("matches numbered @prefix for <prefix>-<digits> workers", () => {
    assert.equal(mentions("@worker check your slice", "worker-1"), true);
    assert.equal(mentions("@worker check your slice", "worker-2"), true);
    assert.equal(mentions("@worker-2 only you", "worker-1"), false);
    assert.equal(mentions("@worker-2 only you", "worker-2"), true);

    const res = mentionsOf("@shard finish up", ["shard-1", "shard-2", "reviewer"]);
    assert.deepEqual(res.mentions, ["shard-1", "shard-2"]);
  });

  it("matches @all for everyone", () => {
    assert.equal(mentions("@all freeze edits", "alice"), true);
    assert.equal(mentions("@all freeze edits", "coordinator"), true);
    const res = mentionsOf("Heads up @all!", ["alice", "bob"]);
    assert.equal(res.all, true);
    assert.deepEqual(res.mentions, []);
  });

  it("extracts @#channel mentions and routes via activeAt / mentionsIn", () => {
    assert.deepEqual(channelMentions("Check @#Parser, @#parser, @#main and @#ui-kit!"), [
      "parser",
      "main",
      "ui-kit",
    ]);

    const msgs = [
      { seq: 1, agent: "coordinator", text: "hi @#parser" },
      { seq: 2, agent: "coordinator", text: "Created #parser", control: { op: "create", channel: "parser", topic: "Parser work" } },
      { seq: 3, agent: "alice", text: "Joined", control: { op: "subscribe", channel: "parser", members: ["alice"], prev: { alice: null }, next: { alice: ["parser"] } } },
      { seq: 4, agent: "coordinator", text: "Need @#parser update" },
      { seq: 5, agent: "coordinator", text: "Need @#main update" },
      { seq: 6, agent: "coordinator", text: "Archived", control: { op: "archive", channel: "parser" } },
      { seq: 7, agent: "coordinator", text: "After archive @#parser" },
    ];

    const reg = channelRegistry(msgs);
    assert.equal(reg.length, 1);
    assert.equal(reg[0].name, "parser");
    assert.equal(reg[0].archived, true);

    const active = activeAt(reg, msgs);
    // Before create (#1): inactive
    assert.equal(mentionsIn(msgs[0].text, "alice", ["parser"], active[0]), false);
    // After create & subscribe (#4): active
    assert.equal(mentionsIn(msgs[3].text, "alice", ["parser"], active[3]), true);
    assert.equal(mentionsIn(msgs[3].text, "bob", [], active[3]), false);
    // Coordinator sees all channels via "*"
    assert.equal(mentionsIn(msgs[3].text, "coordinator", effectiveChannels("coordinator", null, "coordinator"), active[3]), true);
    // @#main calls on nobody
    assert.equal(mentionsIn(msgs[4].text, "alice", ["parser"], active[4]), false);
    assert.equal(mentionsIn(msgs[4].text, "coordinator", [ALL], active[4]), false);
    // After archive (#7): inactive even if subscribed
    assert.equal(mentionsIn(msgs[6].text, "alice", ["parser"], active[6]), false);
  });

  it("preserves historical visibility across subscribe/unsubscribe/archive and computes visibleUnread", () => {
    const msgs = [
      { seq: 1, agent: "coordinator", text: "Welcome on main" },
      { seq: 2, agent: "coordinator", text: "create", control: { op: "create", channel: "ui" } },
      { seq: 3, agent: "bob", channel: "ui", text: "Before alice joined" },
      { seq: 4, agent: "coordinator", text: "sub", control: { op: "subscribe", channel: "ui", members: ["alice"], prev: { alice: null }, next: { alice: ["ui"] } } },
      { seq: 5, agent: "bob", channel: "ui", text: "While alice subscribed" },
      { seq: 6, agent: "alice", channel: "ui", text: "Alice own post" },
      { seq: 7, agent: "coordinator", text: "unsub", control: { op: "unsubscribe", channel: "ui", members: ["alice"], prev: { alice: ["ui"] }, next: { alice: null } } },
      { seq: 8, agent: "bob", channel: "ui", text: "After alice left" },
      { seq: 9, agent: "bob", channel: "ui", text: "@alice check this post" },
      { seq: 10, agent: "coordinator", text: "arch", control: { op: "archive", channel: "ui" } },
      { seq: 11, agent: "bob", channel: "ui", text: "In archived channel" },
    ];

    const reg = channelRegistry(msgs);
    const storedNow = currentChannels("alice", null, msgs);
    assert.equal(storedNow, null);

    const sets = channelsAt("alice", storedNow, msgs);
    assert.equal(sets[2], null);
    assert.deepEqual(sets[4], ["ui"]);
    assert.equal(sets[7], null);

    const view = memberView("alice", "worker", storedNow, msgs, reg);
    // seq 1 (main): visible & unread
    assert.equal(view.visible[0], true);
    assert.equal(view.unread[0], true);
    // seq 2 (control): visible (main) & NOT unread
    assert.equal(view.visible[1], true);
    assert.equal(view.unread[1], false);
    // seq 3 (ui before subscribe): NOT visible
    assert.equal(view.visible[2], false);
    // seq 5 (ui while subscribed): visible & unread
    assert.equal(view.visible[4], true);
    assert.equal(view.unread[4], true);
    // seq 6 (alice's own post): visible
    assert.equal(view.visible[5], true);
    // seq 8 (ui after unsubscribe, no mention): NOT visible
    assert.equal(view.visible[7], false);
    // seq 9 (ui after unsubscribe, @alice mention): visible & unread
    assert.equal(view.visible[8], true);
    assert.equal(view.unread[8], true);
    // seq 11 (archived ui, unsubscribed, no mention): NOT visible
    assert.equal(view.visible[10], false);

    // Total unread after lastRead=0 (note: memberView.unread includes alice's own seq 6 if countsUnread only checks !control)
    assert.equal(visibleUnread("alice", "worker", storedNow, msgs, 0, reg), 4);
    // After lastRead=5: seq 6 (own) + seq 9 (@alice) => 2
    assert.equal(visibleUnread("alice", "worker", storedNow, msgs, 5, reg), 2);
    // After lastRead=9: 0
    assert.equal(visibleUnread("alice", "worker", storedNow, msgs, 9, reg), 0);

    // Role workers (narrator, monitor, narrator-2) default to [*]
    assert.deepEqual(effectiveChannels("worker", null, "narrator-2"), [ALL]);
    assert.equal(seesIn("narrator-2", [ALL], { seq: 11, agent: "bob", channel: "ui", text: "msg" }, null), true);
    assert.equal(MAIN, "main");
  });
});
