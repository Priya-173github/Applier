/** Start / stop the worker from the panel (server side only). */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, kvGet, kvSet } from "./db";

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** PID of the running worker (whether started here or from a terminal), or null. */
export function workerPid(): number | null {
  const pid = kvGet<number>("worker_pid", 0);
  return pid && alive(pid) ? pid : null;
}

export function startWorker(): "started" | "already running" {
  if (workerPid()) return "already running";
  const root = process.cwd();
  const log = fs.openSync(path.join(DATA_DIR, "worker.log"), "a");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(__NEXT|NEXT_|TURBOPACK|NODE_ENV$)/.test(k))) as NodeJS.ProcessEnv;
  const tsx = path.join(root, "node_modules/.bin/tsx");
  // caffeinate keeps the Mac awake while the worker runs (same as `caffeinate -i npm run worker`).
  const [cmd, args]: [string, string[]] = fs.existsSync("/usr/bin/caffeinate") ? ["/usr/bin/caffeinate", ["-i", tsx, "worker/index.ts"]] : [tsx, ["worker/index.ts"]];
  const child = spawn(cmd, args, { cwd: root, env, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  fs.closeSync(log);
  return "started";
}

/** Stops the worker gracefully (it closes its Chrome window first). */
export function stopWorker(): boolean {
  const pid = workerPid();
  if (!pid) return false;
  process.kill(pid, "SIGINT");
  kvSet("worker_stopping", Date.now());
  return true;
}
