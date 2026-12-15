# Flicker, tray and download resume, 2026-12-15 (owner's laptop)

A running log, written as the work happened, so any step can be traced back.
No secrets in this file. Times are IST (UTC+5:30).

## Machine

- AMD Radeon (integrated) drives the built-in 1920x1080 144 Hz panel, driver 31.0.21924.61.
- NVIDIA GeForce GTX 1650 Ti (dedicated), driver 32.0.16.2147.
- Windows 11 Home 10.0.26300.
- Installed DiscVault 0.1.1 in `D:\Apps\DiscVault`, data in `G:\CDriveOffload\DiscVault` (junction from `%APPDATA%\DiscVault`).

## 1. Flicker: what was found and tried

| When | What | Result |
|---|---|---|
| 11:14 | 0.1.1 running (pid 16056): idle CPU 0 s over 5 s | not a repaint loop |
| 11:14 | DLLs in the 0.1.1 process | `atio6axx.dll` (AMD OpenGL), so OpenGL on the AMD GPU |
| ~11:20 | Owner set DiscVault to High performance (NVIDIA) in Windows Graphics settings | flicker stopped ("might have stopped") |
| 11:30-11:50 | PR #28: eframe `glow` replaced by `wgpu` (DX12 only, `LowPower`) | CI green, exe 13.85 MB |
| ~12:00 | Owner ran the CI build (`6736d7e`) with Graphics back on "Let Windows decide" | **flicker still there, less constant than with OpenGL** |

## 2. Tray and download resume

| When | What | Result |
|---|---|---|
| 11:24 | Owner closed 0.1.1 mid-download of the Watchmen movie | `G:\Watchmen.Ultimate.Cut.2009.1080p.BrRip.x264.YIFY.mp4.part`, 2,025 MB left behind; 0.1.1 keeps no record of downloads |
| 11:50-12:20 | PR #28: tray icon, single instance, `downloads.json`, Settings switch | CI green (run 49477176548), exe 14.0 MB |

## 3. Tray, checked by Claude on the owner's PC (owner away, gave permission)

Build: CI run 49477176548 (`6736d7e`), `claude-workspace\discvault-0.1.2-test\DiscVault.exe`. Driven with agent-desktop 2.6 (UI Automation), state folder `claude-workspace\agent-desktop-home` (the default one under `~\.agent-desktop` was refused: "private file DACL grants an untrusted principal").

Rows are in order. They happened between about 12:10 and 12:22 (exact minutes not taken; the clock read 12:23 at the next row).

| # | What | Result |
|---|---|---|
| 1 | The owner's test copy (pid 8648, started 12:11) was hidden; `agent-desktop restore` showed it from outside the app | window showed the old frame, clicks did nothing (UIA, and physical ones at unverified coordinates). Not a path a user can take (a hidden window has no taskbar button). Process responding, CPU idle, 393 MB working set (0.1.1 on OpenGL: 163 MB) |
| 2 | Second launch while 8648 ran | second process exited at once (code 0); 8648's window came to the front: **single instance works** |
| 3 | 8648 stopped (checked first: no unfinished uploads in `transfers\`), fresh start pid 14804 | UIA clicks on the rail work |
| 4 | Close button | window hidden, process still running: **close to tray works** |
| 5 | Second launch | window back, focused |
| 6 | UIA click on a rail tab after the round trip | ignored, also after minimize/restore and a resize |
| 7 | Physical mouse click on the same tab, coordinates from the UIA bounds (display scale 1.25) | **works**: page changed. So the window is not frozen for a person; only UIA "invoke" missed |

UIA "invoke" clicks also missed once on a fresh start (§4, 12:28), so they are unreliable in general, not after a hide only. Follow-up for screen-reader users, not a release blocker. Everything below used physical clicks.

## 4. Download resume, end to end (Claude, real profile, signed in)

Movie in the library: manifest `vv_QGcDbulaWA`, 3,007,601,065 bytes, 319 pieces of 9 MiB, fileSha256 `a026879b…5029`. Left over from 11:24: `G:\Watchmen…YIFY.mp4.part`, 2,123,366,400 bytes (225 pieces).

| When | What | Result |
|---|---|---|
| 12:23:11 | Library, Watchmen, Download | Save dialog opens, name filled in |
| 12:23:32 | Path typed with UIA "set value", Save | **the dialog kept its own folder**: download started in `C:\Users\sayan\Downloads` (C: is off limits on this PC). `downloads.json` listed that path |
| 12:23:52 | Cancel on the transfer | `.part` on C: deleted, `downloads.json` removed, Transfers empty: **cancel cleans up** |
| 12:24:41 | Download again, path typed as keystrokes, Enter | `downloads.json` now lists `G:\…YIFY.mp4`, owner = the signed-in Discord id |
| 12:24:55-12:25:40 | `.part` size flat at 2,123,366,400 for ~50 s | the kept pieces are hash-checked first (2 GB read) |
| 12:25 | Transfers page | "70% of 3.01 GB, **434 MB/s, 2 s left**": wrong speed, see below |
| 12:25:45 | `.part` 2,189,426,688 | **new pieces appended after the kept ones**; ~2-3 MB/s from Discord |
| 12:26:48 | Close button mid-download | window gone, process alive |
| 12:27:00-12:27:32 | `.part` 2,330,984,448 → 2,387,607,552 | **download carries on with the window closed** |
| 12:28 | Tray: icon sits in the overflow (^) on Windows 11 until pinned; right-click | menu "Open DiscVault" / "Quit DiscVault" |
| 12:28:23 | Quit DiscVault (no uploads running, so no prompt) | process gone within 4 s; `.part` 2,453,667,840; `downloads.json` kept |
| 12:28:44 | Started the diagnostics build (CI run 49482285702, `eabcfca`) | status "1 download was interrupted. Resume it in Transfers."; Transfers: "Paused at 81% of 3.01 GB", Resume / Cancel. `graphics.txt`: AMD Radeon, Dx12, switches default |
| 12:29:11 | Resume | 82% within 10 s; speed shown wrong again ("243 MB/s, 2 s left") |
| 12:31:35 | Finished | `G:\Watchmen…YIFY.mp4` 3,007,601,065 bytes, no `.part`, `downloads.json` removed |
| 12:32 | SHA-256 of the download, of the original in `G:\shows\…`, and the manifest | all three `a026879b7e08fbe0b033fc6fa1e5b558d7da424b94e8e30465789280eb5e5029`: **byte-identical** |

Result: an interrupted download (window closed, app quit, restart) resumes where it stopped and the file comes out whole.

### Bug found: speed and time left after resuming

A resumed download first reports the pieces it kept from the `.part` file, and the speed meter counted those 2 GB as fetched in the first second. Fix in `worker.rs`: the download meter (`Speed::from_first_report`) starts counting from the first progress report, so the kept pieces set the baseline. Unit test `a_resumed_download_counts_from_what_it_kept`. Uploads were not affected (they start from the bytes already sent).

### Not a bug, but worth telling people

- The tray icon starts in the Windows 11 overflow (^), so a closed window seems to "vanish". The user guide now says where to find it and how to pin it.
- Typing a full path into the file name box works with real keystrokes; UIA "set value" left the dialog in its own folder.

## 5. Flicker test kit, and a CPU core kept busy by AMD's Direct3D 12 driver

Kit: `claude-workspace\discvault-flicker-kit\` (not in git): the diagnostics build (CI run 49482285702, `eabcfca`), one `.bat` per variant, `README.txt` with a results table for the owner, `results\<variant>-graphics.txt` written by each run.

Kit fixes while checking it (Claude ran each variant):
- Git Bash's `find`/`timeout` shadowed Windows' own when the `.bat` ran from there: now full `%SystemRoot%\System32\…` paths.
- `sed -i` turned the CRLF line endings into LF (cmd then failed): rewritten with CRLF.
- `timeout` exits at once when stdin is redirected, so the `graphics.txt` copy came from the previous run: the wait is `ping -n 7 127.0.0.1` now.

Each variant, started from its `.bat`, measured 5 s while idle (window shown, nothing moving):

| Variant | `graphics.txt` adapter | CPU in 5 s idle | Working set |
|---|---|---|---|
| 1-default | AMD Radeon, Dx12 | **5.06 s (one core full)** | 383 MB |
| 2-steady-60 | AMD Radeon, Dx12 | 0.63 s | 383 MB |
| 3-steady-144 | AMD Radeon, Dx12 | 1.84 s | 384 MB |
| 4-composed | AMD Radeon, Dx12 | **5.00 s** | 384 MB |
| 5-nvidia | GTX 1650 Ti, Dx12 | 0.03 s | 238 MB |
| 6-software | Microsoft Basic Render Driver (WARP) | 0.00 s | 129 MB |

1-default sampled every 4 s for 32 s: 4.0 s of CPU in every 4 s. Not a start-up burst.

The busy thread (tool: `claude-workspace\discvault-flicker\tools\thread-modules.ps1`, which maps each thread's start address to its module):

| Thread | CPU in 3 s | Started in |
|---|---|---|
| busy one | 3,047 ms | **`amdxc64.dll+0x900D0`** (AMD's Direct3D 12 driver), started 1 s after launch |
| UI thread | 0 | `DiscVault.exe` |
| also loaded | | `nvwgf2umx.dll` (NVIDIA D3D12 driver: wgpu opens every GPU when it picks one), `amdihk64.dll` (AMD Software's hook; `HKCU\Software\AMD\HKIDs` gets one entry per DiscVault start, `api?DX12`) |

It keeps spinning when the window is **minimized (3,047 ms/3 s)** and when it is **closed to the tray (3,062 ms/3 s)**. A tray app that keeps a core busy all day is not shippable, so 0.1.2 must not go out on Direct3D 12 as it is on this kind of laptop. The copy tested at 12:25 had used 170 s of CPU in about 15 minutes but was idle while a download redrew it, which fits the pattern below.

What changes it (AMD, Dx12, idle, CPU of the busy thread in 3 s):

| Setting | Busy thread |
|---|---|
| steady 1 fps | 3,078 ms |
| steady 5 fps | 3,031 ms |
| steady 20 fps | 0 ms |
| `WGPU_DX12_USE_FRAME_LATENCY_WAITABLE_OBJECT=None` | 3,062 ms |
| `…=DontWait` | 3,062 ms |
| `WGPU_DX12_PRESENTATION_SYSTEM=Visual` | 3,078 ms |

So the driver spins whenever the GPU goes idle (fewer than ~20 frames a second, or none). It does not depend on how wgpu presents. wgpu-hal's waits (`device.rs` `wait`, `wait_for_present_queue_idle`; `mod.rs` `wait_for_idle`) were read and look normal. The same idle moments are when laptop panels go into self-refresh (PSR), a known flicker cause on AMD laptops, so the spin and the flicker may share a cause. Not proven.

AMD settings read from the registry (no admin): Chill off (`KMD_ChillEnabled=0`), Radeon Boost off, frame-rate target off (`KMD_FRTEnabled=0`), `TurboSync=0`, Adrenalin 26.1.1.

Cost of software drawing (WARP), which avoids the AMD driver: rail clicks and mouse moves for about 30 s used **~42 s of CPU** against ~1.8 s on AMD and ~1.9 s on NVIDIA. Too heavy to be the default.

Next: Vulkan (AMD's other driver, `amdvlk64`) built in as a test option, `WGPU_BACKEND=vulkan`, kit variant `7-vulkan`.

## 6. Vulkan, and the owner's first kit results

Vulkan build: CI run 49486703674 (`3a7bdaf`), exe 14.85 MB (budget 15 MB). Started with `WGPU_BACKEND=vulkan`; `graphics.txt`: "AMD Radeon(TM) Graphics (IntegratedGpu, Vulkan), driver AMD proprietary driver 26.1.1".

| State | CPU | Working set |
|---|---|---|
| shown, idle | 0.00 s in 5 s; no `amdxc64` thread at all | 322 MB (private 278 MB) |
| minimized | 0 ms in 3 s | |
| busy UI (mouse moves, rail clicks), 26 s | 3.84 s | |
| closed to tray | 0 ms in 3 s | 259 MB |

The window draws correctly (screenshot `claude-workspace\discvault-flicker\vulkan-01.png`, Blueprint theme).

Change `92646ed`: `graphics.rs` picks the adapter itself, Vulkan for AMD and Direct3D 12 for the rest (unit test `amd_draws_through_vulkan_and_others_through_direct3d`).

Owner's kit results (they ran two variants; the rest was too tedious to do by hand, so Claude will run them when the PC is free):

| Variant | Owner saw |
|---|---|
| 1-default (AMD, Direct3D 12, redraw on demand) | slight flicker, and **the whole screen went black for a moment** |
| 2-steady-60 (AMD, Direct3D 12, steady 60 fps) | no active flicker noticed while using it |

System log, last 3 hours: no display driver reset (no 4101/141/117, nothing from `amdkmdag` or `dxgkrnl`). The black moment was not a driver crash. A steady frame rate calming it points at the screen reacting to DiscVault going idle (FreeSync refresh-rate drops, or panel self-refresh), not at how frames are drawn.

CI for `92646ed` was cancelled by the next push. The run after it (`2a6eeda`) failed lint: the test built `wgpu::AdapterInfo` field by field and missed `limit_bucket`. Fixed in `1050f76` with `AdapterInfo::new`. CI run 49489345926 green (lint, tests, build), exe 14.85 MB.

Kit round 2: `claude-workspace\discvault-flicker-kit\` now holds that build and `tour.bat`/`tour.ps1`. It runs four variants for 90 s each and shows the number in a console, so the owner only watches: 1 Vulkan on demand (new default), 2 Vulkan steady 20 fps, 3 Vulkan steady 60 fps, 4 Direct3D 12 on demand. It writes CPU, memory and the adapter per variant to `results\tour-<time>.txt`. Not run yet: waiting for the owner.

## 7. Owner's tour result: Vulkan ends the flicker

The owner ran `tour.bat` (build `1050f76`) at 13:30. Owner: "none of them seems to be flickering except 4th one". 4 is Direct3D 12 drawing on demand, the build from §1.

| # | Variant | Owner saw | CPU (in 84 s, owner using it) | Working set |
|---|---|---|---|---|
| 1 | Vulkan, on demand (default) | no flicker | 8.2 s | 416 MB |
| 2 | Vulkan, steady 20 fps | no flicker | 10.5 s | 400 MB |
| 3 | Vulkan, steady 60 fps | no flicker | 11.7 s | 365 MB |
| 4 | Direct3D 12, on demand | **flicker** | not logged (tour closed before it wrote the line) | |

Owner's caveat: "idk if windows adapted or not". The Direct3D 12 run in the same sitting still flickered, which argues against Windows having changed. Decision: ship 0.1.2 with Vulkan on AMD (default 1); no steady frame rate needed.
