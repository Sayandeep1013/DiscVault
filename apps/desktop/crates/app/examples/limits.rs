//! Limits test: the app's own worker, without a window, against the real
//! DiscVault server and Discord, at the edges: an empty file, one byte, a
//! piece exactly, a piece and one byte, odd and long names, many files at
//! once, and one big file (time, speed, memory).
//!
//! Run it like the e2e driver, with its own sign-in and data folder:
//!
//! ```text
//! DISCVAULT_PROFILE=<p> DISCVAULT_DATA_DIR=<dir> DISCVAULT_BROWSER=<program>
//! limits <work folder> [--big-mb N] [--many N] [--pieces-at-once 1|2|3]
//!        [--only <case,...>] [--sign-out]
//! ```
//!
//! Test files are made in `<work folder>/in/<case>/`, downloads land in
//! `<work folder>/out/<case>/`; both go once a case passes and stay for a look
//! when it fails. Every case removes its files from the library and Discord
//! afterwards. One line per case, `CASE <name> ok|FAIL <detail>`, then
//! `CLEANUP <name> ok|FAIL <detail>`; it carries on after a failure and ends
//! with `SUMMARY <passed>/<total>` (a case passes when it and its cleanup do),
//! exiting 1 if any failed.

use std::{
    collections::HashSet,
    fmt::Write as _,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use discvault::{
    model::{FileRow, Gate, Status, Step, TransferRow, TransferState},
    platform, store,
    worker::{Cmd, Event, Worker},
};
use eframe::egui;

const MIB: u64 = 1024 * 1024;
const PIECE: u64 = vault_core::PIECE_SIZE;
/// Plan budget for the working set during a big upload.
const UPLOAD_BUDGET_MIB: f64 = 150.0;
const CASES: [&str; 8] = [
    "empty",
    "one-byte",
    "piece-exact",
    "piece-plus-one",
    "unicode-name",
    "long-name",
    "many",
    "big",
];
const USAGE: &str = "usage: set DISCVAULT_PROFILE, DISCVAULT_DATA_DIR, DISCVAULT_BROWSER; \
limits <work folder> [--big-mb N] [--many N] [--pieces-at-once 1|2|3] [--only <case,...>] [--sign-out]";

// ------------------------------------------------------------ the worker's side

struct Seen {
    gate: Option<Gate>,
    files: Vec<FileRow>,
    transfers: Vec<TransferRow>,
    /// Every transfer row id that ended (`TransferGone`).
    gone: HashSet<String>,
    /// Every status line, in order.
    log: Vec<Status>,
    status: String,
}

struct Run {
    worker: Worker,
    seen: Seen,
    tick: Instant,
}

impl Run {
    /// Applies events until `done` says so or `limit` passes.
    fn until<T>(&mut self, limit: Duration, mut done: impl FnMut(&Seen) -> Option<T>) -> Result<T, String> {
        let end = Instant::now() + limit;
        loop {
            if let Some(v) = done(&self.seen) {
                return Ok(v);
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!(
                    "timed out after {:.0} s; last status: {}",
                    limit.as_secs_f64(),
                    self.seen.status
                ));
            }
            if self.tick.elapsed() >= Duration::from_secs(30) {
                self.tick = Instant::now();
                self.busy_line();
            }
            match self.worker.events.recv_timeout(left.min(Duration::from_millis(500))) {
                Ok(e) => self.apply(e),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(e) => return Err(format!("worker stopped: {e}")),
            }
        }
    }

    fn apply(&mut self, e: Event) {
        let s = &mut self.seen;
        match e {
            Event::Gate(g) => {
                println!("  gate: {g:?}");
                s.gate = Some(g);
            }
            Event::Files(f) => s.files = f,
            Event::Transfer(t) => match s.transfers.iter_mut().find(|x| x.id == t.id) {
                Some(x) => *x = t,
                None => {
                    println!("  transfer: {} {}", t.id, t.name);
                    s.transfers.push(t);
                }
            },
            Event::TransferGone(id) => {
                s.transfers.retain(|t| t.id != id);
                s.gone.insert(id);
            }
            Event::Status(st) => {
                let text = format!("{st:?}");
                if text != s.status {
                    println!("  status: {text}");
                }
                s.status = text;
                s.log.push(st);
            }
            // the account line, and whatever the app adds later
            _ => {}
        }
    }

    /// Every 30 s while waiting: what is still moving.
    fn busy_line(&self) {
        let busy: Vec<String> = self
            .seen
            .transfers
            .iter()
            .filter_map(|t| match t.state {
                TransferState::Running { done, bytes_per_sec } => Some(format!(
                    "{} {:.0}% {:.1} MiB/s",
                    t.id,
                    percent(done, t.size),
                    bytes_per_sec as f64 / MIB as f64
                )),
                TransferState::Removing { fraction } => Some(format!("{} removing {:.0}%", t.id, fraction * 100.0)),
                _ => None,
            })
            .collect();
        if !busy.is_empty() {
            let first: Vec<&str> = busy.iter().take(3).map(String::as_str).collect();
            println!("  busy: {} rows: {}", busy.len(), first.join(", "));
        }
    }
}

fn percent(done: u64, size: u64) -> f64 {
    if size == 0 {
        100.0
    } else {
        done as f64 * 100.0 / size as f64
    }
}

/// A transfer row that ended in trouble.
fn trouble(t: &TransferRow) -> Option<String> {
    match &t.state {
        TransferState::Failed { message, .. } | TransferState::Stopped { message, .. } => Some(message.clone()),
        TransferState::RemoveFailed { left } => Some(format!("{left} pieces not removed")),
        _ => None,
    }
}

/// The first problem line since `mark`.
fn problem_since(s: &Seen, mark: usize) -> Option<String> {
    s.log[mark..].iter().find_map(|st| match st {
        Status::Problem(m) => Some(m.clone()),
        _ => None,
    })
}

/// Status lines since `mark` that talk about being slowed down.
fn rate_mentions(s: &Seen, mark: usize) -> usize {
    s.log[mark..]
        .iter()
        .filter(|st| match st {
            Status::Note(m) | Status::Problem(m) => {
                let m = m.to_lowercase();
                m.contains("rate limit") || m.contains("too many") || m.contains("slow down")
            }
            _ => false,
        })
        .count()
}

// ------------------------------------------------------------ the app's log

/// Rate-limit waits the webhook client logged (`rate limited, waiting 1.2s`).
static RATE_WAITS: AtomicU64 = AtomicU64::new(0);
static RATE_WAIT_MS: AtomicU64 = AtomicU64::new(0);
static NEXT_SPAN: AtomicU64 = AtomicU64::new(1);

/// Prints the app's info and warning lines and counts the rate-limit waits.
struct Logs;

impl tracing::Subscriber for Logs {
    fn enabled(&self, meta: &tracing::Metadata<'_>) -> bool {
        *meta.level() <= tracing::Level::INFO
            && (meta.target().starts_with("vault_core") || meta.target().starts_with("discvault"))
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(NEXT_SPAN.fetch_add(1, Ordering::Relaxed))
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

    fn event(&self, e: &tracing::Event<'_>) {
        let mut text = Message::default();
        e.record(&mut text);
        if let Some(rest) = text.message.strip_prefix("rate limited, waiting ") {
            let secs: f64 = rest.trim_end_matches('s').parse().unwrap_or(0.0);
            RATE_WAITS.fetch_add(1, Ordering::Relaxed);
            RATE_WAIT_MS.fetch_add((secs * 1000.0) as u64, Ordering::Relaxed);
        }
        println!("  log: {} {}{}", e.metadata().level(), text.message, text.fields);
    }

    fn enter(&self, _: &tracing::span::Id) {}

    fn exit(&self, _: &tracing::span::Id) {}
}

#[derive(Default)]
struct Message {
    message: String,
    fields: String,
}

impl tracing::field::Visit for Message {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = format!("{value:?}");
        } else {
            let _ = write!(self.fields, " {}={value:?}", field.name());
        }
    }
}

fn rate_waits() -> (u64, f64) {
    (
        RATE_WAITS.load(Ordering::Relaxed),
        RATE_WAIT_MS.load(Ordering::Relaxed) as f64 / 1000.0,
    )
}

// ------------------------------------------------------------ memory and CPU

/// Working set of this process, in bytes.
#[cfg(windows)]
fn working_set() -> u64 {
    use windows_sys::Win32::System::{
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    };
    let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    let mut c = PROCESS_MEMORY_COUNTERS {
        cb: size,
        ..Default::default()
    };
    // SAFETY: the pseudo handle needs no closing; `c` is ours and `size` long
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, size) };
    if ok == 0 {
        0
    } else {
        c.WorkingSetSize as u64
    }
}

#[cfg(not(windows))]
fn working_set() -> u64 {
    0
}

/// Kernel plus user time of this process.
#[cfg(windows)]
fn cpu_time() -> Duration {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::Threading::{GetCurrentProcess, GetProcessTimes},
    };
    // 100 ns ticks
    fn ticks(f: FILETIME) -> u64 {
        (u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime)
    }
    let (mut created, mut exited) = (FILETIME::default(), FILETIME::default());
    let (mut kernel, mut user) = (FILETIME::default(), FILETIME::default());
    // SAFETY: four FILETIMEs of ours; the pseudo handle needs no closing
    let ok = unsafe { GetProcessTimes(GetCurrentProcess(), &mut created, &mut exited, &mut kernel, &mut user) };
    if ok == 0 {
        return Duration::ZERO;
    }
    Duration::from_nanos((ticks(kernel) + ticks(user)) * 100)
}

#[cfg(not(windows))]
fn cpu_time() -> Duration {
    Duration::ZERO
}

/// Samples the working set every 500 ms on its own thread; the peak.
struct Sampler {
    stop: Arc<AtomicBool>,
    peak: Arc<AtomicU64>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Sampler {
    fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let peak = Arc::new(AtomicU64::new(working_set()));
        let thread = {
            let (stop, peak) = (stop.clone(), peak.clone());
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    peak.fetch_max(working_set(), Ordering::SeqCst);
                    thread::sleep(Duration::from_millis(500));
                }
            })
        };
        Self {
            stop,
            peak,
            thread: Some(thread),
        }
    }

    fn finish(mut self) -> u64 {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        self.peak.fetch_max(working_set(), Ordering::SeqCst);
        self.peak.load(Ordering::SeqCst)
    }
}

fn mib(bytes: u64) -> f64 {
    bytes as f64 / MIB as f64
}

// ------------------------------------------------------------ test files

/// SplitMix64: random enough for test bytes, no extra crate.
struct Rng(u64);

impl Rng {
    fn bits(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn fill(&mut self, buf: &mut [u8]) {
        for c in buf.chunks_mut(8) {
            let b = self.bits().to_le_bytes();
            c.copy_from_slice(&b[..c.len()]);
        }
    }

    /// In `lo..=hi`.
    fn between(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.bits() % (hi - lo + 1)
    }
}

/// A test file on disk and what it should come back as.
struct Made {
    path: PathBuf,
    name: String,
    sha: String,
}

struct Ctx {
    work: PathBuf,
    tag: String,
    big_mb: u64,
    many: usize,
    rng: Rng,
}

impl Ctx {
    fn input(&self, case: &str) -> PathBuf {
        self.work.join("in").join(case)
    }

    fn output(&self, case: &str) -> PathBuf {
        self.work.join("out").join(case)
    }

    /// Writes `size` random bytes in 1 MiB chunks, hashing as it goes.
    fn make(&mut self, case: &str, name: &str, size: u64) -> Result<Made, String> {
        let dir = self.input(case);
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let path = dir.join(name);
        let mut f = std::fs::File::create(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut h = vault_core::hash::FileHasher::new();
        let mut buf = vec![0u8; MIB as usize];
        let mut left = size;
        while left > 0 {
            let n = left.min(MIB) as usize;
            self.rng.fill(&mut buf[..n]);
            f.write_all(&buf[..n]).map_err(|e| format!("{}: {e}", path.display()))?;
            h.update(&buf[..n]);
            left -= n as u64;
        }
        f.flush().map_err(|e| e.to_string())?;
        Ok(Made {
            path,
            name: name.to_owned(),
            sha: h.finish_hex(),
        })
    }
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut h = vault_core::hash::FileHasher::new();
    let mut buf = vec![0u8; MIB as usize];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finish_hex())
}

/// Time allowed for moving `bytes`: as slow as 0.5 MiB/s, plus five minutes.
fn budget(bytes: u64) -> Duration {
    Duration::from_secs(300 + bytes / (MIB / 2))
}

fn mins(n: u64) -> Duration {
    Duration::from_secs(n * 60)
}

// ------------------------------------------------------------ the steps

/// Uploads every file at once. Outer error: stuck (timed out, worker gone);
/// inner error: the app said no (a problem line or a failed row).
fn upload_all(run: &mut Run, made: &[Made], limit: Duration) -> Result<Result<Vec<FileRow>, String>, String> {
    let before: HashSet<String> = run.seen.files.iter().map(|f| f.id.clone()).collect();
    let names: Vec<&str> = made.iter().map(|m| m.name.as_str()).collect();
    let mark = run.seen.log.len();
    run.worker
        .send(Cmd::Upload(made.iter().map(|m| m.path.clone()).collect()));
    run.until(limit, |s| {
        if let Some(p) = problem_since(s, mark) {
            return Some(Err(p));
        }
        let ours: Vec<&TransferRow> = s
            .transfers
            .iter()
            .filter(|t| t.id.starts_with("up:") && names.contains(&t.name.as_str()))
            .collect();
        if let Some((t, m)) = ours.iter().find_map(|t| trouble(t).map(|m| (t, m))) {
            return Some(Err(format!("{}: {m}", t.name)));
        }
        if !ours.is_empty() {
            return None;
        }
        let rows: Option<Vec<FileRow>> = names
            .iter()
            .map(|n| {
                s.files
                    .iter()
                    .find(|f| f.name == *n && !before.contains(&f.id))
                    .cloned()
            })
            .collect();
        rows.map(Ok)
    })
}

/// Downloads every row at once into `out`, under its library name.
fn download_all(run: &mut Run, rows: &[FileRow], out: &Path, limit: Duration) -> Result<(), String> {
    std::fs::create_dir_all(out).map_err(|e| format!("{}: {e}", out.display()))?;
    let jobs: Vec<(String, PathBuf)> = rows
        .iter()
        .map(|f| (format!("down:{}", f.id), out.join(f.name.as_str())))
        .collect();
    let mark = run.seen.log.len();
    for (f, (_, dest)) in rows.iter().zip(&jobs) {
        let _ = std::fs::remove_file(dest);
        run.worker.send(Cmd::Download {
            id: f.id.clone(),
            dest: dest.clone(),
        });
    }
    run.until(limit, |s| {
        if let Some(p) = problem_since(s, mark) {
            return Some(Err(p));
        }
        for (row, _) in &jobs {
            if let Some(m) = s.transfers.iter().find(|t| &t.id == row).and_then(trouble) {
                return Some(Err(format!("{row}: {m}")));
            }
        }
        jobs.iter()
            .all(|(row, dest)| s.gone.contains(row) && dest.exists())
            .then_some(Ok(()))
    })
    .and_then(|r| r)
}

/// Same bytes, and the download folder holds exactly the expected names.
fn compare(made: &[Made], out: &Path) -> Result<(), String> {
    for m in made {
        let got = sha256_of(&out.join(m.name.as_str()))?;
        if got != m.sha {
            return Err(format!("{}: sha256 {} uploaded, {got} downloaded", m.name, m.sha));
        }
    }
    let mut want: Vec<String> = made.iter().map(|m| m.name.clone()).collect();
    let mut have: Vec<String> = std::fs::read_dir(out)
        .map_err(|e| format!("{}: {e}", out.display()))?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    want.sort();
    have.sort();
    if want != have {
        return Err(format!("the download folder holds {have:?}, expected {want:?}"));
    }
    Ok(())
}

// ------------------------------------------------------------ the cases

/// What a case put in the library or Discord, for its cleanup.
struct Track {
    before: HashSet<String>,
    names: Vec<String>,
}

fn run_case(case: &str, run: &mut Run, ctx: &mut Ctx, track: &mut Track) -> Result<String, String> {
    let tag = ctx.tag.clone();
    match case {
        "empty" => case_empty(run, ctx, track),
        "one-byte" => round_trip(run, ctx, track, case, 1, None),
        "piece-exact" => round_trip(run, ctx, track, case, PIECE, None),
        "piece-plus-one" => round_trip(run, ctx, track, case, PIECE + 1, None),
        "unicode-name" => {
            let name = format!("résumé 日本語 🎵 (copy) {tag}.txt");
            round_trip(run, ctx, track, case, 4096, Some(name))
        }
        "long-name" => {
            let mut name = format!("limits-{tag}-long ");
            while name.len() < 196 {
                name.push(char::from(b'a' + (name.len() % 26) as u8));
            }
            name.push_str(".txt");
            round_trip(run, ctx, track, case, 4096, Some(name))
        }
        "many" => case_many(run, ctx, track),
        "big" => case_big(run, ctx, track),
        _ => Err(format!("no case named {case}")),
    }
}

/// A 0-byte file: a clean refusal with a message, or an identical round trip.
fn case_empty(run: &mut Run, ctx: &mut Ctx, track: &mut Track) -> Result<String, String> {
    let name = format!("limits-{}-empty.bin", ctx.tag);
    let made = vec![ctx.make("empty", &name, 0)?];
    track.names.push(name);
    match upload_all(run, &made, mins(5))? {
        Err(m) if m.trim().is_empty() => Err("refused without a message".to_owned()),
        Err(m) => Ok(format!("refused: {m}")),
        Ok(rows) => {
            let out = ctx.output("empty");
            download_all(run, &rows, &out, mins(5))?;
            compare(&made, &out)?;
            Ok(format!(
                "accepted: uploaded ({} pieces), downloaded identical (0 bytes)",
                rows[0].pieces
            ))
        }
    }
}

/// One file of `size` bytes up and down; same bytes, size, pieces and name.
fn round_trip(
    run: &mut Run,
    ctx: &mut Ctx,
    track: &mut Track,
    case: &str,
    size: u64,
    name: Option<String>,
) -> Result<String, String> {
    let name = name.unwrap_or_else(|| format!("limits-{}-{case}.bin", ctx.tag));
    let made = vec![ctx.make(case, &name, size)?];
    track.names.push(name.clone());
    let started = Instant::now();
    let rows = upload_all(run, &made, budget(size))??;
    let up = started.elapsed().as_secs_f64();
    let f = &rows[0];
    let pieces = vault_core::piece_count(size, PIECE);
    if f.size != size || f.pieces != pieces {
        return Err(format!(
            "the library says {} bytes in {} pieces, expected {size} in {pieces}",
            f.size, f.pieces
        ));
    }
    let out = ctx.output(case);
    let started = Instant::now();
    download_all(run, &rows, &out, budget(size))?;
    let down = started.elapsed().as_secs_f64();
    compare(&made, &out)?;
    let chars = name.chars().count();
    Ok(format!(
        "{size} bytes, {pieces} pieces, up {up:.1} s, down {down:.1} s, same sha256, name kept ({chars} chars)"
    ))
}

/// Many small files queued at once.
fn case_many(run: &mut Run, ctx: &mut Ctx, track: &mut Track) -> Result<String, String> {
    let mut made = Vec::new();
    let mut total = 0;
    for i in 0..ctx.many {
        let size = ctx.rng.between(64 * 1024, 2 * MIB);
        let name = format!("limits-{}-many-{:03}.bin", ctx.tag, i + 1);
        made.push(ctx.make("many", &name, size)?);
        track.names.push(name);
        total += size;
    }
    let n = made.len();
    let mark = run.seen.log.len();
    let started = Instant::now();
    let rows = upload_all(run, &made, budget(total) + Duration::from_secs(10 * n as u64))??;
    let up = started.elapsed().as_secs_f64();
    let out = ctx.output("many");
    let started = Instant::now();
    download_all(run, &rows, &out, budget(total) + Duration::from_secs(10 * n as u64))?;
    let down = started.elapsed().as_secs_f64();
    compare(&made, &out)?;
    let mentions = rate_mentions(&run.seen, mark);
    Ok(format!(
        "{n} files, {:.1} MiB: all listed, all identical; up {up:.0} s, down {down:.0} s, total {:.0} s; \
         status lines about rate limits {mentions}",
        mib(total),
        up + down
    ))
}

/// One big file: speed, memory and CPU on the way up and down.
fn case_big(run: &mut Run, ctx: &mut Ctx, track: &mut Track) -> Result<String, String> {
    let size = ctx.big_mb * MIB;
    let name = format!("limits-{}-big.bin", ctx.tag);
    println!("  making {} MiB of random bytes", ctx.big_mb);
    let made = vec![ctx.make("big", &name, size)?];
    track.names.push(name);
    let idle = working_set();
    let speed = |secs: f64| mib(size) / secs.max(0.001);

    let cpu = cpu_time();
    let sampler = Sampler::start();
    let started = Instant::now();
    let rows = upload_all(run, &made, budget(size));
    let up = started.elapsed().as_secs_f64();
    let up_peak = sampler.finish();
    let up_cpu = cpu_time().saturating_sub(cpu).as_secs_f64();
    let up_line = format!(
        "upload {up:.0} s, {:.1} MiB/s, peak working set {:.0} MiB, CPU {up_cpu:.1} s",
        speed(up),
        mib(up_peak)
    );
    let rows = match rows {
        Ok(Ok(rows)) => rows,
        Ok(Err(e)) | Err(e) => return Err(format!("{e} ({up_line})")),
    };

    let out = ctx.output("big");
    let cpu = cpu_time();
    let sampler = Sampler::start();
    let started = Instant::now();
    let got = download_all(run, &rows, &out, budget(size));
    let down = started.elapsed().as_secs_f64();
    let down_peak = sampler.finish();
    let down_cpu = cpu_time().saturating_sub(cpu).as_secs_f64();
    let down_line = format!(
        "download {down:.0} s, {:.1} MiB/s, peak working set {:.0} MiB, CPU {down_cpu:.1} s",
        speed(down),
        mib(down_peak)
    );
    got.map_err(|e| format!("{e} ({up_line}; {down_line})"))?;
    compare(&made, &out)?;
    let detail = format!(
        "{} MiB, {} pieces; {up_line}; {down_line}; idle working set {:.0} MiB",
        ctx.big_mb,
        rows[0].pieces,
        mib(idle)
    );
    if mib(up_peak) > UPLOAD_BUDGET_MIB {
        return Err(format!(
            "{detail}; upload working set over the {UPLOAD_BUDGET_MIB:.0} MiB budget"
        ));
    }
    Ok(format!("{detail}; upload within the {UPLOAD_BUDGET_MIB:.0} MiB budget"))
}

fn ours(names: &[String], t: &TransferRow) -> bool {
    names.contains(&t.name)
}

/// Stops the case's unfinished transfers, deletes its files, and waits until
/// every piece is gone from Discord and the delete queue holds none of them.
fn cleanup(run: &mut Run, track: &Track) -> Result<String, String> {
    let stuck: Vec<String> = run
        .seen
        .transfers
        .iter()
        .filter(|t| ours(&track.names, t) && (t.id.starts_with("up:") || t.id.starts_with("down:")))
        .map(|t| t.id.clone())
        .collect();
    for row in &stuck {
        run.worker.send(Cmd::Cancel(row.clone()));
    }
    if !stuck.is_empty() {
        run.until(mins(5), |s| {
            s.transfers.iter().all(|t| !stuck.contains(&t.id)).then_some(())
        })
        .map_err(|e| format!("cancelling {stuck:?}: {e}"))?;
    }
    let cancelled_at = Instant::now();
    let mut ids: Vec<String> = stuck
        .iter()
        .filter_map(|r| r.strip_prefix("up:"))
        .map(str::to_owned)
        .collect();

    let files: Vec<FileRow> = run
        .seen
        .files
        .iter()
        .filter(|f| track.names.contains(&f.name) && !track.before.contains(&f.id))
        .cloned()
        .collect();
    let pieces: u64 = files.iter().map(|f| u64::from(f.pieces)).sum();
    let mark = run.seen.log.len();
    for f in &files {
        run.worker.send(Cmd::Delete(f.id.clone()));
    }
    ids.extend(files.iter().map(|f| f.id.clone()));
    let queue = store::deletes_file(&store::data_dir());
    let limit = Duration::from_secs(120 + 3 * (pieces + ids.len() as u64));
    run.until(limit, |s| {
        let refused = s.log[mark..].iter().find_map(|st| match st {
            Status::Problem(m) if m.starts_with("Couldn't delete") || m.contains("stay in Discord") => Some(m.clone()),
            _ => None,
        });
        if let Some(m) = refused {
            return Some(Err(m));
        }
        if let Some(m) = s.transfers.iter().filter(|t| ours(&track.names, t)).find_map(trouble) {
            return Some(Err(m));
        }
        let listed = s.files.iter().any(|f| files.iter().any(|g| g.id == f.id));
        let busy = s.transfers.iter().any(|t| ours(&track.names, t));
        let removed = files.iter().all(|f| {
            let note = format!("Deleted {}.", f.name);
            s.gone.contains(&format!("del:{}", f.id))
                || s.log[mark..]
                    .iter()
                    .any(|st| matches!(st, Status::Note(m) if *m == note))
        });
        // a cancelled upload's pieces are queued just after its row goes
        let settled = stuck.is_empty() || cancelled_at.elapsed() >= Duration::from_secs(10);
        if listed || busy || !removed || !settled {
            return None;
        }
        let left = std::fs::read_to_string(queue.as_path()).unwrap_or_default();
        (!ids.iter().any(|id| left.contains(id.as_str()))).then_some(Ok(()))
    })
    .and_then(|r| r)?;
    if files.is_empty() && stuck.is_empty() {
        return Ok("nothing to remove".to_owned());
    }
    Ok(format!(
        "{} files deleted, {} transfers cancelled, {pieces} pieces removed, delete queue clear",
        files.len(),
        stuck.len()
    ))
}

// ------------------------------------------------------------ signing in

fn sign_in(run: &mut Run) -> Result<String, String> {
    let first = run.until(mins(2), |s| s.gate.clone())?;
    if first == Gate::Ready {
        // the saved sign-in: let the refresh say whether it still holds
        let _ = run.until(mins(1), |s| {
            (s.status == "Quiet" || s.gate != Some(Gate::Ready)).then_some(())
        });
    }
    let mut how = "saved sign-in";
    if matches!(run.seen.gate, Some(Gate::Welcome(_))) {
        run.seen.gate = None;
        run.worker.send(Cmd::SignIn);
        run.until(mins(7), |s| match &s.gate {
            Some(Gate::Ready) | Some(Gate::ChooseChannel(Step::Idle)) => Some(Ok(())),
            Some(Gate::Welcome(Step::Failed(m))) => Some(Err(m.clone())),
            _ => None,
        })??;
        platform::read_session().ok_or("signed in, but no session in Credential Manager")?;
        how = "signed in";
    }
    if matches!(run.seen.gate, Some(Gate::ChooseChannel(_))) {
        run.seen.gate = None;
        run.worker.send(Cmd::PickChannel { from_settings: false });
        run.until(mins(7), |s| match &s.gate {
            Some(Gate::Ready) => Some(Ok(())),
            Some(Gate::ChooseChannel(Step::Failed(m))) => Some(Err(m.clone())),
            _ => None,
        })??;
    }
    // the refresh after sign-in fills the library; let it land
    let _ = run.until(mins(1), |s| (s.status == "Quiet").then_some(()));
    if run.seen.gate != Some(Gate::Ready) {
        return Err(format!("not at the library: {:?}", run.seen.gate));
    }
    Ok(format!("{how}, {} files in the library", run.seen.files.len()))
}

// ------------------------------------------------------------ main

struct Opts {
    work: PathBuf,
    big_mb: u64,
    many: usize,
    pieces: u8,
    only: Vec<String>,
    sign_out: bool,
}

fn value<'a>(it: &mut std::slice::Iter<'a, String>, flag: &str) -> Result<&'a str, String> {
    it.next()
        .map(String::as_str)
        .ok_or_else(|| format!("{flag} needs a value"))
}

fn parse(args: &[String]) -> Result<Opts, String> {
    let mut work = None;
    let mut opts = Opts {
        work: PathBuf::new(),
        big_mb: 1024,
        many: 25,
        pieces: 2,
        only: Vec::new(),
        sign_out: false,
    };
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--big-mb" => {
                opts.big_mb = value(&mut it, a)?
                    .parse()
                    .map_err(|_| "--big-mb takes a number of MiB")?
            }
            "--many" => opts.many = value(&mut it, a)?.parse().map_err(|_| "--many takes a number")?,
            "--pieces-at-once" => {
                opts.pieces = value(&mut it, a)?
                    .parse()
                    .map_err(|_| "--pieces-at-once takes 1, 2 or 3")?
            }
            "--only" => {
                opts.only = value(&mut it, a)?
                    .split(',')
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect()
            }
            "--sign-out" => opts.sign_out = true,
            flag if flag.starts_with("--") => return Err(format!("unknown option {flag}")),
            _ if work.is_none() => work = Some(PathBuf::from(a)),
            _ => return Err(format!("one work folder only, got another: {a}")),
        }
    }
    opts.work = work.ok_or("no work folder")?;
    if !(1..=3).contains(&opts.pieces) {
        return Err("--pieces-at-once takes 1, 2 or 3".to_owned());
    }
    if opts.big_mb == 0 || opts.many == 0 {
        return Err("--big-mb and --many take at least 1".to_owned());
    }
    if let Some(bad) = opts.only.iter().find(|c| !CASES.contains(&c.as_str())) {
        return Err(format!("no case named {bad}; the cases: {}", CASES.join(",")));
    }
    Ok(opts)
}

fn report(kind: &str, name: &str, r: Result<String, String>, extra: &str) -> bool {
    match r {
        Ok(detail) => {
            println!("{kind} {name} ok {detail}{extra}");
            true
        }
        Err(detail) => {
            println!("{kind} {name} FAIL {detail}{extra}");
            false
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let opts = match parse(&args) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("{e}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    if std::env::var("DISCVAULT_PROFILE").is_err() || std::env::var("DISCVAULT_DATA_DIR").is_err() {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    }
    let _ = tracing::subscriber::set_global_default(Logs);
    let cases: Vec<&str> = CASES
        .iter()
        .copied()
        .filter(|c| opts.only.is_empty() || opts.only.iter().any(|o| o == c))
        .collect();
    let total = cases.len();

    let seed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(1)
        ^ u64::from(std::process::id());
    let mut rng = Rng(seed);
    let tag = format!("{:06x}", rng.bits() & 0xFF_FFFF);
    println!(
        "  run {tag}: {total} cases, pieces at once {}, big {} MiB, many {}",
        opts.pieces, opts.big_mb, opts.many
    );
    let mut ctx = Ctx {
        work: opts.work.clone(),
        tag,
        big_mb: opts.big_mb,
        many: opts.many,
        rng,
    };

    let worker = match Worker::start(egui::Context::default(), store::data_dir(), opts.pieces) {
        Ok(w) => w,
        Err(e) => {
            println!("STEP start FAIL {e}");
            println!("SUMMARY 0/{total}");
            return ExitCode::FAILURE;
        }
    };
    worker.send(Cmd::Start);
    let mut run = Run {
        worker,
        seen: Seen {
            gate: None,
            files: Vec::new(),
            transfers: Vec::new(),
            gone: HashSet::new(),
            log: Vec::new(),
            status: String::new(),
        },
        tick: Instant::now(),
    };
    if !report("STEP", "sign-in", sign_in(&mut run), "") {
        println!("SUMMARY 0/{total}");
        return ExitCode::FAILURE;
    }

    let mut passed = 0;
    for case in &cases {
        println!("  -- {case}");
        let mut track = Track {
            before: run.seen.files.iter().map(|f| f.id.clone()).collect(),
            names: Vec::new(),
        };
        let (waits, waited) = rate_waits();
        let r = run_case(case, &mut run, &mut ctx, &mut track);
        let (waits_now, waited_now) = rate_waits();
        let extra = format!(
            "; rate-limit waits {} ({:.1} s)",
            waits_now - waits,
            waited_now - waited
        );
        let ok = report("CASE", case, r, &extra);
        let clean = report("CLEANUP", case, cleanup(&mut run, &track), "");
        if ok && clean {
            passed += 1;
            let _ = std::fs::remove_dir_all(ctx.input(case));
            let _ = std::fs::remove_dir_all(ctx.output(case));
        }
    }

    let mut signed_out = true;
    if opts.sign_out {
        run.worker.send(Cmd::SignOut);
        let out = run
            .until(mins(2), |s| {
                matches!(s.gate, Some(Gate::Welcome(Step::Idle))).then_some(())
            })
            .and_then(|()| match platform::read_session() {
                None => Ok("welcome screen; Credential Manager has no session".to_owned()),
                Some(_) => Err("session still saved".to_owned()),
            });
        signed_out = report("STEP", "sign-out", out, "");
    }
    println!("SUMMARY {passed}/{total}");
    if passed == total && signed_out {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
