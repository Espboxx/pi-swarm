import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SwarmHub } from "../src/core/hub.ts";

const tempDirs = [];
function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-swarm-hub-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTestHub(extra = {}) {
  const root = makeTmpDir();
  const wakeEvents = [];
  const hub = new SwarmHub({
    swarmId: "hub-test-swarm",
    cwd: root,
    storageRoot: root,
    token: "test-token",
    coordinatorModel: "claude-sonnet",
    coordinatorProvider: "anthropic",
    disableSpawn: true,
    onWakeCoordinator: (wakeText, messages, reason) => {
      wakeEvents.push({ wakeText, messages, reason });
    },
    ...extra,
  });
  return { hub, root, wakeEvents };
}

describe("SwarmHub — lifecycle, channels, routing & wait", () => {
  it("supports title (coord-only), add (single/n/tasks/auto-role), status, and kill (ownership & group prefix)", async () => {
    const { hub } = createTestHub();
    try {
      // Single add + auto-role inference
      const addAlpha = await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "alpha",
        brief: "Build parser",
      });
      assert.equal(addAlpha.ok, true);
      assert.equal(addAlpha.result.added[0].name, "alpha");
      assert.equal(addAlpha.result.added[0].role, "worker");

      const addRoles = await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "narrator",
        brief: "Narrate progress",
      });
      assert.equal(addRoles.ok, true);
      assert.equal(addRoles.result.added[0].role, "narrator");

      const addMonitor = await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "monitor-2",
        brief: "Watch stalls",
      });
      assert.equal(addMonitor.ok, true);
      assert.equal(addMonitor.result.added[0].role, "monitor");

      // n=2 homogeneous group
      const addGroup = await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "shard",
        n: 2,
        brief: "Check files",
      });
      assert.equal(addGroup.ok, true);
      assert.deepEqual(
        addGroup.result.added.map((a) => a.name),
        ["shard-1", "shard-2"],
      );

      // tasks=[] sharded group
      const addTasks = await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "fix",
        tasks: ["module A", "module B"],
        brief: "Fix bugs",
      });
      assert.equal(addTasks.ok, true);
      assert.deepEqual(
        addTasks.result.added.map((a) => a.name),
        ["fix-1", "fix-2"],
      );

      // Title: worker rejected, coordinator accepted
      const workerTitle = await hub.handleSwarmAction("alpha", {
        action: "title",
        title: "Unauthorized",
      });
      assert.equal(workerTitle.ok, false);

      const coordTitle = await hub.handleSwarmAction("coordinator", {
        action: "title",
        title: "Parser & Fix Swarm",
      });
      assert.equal(coordTitle.ok, true);
      assert.equal(coordTitle.result.title, "Parser & Fix Swarm");

      // Helper added by alpha
      const addHelper = await hub.handleSwarmAction("alpha", {
        action: "add",
        name: "alpha-helper",
        brief: "Assist alpha",
      });
      assert.equal(addHelper.ok, true);

      // Status includes all members
      const statusRes = await hub.handleSwarmAction("coordinator", { action: "status" });
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.result.title, "Parser & Fix Swarm");
      assert.ok(statusRes.result.members["alpha-helper"]);
      assert.equal(statusRes.result.members["alpha-helper"].added_by, "alpha");

      // Kill permissions: alpha cannot kill shard-1, CAN kill alpha-helper
      const badKill = await hub.handleSwarmAction("alpha", { action: "kill", name: "shard-1" });
      assert.equal(badKill.ok, false);

      const goodHelperKill = await hub.handleSwarmAction("alpha", {
        action: "kill",
        name: "alpha-helper",
      });
      assert.equal(goodHelperKill.ok, true);
      assert.deepEqual(goodHelperKill.result.killed, ["alpha-helper"]);

      // Killed helper cannot act or post
      const deadPost = await hub.postMessage("alpha-helper", "still alive?");
      assert.equal(deadPost.ok, false);

      // Cannot kill coordinator
      const killCoord = await hub.handleSwarmAction("coordinator", {
        action: "kill",
        name: "coordinator",
      });
      assert.equal(killCoord.ok, false);

      // Group prefix kill by coordinator
      const killGroup = await hub.handleSwarmAction("coordinator", {
        action: "kill",
        name: "shard",
      });
      assert.equal(killGroup.ok, true);
      assert.deepEqual(killGroup.result.killed.sort(), ["shard-1", "shard-2"]);
    } finally {
      await hub.shutdown();
    }
  });

  it("handles channel ops, post_message wakeup routing, and swarm_wait immediate vs parked", async () => {
    const { hub, wakeEvents } = createTestHub();
    try {
      // Create channel
      const chCreate = await hub.handleSwarmAction("coordinator", {
        action: "channel",
        op: "create",
        channel: "backend",
        topic: "API & DB",
      });
      assert.equal(chCreate.ok, true);
      assert.equal(chCreate.result.channel, "backend");

      // Reserved channel rejected
      const badCh = await hub.handleSwarmAction("coordinator", {
        action: "channel",
        op: "create",
        channel: "main",
      });
      assert.equal(badCh.ok, false);

      await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "api-1",
        channels: ["backend"],
        brief: "Own API",
      });
      await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "api-2",
        brief: "Own docs",
      });
      await hub.handleSwarmAction("coordinator", {
        action: "add",
        name: "ui",
        brief: "Own UI",
      });

      // api-1 parks on mentions
      const wait1 = await hub.waitBoard("api-1", { mentions_only: true });
      assert.equal(wait1.ok, true);
      assert.equal(wait1.parked, true);
      assert.equal(wait1.wake_mode, "mentions");

      // api-2 has unread main brief for ui (#4), so mentions_only:false returns immediately first
      const wait2Immediate = await hub.waitBoard("api-2", { mentions_only: false });
      assert.equal(wait2Immediate.ok, true);
      assert.equal(wait2Immediate.parked, false);
      assert.equal(wait2Immediate.messages.length, 1);

      // After reading up to head, api-2 parks on anything
      const read2 = await hub.readBoard("api-2", { since: 0 });
      const wait2 = await hub.waitBoard("api-2", { since: read2.head, mentions_only: false });
      assert.equal(wait2.ok, true);
      assert.equal(wait2.parked, true);
      assert.equal(wait2.wake_mode, "anything");

      // ui parks on mentions
      const waitUi = await hub.waitBoard("ui", { mentions_only: true });
      assert.equal(waitUi.parked, true);

      // Post in #backend with @#backend: wakes api-1 (subscribed to backend), NOT api-2 (only main), NOT ui
      const postBackend = await hub.postMessage(
        "coordinator",
        "Check @#backend schema",
        "backend",
      );
      assert.equal(postBackend.ok, true);
      assert.equal(postBackend.channel, "backend");
      assert.deepEqual(postBackend.woken, ["api-1"]);

      // Subscribe ui to backend, then post @#backend again
      const subUi = await hub.handleSwarmAction("coordinator", {
        action: "channel",
        op: "subscribe",
        channel: "backend",
        name: "ui",
      });
      assert.equal(subUi.ok, true);

      // Park api-1 again (with since before postBackend? No, since head so it parks)
      const headNow = (await hub.readBoard("api-1", { status: true })).head;
      const parkAgain = await hub.waitBoard("api-1", { since: headNow, mentions_only: true });
      assert.equal(parkAgain.parked, true);

      // Post on main with @api prefix: wakes api-1 (mentions) AND api-2 (anything + prefix)
      const postPrefix = await hub.postMessage("coordinator", "@api sync up");
      assert.equal(postPrefix.ok, true);
      assert.ok(postPrefix.woken.includes("api-1"));
      assert.ok(postPrefix.woken.includes("api-2"));

      // Immediate return on waitBoard when matching unread exists after since=0
      const immediate = await hub.waitBoard("ui", { since: 0, mentions_only: true });
      assert.equal(immediate.ok, true);
      assert.equal(immediate.parked, false);
      assert.ok(immediate.messages.length >= 1);

      // Unsubscribe ui and archive backend
      const unsubUi = await hub.handleSwarmAction("coordinator", {
        action: "channel",
        op: "unsubscribe",
        channel: "backend",
        name: "ui",
      });
      assert.equal(unsubUi.ok, true);

      const archiveRes = await hub.handleSwarmAction("coordinator", {
        action: "channel",
        op: "archive",
        channel: "backend",
      });
      assert.equal(archiveRes.ok, true);

      // Posting to archived channel fails
      const postArchived = await hub.postMessage("coordinator", "too late", "backend");
      assert.equal(postArchived.ok, false);

      // Coordinator wake callback fires when worker posts @coordinator while coordinator is idle/parked
      const coordPark = await hub.waitBoard("coordinator", {
        since: (await hub.readBoard("coordinator", { status: true })).head,
        mentions_only: true,
      });
      assert.equal(coordPark.parked, true);

      const postToCoord = await hub.postMessage("api-1", "@coordinator [done] finished");
      assert.equal(postToCoord.ok, true);
      assert.ok(postToCoord.woken.includes("coordinator"));
      assert.equal(wakeEvents.length, 1);
      assert.match(wakeEvents[0].wakeText, /@api-1/);

      // Channel list reflects archived state
      const listRes = await hub.handleSwarmAction("coordinator", {
        action: "channel",
        op: "list",
      });
      assert.equal(listRes.ok, true);
      assert.equal(listRes.result.channels[0].name, "backend");
      assert.equal(listRes.result.channels[0].archived, true);
    } finally {
      await hub.shutdown();
    }
  });
});
