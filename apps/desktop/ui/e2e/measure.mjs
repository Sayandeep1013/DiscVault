// T1.5 measurement gate (ARCHITECTURE §5.3, §8): idle memory and CPU of
// DiscVaultNext.exe and its WebView2 process tree, in three states:
//   open    window shown on the file list, idle 30 s
//   after-upload  the window open after a 20 MiB upload finished (its row
//           under Finished): the owner's state on 16 Dec, idle 30 s
//   hidden  closed to the tray (window hidden, WebView2 memory target low), idle 30 s
//   tray    2 min after the close: the webview was destroyed at 60 s, idle 30 s
// Runs the test-hooks build against the fake server (so the list is real and
// no real server is touched), without remote debugging.
//
//   node e2e/measure.mjs <out.json>      (DISCVAULT_NEXT_EXE = the exe)
//
// Memory is summed over the process tree three ways: working set (counts the
// pages WebView2's processes share once per process, so it overstates),
// private working set (what Task Manager's Memory column shows; the fairest
// sum) and private bytes (committed). CPU is the tree's user + kernel time
// over the 30 s window, as a share of one core, also per process.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeServer } from "./fake-server.mjs";

const exe = process.env.DISCVAULT_NEXT_EXE;
const out = process.argv[2] ?? "measure.json";
if (!exe) throw new Error("Set DISCVAULT_NEXT_EXE");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MiB = 1024 * 1024;

/** Every process under `root` (and itself), from one WMI query. */
function tree(root) {
  const ps = [
    "-NoProfile",
    "-Command",
    "@{ procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,UserModeTime,KernelModeTime); " +
      "perf = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess,WorkingSetPrivate) } | ConvertTo-Json -Compress -Depth 3",
  ];
  const got = JSON.parse(execFileSync("powershell", ps, { encoding: "utf8", maxBuffer: 64 * MiB }));
  const all = got.procs;
  const privateWs = new Map(got.perf.map((p) => [p.IDProcess, Number(p.WorkingSetPrivate)]));
  const kids = new Map();
  for (const p of all) {
    if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []);
    kids.get(p.ParentProcessId).push(p);
  }
  const found = all.filter((p) => p.ProcessId === root);
  for (let i = 0; i < found.length; i++) {
    for (const k of kids.get(found[i].ProcessId) ?? []) if (k.ProcessId !== found[i].ProcessId) found.push(k);
  }
  return found.map((p) => ({
    pid: p.ProcessId,
    name: p.Name,
    ws: Number(p.WorkingSetSize),
    pws: privateWs.get(p.ProcessId) ?? 0,
    priv: Number(p.PrivatePageCount),
    cpu100ns: Number(p.UserModeTime) + Number(p.KernelModeTime),
  }));
}

function sample(root) {
  const procs = tree(root);
  return {
    at: Date.now(),
    procs,
    ws: procs.reduce((n, p) => n + p.ws, 0),
    pws: procs.reduce((n, p) => n + p.pws, 0),
    priv: procs.reduce((n, p) => n + p.priv, 0),
    cpu100ns: procs.reduce((n, p) => n + p.cpu100ns, 0),
  };
}

/** Idle for `ms`, then the state's numbers. CPU counts processes alive at both ends. */
async function measure(root, label, ms) {
  const a = sample(root);
  await sleep(ms);
  const b = sample(root);
  const before = new Map(a.procs.map((p) => [p.pid, p.cpu100ns]));
  const secs = (b.at - a.at) / 1000;
  const pct = (p) => ((p.cpu100ns - (before.get(p.pid) ?? p.cpu100ns)) / 1e7 / secs) * 100;
  const cpu = b.procs.reduce((n, p) => n + pct(p), 0);
  const result = {
    state: label,
    seconds: secs,
    processes: b.procs.length,
    workingSetMiB: +(b.ws / MiB).toFixed(1),
    privateWorkingSetMiB: +(b.pws / MiB).toFixed(1),
    privateMiB: +(b.priv / MiB).toFixed(1),
    exeWorkingSetMiB: +((b.procs.find((p) => p.pid === root)?.ws ?? 0) / MiB).toFixed(1),
    cpuPercentOfOneCore: +cpu.toFixed(3),
    byProcess: b.procs.map((p) => ({
      name: p.name,
      pid: p.pid,
      workingSetMiB: +(p.ws / MiB).toFixed(1),
      privateWorkingSetMiB: +(p.pws / MiB).toFixed(1),
      privateMiB: +(p.priv / MiB).toFixed(1),
      cpuPercent: +pct(p).toFixed(3),
    })),
  };
  console.log(JSON.stringify({ ...result, byProcess: undefined }));
  return result;
}

function closeWindow(pid) {
  // WM_CLOSE to the main window: the shell hides it to the tray
  execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).CloseMainWindow() | Out-Null`]);
}

const server = await startFakeServer({ pieceDelayMs: 0 });
const dataDir = mkdtempSync(join(tmpdir(), "dvnext-measure-"));
// the upload for "after-upload": started by the test-hooks build 150 s after
// the page's start, so after "open" has ended (at most 30 + 60 + 30 s and two
// samples after launch). At 62 s it fell inside "open" once the start-up wait
// below pushed that state later: its 6 requests were the upload, not idle.
const UPLOAD_AFTER_SECS = 150;
const upload = join(dataDir, "measure-upload.bin");
writeFileSync(upload, Buffer.alloc(20 * MiB, 7));
const child = spawn(exe, [], {
  env: {
    ...process.env,
    DISCVAULT_PROFILE: "measure",
    DISCVAULT_DATA_DIR: dataDir,
    DISCVAULT_SERVER: server.url,
    DISCVAULT_DISCORD_API: server.url,
    DISCVAULT_TEST_SESSION: "measure-device-session",
    DISCVAULT_TEST_UPLOAD: upload,
    DISCVAULT_TEST_UPLOAD_AFTER_SECS: String(UPLOAD_AFTER_SECS),
  },
  stdio: "ignore",
});
const pid = child.pid;
const results = { exe, startedAt: new Date().toISOString(), states: [] };
try {
  await sleep(30_000); // start, first paint, the library read, WebView2's first-run work
  // On a slow VM the page can start late; wait for the start-up reads to end
  // (10 s without a request, at most 60 s more) so "open" measures idle.
  for (let quietSince = Date.now(), seen = server.stats().requests, until = Date.now() + 60_000; Date.now() < until; ) {
    await sleep(500);
    const now = server.stats().requests;
    if (now !== seen) {
      seen = now;
      quietSince = Date.now();
    } else if (seen > 0 && Date.now() - quietSince >= 10_000) break;
  }
  const requests = server.stats().requests;
  // Only the page's start command makes the engine call the server, so no
  // requests by now means the page never ran: the numbers would be of a blank
  // webview, and the job fails below.
  results.pageStarted = requests > 0;
  results.states.push(await measure(pid, "open", 30_000));
  results.serverRequestsWhileOpenIdle = server.stats().requests - requests;
  // a piece posted by now means the upload ran inside "open": not idle
  results.uploadBeganWhileOpen = server.stats().posted > 0;
  const uploadBy = Date.now() + (UPLOAD_AFTER_SECS + 60) * 1000;
  while (server.stats().saved < 1 && Date.now() < uploadBy) await sleep(500);
  results.uploadFinished = server.stats().saved >= 1;
  await sleep(15_000); // the refresh after it, then quiet
  results.states.push(await measure(pid, "after-upload", 30_000));
  const closedAt = Date.now();
  closeWindow(pid);
  await sleep(5_000);
  results.states.push(await measure(pid, "hidden", 30_000));
  // the webview is destroyed 60 s after the close; the budget reads 2 min after it
  await sleep(Math.max(0, closedAt + 90_000 - Date.now()));
  results.states.push(await measure(pid, "tray", 30_000));
  results.stillRunning = child.exitCode === null;
} finally {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await server.close();
}
// what the bridge sent, a line a minute, and what the page found still animating
const log = join(dataDir, "events.log");
results.eventsLog = existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/) : [];
// our exe itself: nothing to do while idle (the owner saw 2.2 % of a core)
results.exeCpuPercent = Object.fromEntries(
  results.states.map((s) => [s.state, s.byProcess.find((p) => p.pid === pid)?.cpuPercent ?? 0]),
);
writeFileSync(out, JSON.stringify(results, null, 2));
console.log(`wrote ${out}`);
console.log("events.log:\n" + results.eventsLog.join("\n"));
console.log("exe CPU %:", JSON.stringify(results.exeCpuPercent));
// CPU times move in clock ticks (15.6 ms; over 30 s one tick is 0.052 %):
// up to two ticks counts as nothing (the owner saw 2.2 %, ~40 ticks)
const busy = Object.entries(results.exeCpuPercent).filter(([, pct]) => pct > 0.11);
if (busy.length > 0) {
  console.error(`DiscVaultNext.exe used CPU while idle: ${busy.map(([s, p]) => `${s} ${p} %`).join(", ")}`);
  process.exitCode = 1;
}
if (results.uploadBeganWhileOpen) {
  console.error(`the test upload began inside "open" (${UPLOAD_AFTER_SECS} s after start is too early): open measured an upload`);
  process.exitCode = 1;
}
if (!results.uploadFinished) {
  console.error("the test upload never finished: after-upload measured something else");
  process.exitCode = 1;
}
if (!results.pageStarted) {
  console.error("the page never called start (no server requests in the first 30 s): these numbers are of a blank webview");
  process.exitCode = 1;
}
