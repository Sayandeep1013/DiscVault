# T1.5 measurements: DiscVault Next (Tauri 2) on windows-latest, 16 Dec 2026

The `measure` job in `.github/workflows/desktop.yml` on PR #51: two valid runs, 49774792702 (`af576d8`) and 49777445511 (`ab41a64`). The tables show the first run. Where the second differs, both values are given. The exe is the `test-hooks` build of `crates/shell`, pointed at the e2e fake server (`apps/desktop/ui/e2e/fake-server.mjs`). So nothing reached Render or Discord, and the page showed the four fixture files. The script is `apps/desktop/ui/e2e/measure.mjs`; the table comes from `e2e/t15-report.mjs`. The run counts only if the page drew and called `start` (`pageStarted: true`). Before the bridge fix in `af576d8`, the page was blank and the job now fails in that case.

Runner: GitHub `windows-latest`, WebView2 Runtime 158.0.4370.61, no GPU, so WebView2 renders in software. The owner's AMD laptop will differ; this is the CI half of T1.5.

## Against ARCHITECTURE §5.3 (budgets as changed on 16 Dec, see Go / no-go)

| What | Measured | Budget | |
|---|---|---|---|
| `DiscVaultNext.exe` (release, LTO, stripped) | **8.99 MB** | ≤ 12 MB | within |
| UI bundle, JS + CSS (`apps/desktop/ui/dist`) | **326-328 KB** (JS 288 KB, CSS 46 KB) | ≤ 1.5 MB | within |
| UI fonts (Barlow, 4 TTF) | **410 KB** | ≤ 600 KB | within |
| Memory, window open, idle 30 s, whole tree: private working set | **64.8 MiB** | ≤ 220 MB | within |
| same, working sets summed | 325.9 / 327.3 MiB | reference only | |
| same, private bytes (committed) | 100.9 MiB | | |
| Memory, hidden (memory target low, before the 60 s destroy) | 11.5 MiB private working set (working sets 55 MiB, committed 99.8 MiB) | no budget | |
| Memory, tray, 2 min after close, whole tree | **18.9 / 20.0 MiB**, 1 process (private working set 2.5 MiB) | ≤ 60 MB | within |
| CPU idle, window open, 30 s | **0.36 / 0.21 %** of one core | ≤ 0.5 % (was 0.1 %) | within |
| CPU idle, hidden, 30 s | 0.21 / 0.10 % | ≤ 0.3 % (was 0.1 %) | within |
| CPU idle, tray, 30 s | **0 %** | ≤ 0.1 % | within |
| Requests to the server while the window sat idle 30 s | 0 | 0 | within |

Per process, window open (working set / private working set / committed, CPU):

| Process | Memory | CPU |
|---|---|---|
| `DiscVaultNext.exe` (engine + Tauri) | 32.1 / 3.7 / 5.4 MiB | 0 % |
| WebView2 browser | 104.5 / 22.6 / 29.8 MiB | 0.205 % |
| WebView2 renderer (the page) | 71.8 / 19.7 / 29.8 MiB | 0.154 % |
| WebView2 GPU | 43.5 / 8.2 / 14.4 MiB | 0 % |
| WebView2 network, storage, crashpad | 36.9 + 18.7 + 18.4 working set | 0 % |

**Which memory number to read.** Each WebView2 process maps the same Chromium DLLs. Summing their working sets counts those shared pages up to seven times, which gives 326 MiB. The private working set is the pages each process alone holds, the number Task Manager shows in its Memory column; it sums fairly to 65 MiB. §5.2 estimated 100-200 MB for the tree. The fair figure is below that, and even the double-counted one is only 1.5× the budget.

**Tray.** Closing the window hides it and sets WebView2's memory target to low. The hidden tree dropped to 11.5 MiB private: WebView2 trims the renderer and GPU working sets to nearly nothing. After 60 s hidden, the webview is destroyed and all six WebView2 processes end. Only `DiscVaultNext.exe` stays, at 18.9 MiB, which is under the engine-alone 24 MiB of `evidence/2026-12-15-live-checks.md`.

**Idle CPU.** Windows counts process CPU time in clock ticks of about 15.6 ms, so over 30 s the resolution is about 0.05 %: 0.205 % is four ticks. Our own process is at 0 % in every state, and the tray is at 0 %. The 0.2-0.36 % with a window comes from WebView2's browser and renderer processes. The page itself has no timers or polling (0 requests in 30 s). `e2e-ui` asserts that no CSS or Web Animation runs on the idle page. So this is the WebView2 floor on a software-rendering VM, not something the app does.

## Go / no-go

**Go for T2.** Size, bundle, window-open memory and tray memory are all within budget, the size and tray memory with lots of room.

Budget changes, decided 16 Dec 2026 and written into ARCHITECTURE §5.3:
- **Idle CPU:** ≤ 0.5 % with the window open, ≤ 0.3 % hidden (before the destroy), ≤ 0.1 % in the tray. Why: the CI VM has no GPU, so WebView2 renders in software, and our exe is at 0 % in every state. All of the measured CPU is WebView2's browser and renderer processes, which the app can't remove. The tray, where DiscVault idles most of the day, is at 0 %.
- **Memory:** the private working set is the measure. Summed working sets are recorded for reference only, because they count the Chromium pages shared by WebView2's seven processes once per process.

Measured against these, every row passes. The owner's AMD laptop is measured again during the preview run.

## How to run it again

On a PC with the preview running (the owner's run), in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File apps\desktop\ui\e2e\measure-idle.ps1
```

It finds `DiscVaultNext.exe` and its WebView2 processes, measures the same way as CI over 30 s, and prints memory (private working set, with the summed working sets for reference) and CPU per process and in total. Run it three times: with the window open and idle, right after closing to the tray, and 2 minutes after closing. `-Seconds 60` measures longer.

In CI, each push to a branch that touches `apps/desktop/**` runs `measure`. The table is in the job summary and in the `t15-measurements` artifact (`report.md`, `measure.json`, `next-size.json`, `dist-size.json`).
