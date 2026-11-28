import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolvePiEntrypoint } from "../src/core/pi-launch.ts";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, "..");

const tempDirs = [];
function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-swarm-cli-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function queryPiRpc(extraEnv = {}) {
  const piEntry = resolvePiEntrypoint();
  const cwd = makeTmpDir();
  const proc = spawn(
    process.execPath,
    [piEntry, "--mode", "rpc", "--no-session", "-e", PACKAGE_ROOT],
    {
      cwd,
      env: {
        ...process.env,
        PI_SWARM_NO_BROWSER: "1",
        PI_SWARM_STORAGE_ROOT: cwd,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  let stdout = "";
  let stderr = "";
  const responses = new Map();

  proc.stdout.setEncoding("utf-8");
  proc.stdout.on("data", (chunk) => {
    stdout += chunk;
    const lines = stdout.split("\n");
    stdout = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "").trim();
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg?.type === "response" && typeof msg.id === "string") {
          responses.set(msg.id, msg);
        }
      } catch {
        // ignore non-json
      }
    }
  });

  proc.stderr.setEncoding("utf-8");
  proc.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const waitForId = (id, timeoutMs = 20_000) =>
    new Promise((resolveWait, rejectWait) => {
      const start = Date.now();
      const timer = setInterval(() => {
        if (responses.has(id)) {
          clearInterval(timer);
          resolveWait(responses.get(id));
          return;
        }
        if (proc.exitCode !== null) {
          clearInterval(timer);
          rejectWait(new Error(`pi exited early (${proc.exitCode}): ${stderr}`));
          return;
        }
        if (Date.now() - start > timeoutMs) {
          clearInterval(timer);
          rejectWait(new Error(`Timed out waiting for RPC response ${id}. stderr: ${stderr}`));
        }
      }, 30);
    });

  try {
    proc.stdin.write(JSON.stringify({ id: "req-state", type: "get_state" }) + "\n");
    const stateResp = await waitForId("req-state");
    proc.stdin.write(JSON.stringify({ id: "req-cmds", type: "get_commands" }) + "\n");
    const cmdsResp = await waitForId("req-cmds");
    return { stateResp, cmdsResp, stderr };
  } finally {
    try {
      proc.stdin.end();
      proc.kill("SIGTERM");
    } catch {}
    await new Promise((r) => {
      if (proc.exitCode !== null) return r();
      proc.once("exit", () => r());
      setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        r();
      }, 1500);
    });
  }
}

describe("Pi CLI integration smoke tests", () => {
  it("loads extension cleanly on `pi -e <pkg> --help`", async () => {
    const piEntry = resolvePiEntrypoint();
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [piEntry, "-e", PACKAGE_ROOT, "--help"],
      {
        cwd: PACKAGE_ROOT,
        windowsHide: true,
        timeout: 20_000,
      },
    );
    assert.match(stdout, /Usage:/);
    assert.equal(stderr.trim(), "");
  });

  it("spawns Pi in RPC coordinator mode and responds cleanly to get_state and get_commands", async () => {
    const { stateResp, cmdsResp, stderr } = await queryPiRpc();
    assert.equal(stderr.trim(), "");
    assert.equal(stateResp.success, true);
    assert.equal(typeof stateResp.data, "object");
    assert.equal(cmdsResp.success, true);
    assert.ok(
      Array.isArray(cmdsResp.data?.commands) &&
        cmdsResp.data.commands.some((c) => c.name === "swarm"),
      "Expected /swarm command to be registered",
    );
  });

  it("spawns Pi in RPC worker mode with zero extension load errors", async () => {
    const { stateResp, stderr } = await queryPiRpc({
      PI_SWARM_ROLE: "worker",
      PI_SWARM_MEMBER: "smoke-worker",
      PI_SWARM_NAME: "smoke-worker",
      PI_SWARM_CHANNELS: "main,backend",
    });
    assert.equal(stderr.trim(), "");
    assert.equal(stateResp.success, true);
    assert.equal(typeof stateResp.data, "object");
  });
});
