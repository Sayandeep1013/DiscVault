// T1.5: the measurements against ARCHITECTURE §5.3's budgets, as a markdown
// table (step summary and report.md). Memory and CPU are reported, not
// enforced: a CI VM (no GPU, software WebView2 drawing) is not the owner's
// laptop, which E3 measures. The exe budget is enforced in the `next` job.
//
//   node e2e/t15-report.mjs <dir with measure.json, next-size.json, dist-size.json>

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? ".";
const read = (f) => JSON.parse(readFileSync(join(dir, f), "utf8").replace(/^﻿/, ""));
const m = read("measure.json");
const exe = read("next-size.json");
const ui = read("dist-size.json");
const state = (s) => m.states.find((x) => x.state === s);
const open = state("open");
const hidden = state("hidden");
const tray = state("tray");
const afterUpload = state("after-upload");
const KB = 1024;

const rows = [
  ["DiscVaultNext.exe", `${exe.exeMB} MB`, "≤ 12 MB", exe.exeMB <= 12],
  ["UI bundle, JS + CSS", `${(ui.code / KB).toFixed(1)} KB`, "≤ 1.5 MB", ui.code <= 1.5 * KB * KB],
  ["UI fonts", `${(ui.fonts / KB).toFixed(1)} KB`, "≤ 600 KB", ui.fonts <= 600 * KB],
  ["Memory, window open, idle 30 s, whole tree, private working set", `${open.privateWorkingSetMiB} MiB`, "≤ 220 MB", open.privateWorkingSetMiB <= 220],
  ["  same, summed working sets (reference only: shared pages counted per process)", `${open.workingSetMiB} MiB`, "", null],
  ["  same, private bytes (committed)", `${open.privateMiB} MiB`, "", null],
  ["Memory, hidden (memory target low, not yet destroyed), private working set", `${hidden.privateWorkingSetMiB} MiB (working sets ${hidden.workingSetMiB}, private bytes ${hidden.privateMiB})`, "(no budget)", null],
  ["Memory, tray, 2 min after close, whole tree, private working set", `${tray.privateWorkingSetMiB} MiB (working set ${tray.workingSetMiB}), ${tray.processes} process(es)`, "≤ 60 MB", tray.privateWorkingSetMiB <= 60],
  ["CPU idle, window open, 30 s", `${open.cpuPercentOfOneCore} %`, "≤ 0.5 %", open.cpuPercentOfOneCore <= 0.5],
  ...(afterUpload
    ? [["CPU idle, window open after an upload finished, 30 s", `${afterUpload.cpuPercentOfOneCore} %`, "≤ 0.5 %", afterUpload.cpuPercentOfOneCore <= 0.5]]
    : []),
  ["CPU idle, hidden, 30 s", `${hidden.cpuPercentOfOneCore} %`, "≤ 0.3 %", hidden.cpuPercentOfOneCore <= 0.3],
  ["CPU idle, tray, 30 s", `${tray.cpuPercentOfOneCore} %`, "≤ 0.1 %", tray.cpuPercentOfOneCore <= 0.1],
];
const mark = (ok) => (ok === null ? "" : ok ? "within" : "**over**");
const lines = [
  "### T1.5 measurements (windows-latest)",
  "",
  m.pageStarted ? "The page drew and called start (the engine read the library from the fake server)." : "**INVALID: the page never called start; these are the numbers of a blank webview.**",
  "",
  "| What | Measured | Budget | |",
  "|---|---|---|---|",
  ...rows.map(([what, got, budget, ok]) => `| ${what} | ${got} | ${budget} | ${mark(ok)} |`),
  "",
  `Imports of the exe: ${(exe.imports ?? []).join(", ")}`,
  "",
  `Requests to the (fake) server while the window sat idle 30 s: ${m.serverRequestsWhileOpenIdle}`,
  "",
  `DiscVaultNext.exe's own CPU per state (must be ~0): ${JSON.stringify(m.exeCpuPercent ?? {})}`,
  "",
  "events.log (what the bridge sent, a line a minute; what the page found animating when idle):",
  "",
  ...(m.eventsLog ?? []).map((l) => `    ${l}`),
  "",
  "Processes per state:",
  "",
  ...m.states.map(
    (s) =>
      `- ${s.state}: ${s.byProcess.map((p) => `${p.name} ${p.workingSetMiB}/${p.privateWorkingSetMiB}/${p.privateMiB} MiB ${p.cpuPercent}%`).join("; ")} (working set/private working set/private bytes, CPU)`,
  ),
  "",
];
const md = lines.join("\n");
console.log(md);
writeFileSync(join(dir, "report.md"), md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
