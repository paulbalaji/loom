import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";

const exec = promisify(execFile);

// macOS and Linux report RSS in KiB. A shared page counts once per process.
// Request only numbers, never other processes' arguments or command names.
async function treeKiB(root) {
  const { stdout } = await exec("ps", ["-A", "-o", "pid=,ppid=,rss="], {
    timeout: 5000,
  });
  const children = new Map();
  const rss = new Map();
  for (const line of stdout.trim().split("\n")) {
    const [pid, parent, size] = line.trim().split(/\s+/).map(Number);
    rss.set(pid, size);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const tree = [root];
  let total = 0;
  for (const pid of tree) {
    total += rss.get(pid) ?? 0;
    tree.push(...(children.get(pid) ?? []));
  }
  return total;
}

export async function measureStartup(entry, args) {
  const started = performance.now();
  const child = spawn(process.execPath, [entry, ...args], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  child.stdin.end();
  child.stdout.resume();
  child.stderr.resume();

  const { promise, resolve, reject } = Promise.withResolvers();
  let peakKiB = 0,
    startupMs,
    stopping = false,
    timer;
  // Isolate the process group so a failed benchmark cannot orphan workerd.
  let killed = false;
  function cleanup() {
    if (!child.pid || killed) return;
    try {
      process.kill(-child.pid, "SIGKILL");
      killed = true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  const timeout = setTimeout(
    () => reject(new Error("Search benchmark timed out")),
    60_000,
  );
  const signals = ["exit", "SIGINT", "SIGTERM"];
  for (const signal of signals) process.once(signal, cleanup);
  child.on("error", reject);
  child.once("exit", (code, signal) => {
    if (!stopping || code !== 0)
      reject(
        new Error("Search child exited unexpectedly: " + (signal ?? code)),
      );
    else resolve({ startupMs, peakKiB });
  });

  async function sample() {
    peakKiB = Math.max(await treeKiB(child.pid), peakKiB);
  }
  let reading;
  function poll() {
    if (stopping) return;
    reading = sample();
    reading.then(() => {
      if (!stopping) timer = setTimeout(poll, 20);
    }, reject);
  }
  async function exchange() {
    const [ready] = await once(child, "message");
    startupMs = performance.now() - started;
    if (!ready?.ready) throw new Error("Expected ready");
    child.send("start");
    const [done] = await once(child, "message");
    if (!done?.done) throw new Error("Expected done");
    // Include the final resident set even when queries finish between polls.
    clearTimeout(timer);
    await Promise.all([reading, sample()]);
    if (!Number.isFinite(peakKiB) || peakKiB <= 0)
      throw new Error("Missing RSS samples");
    stopping = true;
    child.send("stop");
  }
  try {
    exchange().catch(reject);
    poll();
    const result = await promise;
    killed = true; // Normal exit already closed the service and reaped its children.
    return result;
  } finally {
    stopping = true;
    clearTimeout(timer);
    clearTimeout(timeout);
    for (const signal of signals) process.off(signal, cleanup);
    cleanup();
  }
}
