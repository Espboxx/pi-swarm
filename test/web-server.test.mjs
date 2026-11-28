import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SwarmHub } from "../src/core/hub.ts";
import { normalizeHubOrigin, resolveHubEndpoint } from "../src/core/hub-url.ts";
import { appendTranscriptStep, ensureMemberDirs, writePlan } from "../src/core/storage.ts";
import { SwarmWebServer } from "../src/web/server.ts";

const tempDirs = [];
function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-swarm-web-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Valid 1x1 PNG pixel
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0aoAAAAASUVORK5CYII=",
  "base64",
);

async function setupFixture() {
  const storageRoot = makeTmpDir();
  const outsideFile = join(storageRoot, "..", "outside-secret.png");
  const token = "secret-bearer-token-123";
  const hub = new SwarmHub({
    swarmId: "fixture-swarm",
    cwd: storageRoot,
    storageRoot,
    token,
    coordinatorModel: "claude-sonnet",
    coordinatorProvider: "anthropic",
    disableSpawn: true,
  });

  await hub.handleSwarmAction("coordinator", { action: "title", title: "Fixture Web Swarm" });
  await hub.handleSwarmAction("coordinator", {
    action: "channel",
    op: "create",
    channel: "frontend",
    topic: "UI layout & assets",
  });
  await hub.handleSwarmAction("coordinator", {
    action: "add",
    name: "ui-worker",
    channels: ["frontend"],
    brief: "Implement UI layout and post a screenshot",
  });
  await hub.handleSwarmAction("coordinator", {
    action: "add",
    name: "verifier",
    brief: "Verify all routes",
  });

  const swarmDir = hub.getSwarmDir();
  const uiDirs = ensureMemberDirs(swarmDir, "ui-worker");
  const framePath = join(uiDirs.artifactDir, "header-fix.png");
  writeFileSync(framePath, PNG_1X1);

  // Plan with threads
  writePlan(swarmDir, {
    goal: { title: "Verify Swarm Web Server", line: "Serve board, transcripts, and frames cleanly." },
    tasks: {
      "ui-worker": "Build UI layout",
      verifier: "Run HTTP endpoint checks",
    },
    threads: [
      { id: "t-ui", title: "Frontend Board", goal: "Render board and screenshots.", tasks: ["ui-worker"] },
      { id: "t-qa", title: "Verification", goal: "Check APIs and security.", tasks: ["verifier"] },
    ],
  });

  // Coordinator transcript
  hub.recordCoordinatorStep({ type: "USER_INPUT", content: "Start fixture swarm" });
  hub.recordCoordinatorStep({
    type: "PLANNER_RESPONSE",
    thinking: "**Planning tasks**\nSplitting UI and QA",
    tool_calls: [{ name: "swarm", args: { action: "add", name: "ui-worker" } }],
    content: "Added workers.",
  });

  // ui-worker session JSONL fallback (no transcripts/ui-worker.jsonl written, testing parseSessionSteps)
  writeFileSync(
    uiDirs.sessionFile,
    [
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "Build UI layout" }] },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "**Inspecting CSS**\nChecking styles" },
            { type: "toolCall", name: "post_message", arguments: { text: "posted frame" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", toolName: "post_message", isError: false, content: [{ type: "text", text: "ok" }] },
      }),
    ].join("\n") + "\n",
    "utf-8",
  );

  // verifier transcript directly
  const vDirs = ensureMemberDirs(swarmDir, "verifier");
  appendTranscriptStep(vDirs.transcriptPath, { type: "USER_INPUT", step_index: 0, content: "Verify routes" });
  appendTranscriptStep(vDirs.transcriptPath, {
    type: "PLANNER_RESPONSE",
    step_index: 1,
    tool_calls: [{ name: "swarm_wait", args: { since: 2 } }],
  });
  appendTranscriptStep(vDirs.transcriptPath, { type: "GENERIC", step_index: 2, status: "DONE", tool_name: "swarm_wait" });

  // Board messages with mentions, channel, and Screenshot frame
  await hub.postMessage(
    "ui-worker",
    `Updated header styles @verifier\nScreenshot: ${framePath} | Header theme layout`,
    "frontend",
  );
  await hub.postMessage("verifier", "@coordinator [done] Verified screenshot and routes");

  const server = new SwarmWebServer({
    hub,
    storageRoot,
    token,
    host: "127.0.0.1",
    port: 0,
  });
  const started = await server.start();

  return { hub, server, url: started.url, token, storageRoot, framePath, outsideFile };
}

describe("SwarmWebServer — static UI, Board APIs, /api/frame security & /internal/* auth", () => {
  it("serves static assets, /api/swarm, /api/swarm/messages, /api/swarm/raw, /api/worker, and /api/swarms", async () => {
    const { hub, server, url, framePath } = await setupFixture();
    try {
      // Static assets
      for (const [path, expectedCt] of [
        ["/", "text/html"],
        ["/preload.js", "application/javascript"],
        ["/hive.js", "application/javascript"],
        ["/app.js", "application/javascript"],
        ["/styles.css", "text/css"],
        ["/hive.css", "text/css"],
        ["/logo.svg", "image/svg+xml"],
      ]) {
        const res = await fetch(`${url}${path}`);
        assert.equal(res.status, 200, `GET ${path} status`);
        assert.ok(res.headers.get("content-type")?.includes(expectedCt), `GET ${path} content-type`);
        const body = await res.text();
        assert.ok(body.length > 0, `GET ${path} non-empty`);
      }

      // /api/swarms
      const swarmsRes = await fetch(`${url}/api/swarms`);
      assert.equal(swarmsRes.status, 200);
      const swarmsData = await swarmsRes.json();
      assert.equal(swarmsData.active, "fixture-swarm");
      assert.equal(swarmsData.swarms.length, 1);
      assert.equal(swarmsData.swarms[0].title, "Fixture Web Swarm");
      assert.equal(swarmsData.swarms[0].memberCount, 3);

      // /api/swarm full snapshot
      const swarmRes = await fetch(`${url}/api/swarm?conversationId=fixture-swarm`);
      assert.equal(swarmRes.status, 200);
      const snap = await swarmRes.json();
      assert.equal(snap.swarm, "fixture-swarm");
      assert.equal(snap.title, "Fixture Web Swarm");
      assert.equal(snap.plan?.goal?.title, "Verify Swarm Web Server");
      assert.equal(snap.plan?.threads?.length, 2);
      assert.ok(Array.isArray(snap.channels) && snap.channels.some((c) => c.name === "frontend"));
      assert.ok(Array.isArray(snap.frames) && snap.frames.some((f) => f.path === framePath));
      assert.ok(snap.raw?.members && snap.raw?.board);
      assert.ok(snap.edges.some((e) => e.from === "ui-worker" && e.to === "verifier"));

      // ETag unchanged shortcut
      const etagRes = await fetch(`${url}/api/swarm?conversationId=fixture-swarm&etag=${encodeURIComponent(snap.etag)}`);
      const etagJson = await etagRes.json();
      assert.equal(etagJson.unchanged, true);

      // Tail + earlier pagination
      const tailRes = await fetch(`${url}/api/swarm?conversationId=fixture-swarm&omitRaw=1&tail=2`);
      const tailJson = await tailRes.json();
      assert.equal(tailJson.raw, undefined);
      assert.equal(tailJson.messages.length, 2);
      assert.ok(tailJson.rosterKey);
      assert.ok(tailJson.messagesOffset > 0);

      const firstTail = tailJson.messages[0];
      const earlierRes = await fetch(
        `${url}/api/swarm/messages?conversationId=fixture-swarm&rosterKey=${encodeURIComponent(tailJson.rosterKey)}&before=${tailJson.messagesOffset}&beforeSeq=${firstTail.seq}&limit=2`,
      );
      const earlierJson = await earlierRes.json();
      assert.equal(earlierJson.stale, undefined);
      assert.equal(earlierJson.messages.length, 2);

      // /api/swarm/raw
      const rawRes = await fetch(`${url}/api/swarm/raw?conversationId=fixture-swarm`);
      const rawJson = await rawRes.json();
      assert.ok(rawJson.raw.members.includes("Fixture Web Swarm"));
      assert.ok(rawJson.raw.board.includes("Header theme layout"));

      // /api/worker for coordinator (transcripts/coordinator.jsonl) and ui-worker (sessions/ui-worker.jsonl fallback)
      const coordWorkerRes = await fetch(`${url}/api/worker?swarmId=fixture-swarm&name=coordinator`);
      assert.equal(coordWorkerRes.status, 200);
      const coordWorker = await coordWorkerRes.json();
      assert.equal(coordWorker.ok, true);
      assert.equal(coordWorker.steps.length, 2);

      const uiWorkerRes = await fetch(`${url}/api/worker?swarmId=fixture-swarm&name=ui-worker`);
      assert.equal(uiWorkerRes.status, 200);
      const uiWorker = await uiWorkerRes.json();
      assert.equal(uiWorker.ok, true);
      assert.equal(uiWorker.steps.length, 3);
      assert.equal(uiWorker.steps[1].type, "PLANNER_RESPONSE");

      const missingWorkerRes = await fetch(`${url}/api/worker?swarmId=fixture-swarm&name=nonexistent`);
      assert.equal(missingWorkerRes.status, 404);
    } finally {
      await server.stop();
      await hub.shutdown();
    }
  });

  it("enforces /api/frame Windows path support + traversal rejection and /internal/* Bearer auth", async () => {
    const { hub, server, url, token, framePath, outsideFile } = await setupFixture();
    try {
      // Valid frame via Windows/POSIX absolute path
      const okFrame = await fetch(
        `${url}/api/frame?conversationId=fixture-swarm&path=${encodeURIComponent(framePath)}`,
      );
      assert.equal(okFrame.status, 200);
      assert.equal(okFrame.headers.get("content-type"), "image/png");
      const bytes = Buffer.from(await okFrame.arrayBuffer());
      assert.deepEqual(bytes, PNG_1X1);

      // Reject path traversal, encoded %, relative paths, and outside-storageRoot paths
      const traversalTargets = [
        join(hub.getSwarmDir(), "..", "outside-secret.png"),
        "artifacts/ui-worker/header-fix.png",
        `${framePath}%00.png`,
        outsideFile,
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
      ];
      for (const badPath of traversalTargets) {
        const badRes = await fetch(
          `${url}/api/frame?conversationId=fixture-swarm&path=${encodeURIComponent(badPath)}`,
        );
        assert.equal(badRes.status, 404, `Expected 404 for ${badPath}`);
      }

      // /internal/* Bearer token enforcement
      const noAuth = await fetch(`${url}/internal/health`);
      assert.equal(noAuth.status, 401);

      const wrongAuth = await fetch(`${url}/internal/post`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ caller: "verifier", text: "hi" }),
      });
      assert.equal(wrongAuth.status, 401);

      // Valid Bearer token works across internal endpoints
      const healthRes = await fetch(`${url}/internal/health`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(healthRes.status, 200);
      assert.equal((await healthRes.json()).swarmId, "fixture-swarm");

      const postRes = await fetch(`${url}/internal/post`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ caller: "verifier", text: "Internal RPC ok" }),
      });
      assert.equal(postRes.status, 200);
      const postJson = await postRes.json();
      assert.equal(postJson.ok, true);
      assert.ok(postJson.seq > 0);

      const readRes = await fetch(`${url}/internal/read`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ caller: "ui-worker", since: 0 }),
      });
      assert.equal(readRes.status, 200);
      const readJson = await readRes.json();
      assert.equal(readJson.ok, true);
      assert.ok(readJson.messages.some((m) => m.text === "Internal RPC ok"));

      const waitRes = await fetch(`${url}/internal/wait`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ caller: "verifier", since: readJson.head, mentions_only: true }),
      });
      assert.equal(waitRes.status, 200);
      const waitJson = await waitRes.json();
      assert.equal(waitJson.ok, true);
      assert.equal(waitJson.parked, true);

      // Regression: board URL with ?conversationId=... must never corrupt worker /internal/* RPCs
      const boardUrlWithQuery = `${url}/?conversationId=fixture-swarm`;
      hub.setBoardUrl(boardUrlWithQuery);
      assert.equal(hub.getBoardUrl(), boardUrlWithQuery);
      assert.equal(hub.getHubUrl(), url);
      assert.equal(normalizeHubOrigin(boardUrlWithQuery), url);
      assert.equal(resolveHubEndpoint(boardUrlWithQuery, "/internal/post"), `${url}/internal/post`);

      const querySafePost = await fetch(resolveHubEndpoint(boardUrlWithQuery, "/internal/post"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ caller: "verifier", text: "Query-stripped RPC ok" }),
      });
      assert.equal(querySafePost.status, 200);
      assert.equal((await querySafePost.json()).ok, true);
    } finally {
      await server.stop();
      await hub.shutdown();
    }
  });
});
