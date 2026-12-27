//! Debounced, nonrecursive directory watches served by a single shared thread. A watch survives directory removal and
//! recreation. If setup fails, only live reload is disabled.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{OnceLock, mpsc};
use std::thread;
use std::time::{Duration, Instant};

pub const DEBOUNCE: Duration = Duration::from_millis(50);

const REARM_INTERVAL: Duration = Duration::from_millis(250);

type Filter = Box<dyn Fn(&OsStr) -> bool + Send>;
type Callback = Box<dyn FnMut() + Send>;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// A running watch; dropping it unregisters the watch and drops its callback.
pub struct Watch {
    id: u64,
    _also: Option<Box<Watch>>,
}

impl Watch {
    /// Keeps `other` running for as long as this watch.
    pub fn with(mut self, other: Option<Watch>) -> Watch {
        self._also = other.map(Box::new);
        self
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        platform::remove(self.id);
    }
}

/// Whether `OPENCODE_FILEWATCHER_DISABLE`, else `OPENCODE_DISABLE_FILEWATCHER`, is `1` or `true`.
pub fn disabled(var: impl Fn(&str) -> Option<String>) -> bool {
    var("OPENCODE_FILEWATCHER_DISABLE")
        .or_else(|| var("OPENCODE_DISABLE_FILEWATCHER"))
        .is_some_and(|value| value == "1" || value.to_lowercase() == "true")
}

/// Watches `dir` and calls `on_change` once events whose file name passes `filter` have been quiet for
/// `debounce`. A lost event queue, and the directory going away or coming back, count as changes.
pub fn watch(
    dir: &Path,
    filter: impl Fn(&OsStr) -> bool + Send + Sync + 'static,
    debounce: Duration,
    on_change: impl FnMut() + Send + 'static,
) -> Option<Watch> {
    if disabled(|name| std::env::var(name).ok()) {
        return None;
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    platform::add(id, dir, Box::new(filter), debounce, Box::new(on_change))
        .inspect_err(|error| log::error!("Failed to watch path, live-reload disabled: {}: {error}", dir.display()))
        .ok()?;
    Some(Watch { id, _also: None })
}

fn call_safely(on_change: &mut Callback) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(on_change));
}

#[cfg(target_os = "linux")]
mod platform {
    use std::io::{Read, Write};
    use std::mem::MaybeUninit;
    use std::os::fd::OwnedFd;
    use std::os::unix::ffi::OsStrExt;
    use std::sync::Arc;
    use std::sync::atomic::AtomicBool;

    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    use rustix::fs::inotify::{self, CreateFlags, ReadFlags, WatchFlags};
    use rustix::io::Errno;

    use super::*;

    // libuv's `fs.watch` mask, which TS `safeWatch` uses, plus CLOSE_WRITE. Not OPEN: reading a watched file would
    // trigger another reload.
    const MASK: WatchFlags = WatchFlags::CREATE
        .union(WatchFlags::MODIFY)
        .union(WatchFlags::ATTRIB)
        .union(WatchFlags::CLOSE_WRITE)
        .union(WatchFlags::MOVED_TO)
        .union(WatchFlags::MOVED_FROM)
        .union(WatchFlags::DELETE)
        .union(WatchFlags::DELETE_SELF)
        .union(WatchFlags::MOVE_SELF);

    enum Cmd {
        Add {
            id: u64,
            dir: PathBuf,
            filter: Filter,
            debounce: Duration,
            on_change: Callback,
            reply: mpsc::Sender<Result<(), String>>,
        },
        Remove(u64),
    }

    struct Entry {
        dir: PathBuf,
        wd: Option<i32>,
        filter: Filter,
        debounce: Duration,
        on_change: Callback,
        due: Option<Instant>,
    }

    struct Hub {
        tx: mpsc::Sender<Cmd>,
        wake: std::io::PipeWriter,
        woken: Arc<AtomicBool>,
    }

    impl Hub {
        fn send(&self, cmd: Cmd) -> Result<(), String> {
            self.tx.send(cmd).map_err(|_| "file watcher thread stopped".to_owned())?;
            if !self.woken.swap(true, Ordering::SeqCst) {
                let _ = (&self.wake).write(&[1]);
            }
            Ok(())
        }
    }

    static HUB: OnceLock<Result<Hub, String>> = OnceLock::new();

    fn hub() -> Result<&'static Hub, String> {
        HUB.get_or_init(|| {
            let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK).map_err(|error| error.to_string())?;
            let (wake_rx, wake_tx) = std::io::pipe().map_err(|error| error.to_string())?;
            let (tx, rx) = mpsc::channel::<Cmd>();
            let woken = Arc::new(AtomicBool::new(false));
            let woken_thread = woken.clone();
            thread::Builder::new()
                .name("file-watch".to_owned())
                .spawn(move || {
                    if let Err(error) = run(&fd, &wake_rx, &woken_thread, &rx) {
                        log::error!("File watcher stopped, live-reload disabled: {error}");
                    }
                })
                .map_err(|error| error.to_string())?;
            Ok(Hub { tx, wake: wake_tx, woken })
        })
        .as_ref()
        .map_err(Clone::clone)
    }

    pub(super) fn add(
        id: u64,
        dir: &Path,
        filter: Filter,
        debounce: Duration,
        on_change: Callback,
    ) -> Result<(), String> {
        let hub = hub()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        hub.send(Cmd::Add { id, dir: dir.to_path_buf(), filter, debounce, on_change, reply: reply_tx })?;
        reply_rx.recv().map_err(|_| "file watcher thread stopped".to_owned())?
    }

    pub(super) fn remove(id: u64) {
        if let Some(Ok(hub)) = HUB.get() {
            let _ = hub.send(Cmd::Remove(id));
        }
    }

    fn run(
        fd: &OwnedFd,
        mut wake_rx: &std::io::PipeReader,
        woken: &AtomicBool,
        rx: &mpsc::Receiver<Cmd>,
    ) -> rustix::io::Result<()> {
        let mut entries: HashMap<u64, Entry> = HashMap::new();
        let mut buf = [MaybeUninit::<u8>::uninit(); 4096];
        let mut next_rearm: Option<Instant> = None;

        loop {
            let now = Instant::now();
            if entries.values().any(|entry| entry.wd.is_none()) {
                if next_rearm.is_none_or(|at| now >= at) {
                    for entry in entries.values_mut().filter(|entry| entry.wd.is_none()) {
                        if let Ok(wd) = inotify::add_watch(fd, &entry.dir, MASK) {
                            entry.wd = Some(wd);
                            entry.due = Some(now + entry.debounce);
                        }
                    }
                    next_rearm = entries.values().any(|entry| entry.wd.is_none()).then(|| now + REARM_INTERVAL);
                }
            } else {
                next_rearm = None;
            }

            let due_ids: Vec<u64> =
                entries.iter().filter_map(|(&id, entry)| entry.due.is_some_and(|at| now >= at).then_some(id)).collect();
            for id in due_ids {
                if let Some(entry) = entries.get_mut(&id) {
                    entry.due = None;
                    call_safely(&mut entry.on_change);
                }
            }

            // Re-drain commands that a callback may have queued before computing the poll timeout.
            if drain_cmds(fd, rx, &mut entries) {
                continue;
            }

            let now = Instant::now();
            let timeout = entries.values().filter_map(|entry| entry.due).chain(next_rearm).min().map(|at| {
                let wait = at.saturating_duration_since(now);
                Timespec { tv_sec: wait.as_secs() as _, tv_nsec: wait.subsec_nanos() as _ }
            });

            let mut fds = [PollFd::new(wake_rx, PollFlags::IN), PollFd::new(fd, PollFlags::IN)];
            match poll(&mut fds, timeout.as_ref()) {
                Err(Errno::INTR) => continue,
                result => result?,
            };

            if !fds[0].revents().is_empty() {
                let mut scratch = [0u8; 64];
                let _ = wake_rx.read(&mut scratch);
                woken.store(false, Ordering::SeqCst);
            }
            drain_cmds(fd, rx, &mut entries);

            if fds[1].revents().is_empty() {
                continue;
            }

            let now = Instant::now();
            let mut overflow = false;
            let mut lost_wds: Vec<(i32, bool)> = Vec::new();
            let mut reader = inotify::Reader::new(fd, &mut buf);
            loop {
                let event = match reader.next() {
                    Err(Errno::AGAIN | Errno::INTR) => break,
                    result => result?,
                };
                if event.events().contains(ReadFlags::QUEUE_OVERFLOW) {
                    overflow = true;
                    continue;
                }
                let wd = event.wd();
                let flags = event.events();
                let lost = flags.intersects(ReadFlags::IGNORED | ReadFlags::DELETE_SELF | ReadFlags::MOVE_SELF);
                let name = event.file_name().map(|name| OsStr::from_bytes(name.to_bytes()));
                for entry in entries.values_mut().filter(|entry| entry.wd == Some(wd)) {
                    if lost {
                        entry.wd = None;
                        entry.due = Some(now + entry.debounce);
                        continue;
                    }
                    if name.is_some_and(|name| (entry.filter)(name)) {
                        entry.due = Some(now + entry.debounce);
                    }
                }
                if lost {
                    lost_wds.push((wd, flags.contains(ReadFlags::IGNORED)));
                }
            }
            for (wd, ignored) in lost_wds {
                if !ignored && !entries.values().any(|entry| entry.wd == Some(wd)) {
                    let _ = inotify::remove_watch(fd, wd);
                }
            }
            if overflow {
                let mut stale = Vec::new();
                for entry in entries.values_mut() {
                    if let Some(wd) = entry.wd {
                        match inotify::add_watch(fd, &entry.dir, MASK) {
                            Ok(fresh) if fresh == wd => {}
                            _ => {
                                entry.wd = None;
                                stale.push(wd);
                            }
                        }
                    }
                    entry.due = Some(now + entry.debounce);
                }
                for wd in stale {
                    if !entries.values().any(|entry| entry.wd == Some(wd)) {
                        let _ = inotify::remove_watch(fd, wd);
                    }
                }
            }
        }
    }

    fn drain_cmds(fd: &OwnedFd, rx: &mpsc::Receiver<Cmd>, entries: &mut HashMap<u64, Entry>) -> bool {
        let mut changed = false;
        while let Ok(cmd) = rx.try_recv() {
            changed = true;
            handle_cmd(fd, entries, cmd);
        }
        changed
    }

    fn handle_cmd(fd: &OwnedFd, entries: &mut HashMap<u64, Entry>, cmd: Cmd) {
        match cmd {
            Cmd::Add { id, dir, filter, debounce, on_change, reply } => {
                let result = inotify::add_watch(fd, &dir, MASK)
                    .map(|wd| {
                        entries.insert(id, Entry { dir, wd: Some(wd), filter, debounce, on_change, due: None });
                    })
                    .map_err(|error| error.to_string());
                let _ = reply.send(result);
            }
            Cmd::Remove(id) => {
                if let Some(entry) = entries.remove(&id)
                    && let Some(wd) = entry.wd
                    && !entries.values().any(|other| other.wd == Some(wd))
                {
                    let _ = inotify::remove_watch(fd, wd);
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn read_wds(fd: &OwnedFd, file: &OsStr) -> Vec<i32> {
            let mut buf = [MaybeUninit::<u8>::uninit(); 4096];
            let mut reader = inotify::Reader::new(fd, &mut buf);
            let mut wds = Vec::new();
            loop {
                match reader.next() {
                    Ok(event) => {
                        let name = event.file_name().map(|name| OsStr::from_bytes(name.to_bytes()));
                        if name == Some(file) {
                            wds.push(event.wd());
                        }
                    }
                    Err(Errno::AGAIN | Errno::INTR) => break,
                    Err(error) => panic!("inotify read failed: {error}"),
                }
            }
            wds
        }

        fn add_cmd(id: u64, dir: &Path) -> (Cmd, mpsc::Receiver<Result<(), String>>) {
            let (reply, rx) = mpsc::channel();
            let cmd = Cmd::Add {
                id,
                dir: dir.to_path_buf(),
                filter: Box::new(|_| true),
                debounce: DEBOUNCE,
                on_change: Box::new(|| {}),
                reply,
            };
            (cmd, rx)
        }

        #[test]
        fn add_and_remove_for_same_dir_leave_live_watch() {
            let dir = opencode_util::temp::tempdir().unwrap();
            let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK).unwrap();
            let mut entries = HashMap::new();

            // Remove before Add: the old wd is removed, and Add gets a fresh live wd.
            let (cmd1, rx1) = add_cmd(1, dir.path());
            handle_cmd(&fd, &mut entries, cmd1);
            rx1.recv().unwrap().unwrap();
            let wd1 = entries[&1].wd.unwrap();

            handle_cmd(&fd, &mut entries, Cmd::Remove(1));
            assert!(entries.is_empty());

            let (cmd2, rx2) = add_cmd(2, dir.path());
            handle_cmd(&fd, &mut entries, cmd2);
            rx2.recv().unwrap().unwrap();
            let wd2 = entries[&2].wd.unwrap();
            assert_ne!(wd2, wd1);

            std::fs::write(dir.path().join("after_remove"), "1").unwrap();
            assert!(read_wds(&fd, OsStr::new("after_remove")).contains(&wd2));

            // Add before Remove: both share wd2, so removing 2 keeps wd2 alive for 3.
            let (cmd3, rx3) = add_cmd(3, dir.path());
            handle_cmd(&fd, &mut entries, cmd3);
            rx3.recv().unwrap().unwrap();
            assert_eq!(entries[&3].wd, Some(wd2));

            handle_cmd(&fd, &mut entries, Cmd::Remove(2));
            std::fs::write(dir.path().join("shared"), "2").unwrap();
            assert!(read_wds(&fd, OsStr::new("shared")).contains(&wd2));
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use notify::{RecursiveMode, Watcher};
    use std::sync::{Arc, Mutex};

    use super::*;

    enum Cmd {
        Add {
            id: u64,
            dir: PathBuf,
            filter: Filter,
            debounce: Duration,
            on_change: Callback,
            reply: mpsc::Sender<Result<(), String>>,
        },
        Remove(u64),
        Event(Vec<PathBuf>),
    }

    struct Entry {
        dir: PathBuf,
        canonical: PathBuf,
        armed: bool,
        filter: Filter,
        debounce: Duration,
        on_change: Callback,
        due: Option<Instant>,
    }

    struct Hub {
        tx: Mutex<mpsc::Sender<(Instant, Cmd)>>,
    }

    impl Hub {
        fn send(&self, cmd: Cmd) -> Result<(), String> {
            // Stamp and enqueue together: all producers share the same FIFO clock. In particular,
            // an OS event keeps its receipt time even if the consumer is descheduled.
            let tx = self.tx.lock().map_err(|_| "file watcher thread stopped".to_owned())?;
            tx.send((Instant::now(), cmd)).map_err(|_| "file watcher thread stopped".to_owned())
        }

        fn poll(&self, rx: &mpsc::Receiver<(Instant, Cmd)>) -> (Instant, Option<Cmd>) {
            // The empty-queue watermark must be atomic with enqueue, otherwise an earlier stamped
            // event could arrive after we have already fired a later quiet boundary.
            let _tx = self.tx.lock().unwrap();
            match rx.try_recv() {
                Ok((at, cmd)) => (at, Some(cmd)),
                Err(_) => (Instant::now(), None),
            }
        }
    }

    static HUB: OnceLock<Result<Arc<Hub>, String>> = OnceLock::new();

    fn hub() -> Result<&'static Arc<Hub>, String> {
        HUB.get_or_init(|| {
            let (tx, rx) = mpsc::channel();
            let tx = Arc::new(Hub { tx: Mutex::new(tx) });
            let event_tx = tx.clone();
            let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if let Ok(event) = event {
                    let _ = event_tx.send(Cmd::Event(event.paths));
                }
            })
            .map_err(|error| error.to_string())?;
            let queue = tx.clone();
            thread::Builder::new()
                .name("file-watch".to_owned())
                .spawn(move || run(watcher, rx, queue))
                .map_err(|error| error.to_string())?;
            Ok(tx)
        })
        .as_ref()
        .map_err(Clone::clone)
    }

    pub(super) fn add(
        id: u64,
        dir: &Path,
        filter: Filter,
        debounce: Duration,
        on_change: Callback,
    ) -> Result<(), String> {
        let tx = hub()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(Cmd::Add { id, dir: dir.to_path_buf(), filter, debounce, on_change, reply: reply_tx })
            .map_err(|_| "file watcher thread stopped".to_owned())?;
        reply_rx.recv().map_err(|_| "file watcher thread stopped".to_owned())?
    }

    pub(super) fn remove(id: u64) {
        if let Some(Ok(tx)) = HUB.get() {
            let _ = tx.send(Cmd::Remove(id));
        }
    }

    fn run(mut watcher: notify::RecommendedWatcher, rx: mpsc::Receiver<(Instant, Cmd)>, queue: Arc<Hub>) {
        let mut entries: HashMap<u64, Entry> = HashMap::new();
        let mut next_rearm = Instant::now() + REARM_INTERVAL;
        let mut pending = None;

        loop {
            let (at, cmd) = pending.take().map_or_else(|| queue.poll(&rx), |(at, cmd)| (at, Some(cmd)));
            let received = cmd.is_some();
            step(&mut watcher, &mut entries, &mut next_rearm, at, cmd);
            if received {
                continue;
            }

            let now = Instant::now();
            let timeout = if entries.is_empty() {
                None
            } else {
                Some(
                    entries
                        .values()
                        .filter_map(|entry| entry.due)
                        .chain(std::iter::once(next_rearm))
                        .min()
                        .unwrap()
                        .saturating_duration_since(now),
                )
            };

            pending = match timeout {
                Some(wait) => match rx.recv_timeout(wait) {
                    Ok(cmd) => Some(cmd),
                    Err(mpsc::RecvTimeoutError::Timeout) => None,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                },
                None => match rx.recv() {
                    Ok(cmd) => Some(cmd),
                    Err(_) => return,
                },
            };
        }
    }

    fn step(
        watcher: &mut notify::RecommendedWatcher,
        entries: &mut HashMap<u64, Entry>,
        next_rearm: &mut Instant,
        now: Instant,
        cmd: Option<Cmd>,
    ) {
        // Advance to each command's receipt time, not the time we finally consume it. One
        // command per turn also lets unrelated callbacks and rearming progress under load.
        if now >= *next_rearm {
            for entry in entries.values_mut() {
                if entry.armed == entry.dir.is_dir() {
                    continue;
                }
                entry.armed = if entry.armed {
                    let _ = watcher.unwatch(&entry.dir);
                    false
                } else {
                    watcher.watch(&entry.dir, RecursiveMode::NonRecursive).is_ok()
                };
                entry.due = Some(now + entry.debounce);
            }
            *next_rearm = now + REARM_INTERVAL;
        }

        let due_ids: Vec<u64> =
            entries.iter().filter_map(|(&id, entry)| entry.due.is_some_and(|at| now >= at).then_some(id)).collect();
        for id in due_ids {
            if let Some(entry) = entries.get_mut(&id) {
                entry.due = None;
                call_safely(&mut entry.on_change);
            }
        }
        if let Some(cmd) = cmd {
            handle_cmd(watcher, entries, cmd, now);
        }
    }

    fn handle_cmd(watcher: &mut notify::RecommendedWatcher, entries: &mut HashMap<u64, Entry>, cmd: Cmd, at: Instant) {
        match cmd {
            Cmd::Add { id, dir, filter, debounce, on_change, reply } => {
                let already = entries.values().any(|entry| entry.armed && entry.dir == dir);
                let result = if already {
                    Ok(())
                } else {
                    watcher.watch(&dir, RecursiveMode::NonRecursive).map_err(|error| error.to_string())
                };
                if result.is_ok() {
                    let canonical = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
                    entries.insert(id, Entry { dir, canonical, armed: true, filter, debounce, on_change, due: None });
                }
                let _ = reply.send(result);
            }
            Cmd::Remove(id) => {
                if let Some(entry) = entries.remove(&id)
                    && entry.armed
                    && !entries.values().any(|other| other.armed && other.dir == entry.dir)
                {
                    let _ = watcher.unwatch(&entry.dir);
                }
            }
            Cmd::Event(paths) => {
                for entry in entries.values_mut() {
                    let matched = paths.iter().any(|path| {
                        path.parent().is_some_and(|parent| parent == entry.dir || parent == entry.canonical)
                            && path.file_name().is_some_and(&*entry.filter)
                    });
                    if matched {
                        entry.due = Some(at + entry.debounce);
                    }
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        // Queue explicit receipt times, then consume without sleeps. The watcher is real, but its
        // notifications are ignored: these tests control only the hub's FIFO and logical clock.
        struct Fixture {
            watcher: notify::RecommendedWatcher,
            dir: opencode_util::temp::TempDir,
            queue: Hub,
            rx: mpsc::Receiver<(Instant, Cmd)>,
            entries: HashMap<u64, Entry>,
            next_rearm: Instant,
            start: Instant,
            callbacks: mpsc::Receiver<u64>,
            callback_tx: mpsc::Sender<u64>,
        }

        impl Fixture {
            fn new() -> Self {
                let (tx, rx) = mpsc::channel();
                let (callback_tx, callbacks) = mpsc::channel();
                let start = Instant::now();
                Self {
                    watcher: notify::recommended_watcher(|_| {}).unwrap(),
                    dir: opencode_util::temp::tempdir().unwrap(),
                    queue: Hub { tx: Mutex::new(tx) },
                    rx,
                    entries: HashMap::new(),
                    next_rearm: start + REARM_INTERVAL,
                    start,
                    callbacks,
                    callback_tx,
                }
            }

            fn enqueue(&self, ms: u64, cmd: Cmd) {
                self.queue.tx.lock().unwrap().send((self.start + Duration::from_millis(ms), cmd)).unwrap();
            }

            fn event(&self, ms: u64, path: PathBuf) {
                self.enqueue(ms, Cmd::Event(vec![path]));
            }

            fn next(&mut self) {
                let (at, cmd) = self.queue.poll(&self.rx);
                assert!(cmd.is_some());
                step(&mut self.watcher, &mut self.entries, &mut self.next_rearm, at, cmd);
            }

            fn idle(&mut self, ms: u64) {
                assert!(self.rx.try_recv().is_err());
                step(
                    &mut self.watcher,
                    &mut self.entries,
                    &mut self.next_rearm,
                    self.start + Duration::from_millis(ms),
                    None,
                );
            }

            fn enqueue_add(
                &self,
                ms: u64,
                id: u64,
                name: &'static str,
                debounce: Duration,
            ) -> mpsc::Receiver<Result<(), String>> {
                let (reply, rx) = mpsc::channel();
                let tx = self.callback_tx.clone();
                self.enqueue(
                    ms,
                    Cmd::Add {
                        id,
                        dir: self.dir.path().to_path_buf(),
                        filter: Box::new(move |file| file == OsStr::new(name)),
                        debounce,
                        on_change: Box::new(move || tx.send(id).unwrap()),
                        reply,
                    },
                );
                rx
            }

            fn add(&mut self, id: u64, name: &'static str, debounce: Duration) {
                let rx = self.enqueue_add(0, id, name, debounce);
                self.next();
                rx.recv().unwrap().unwrap();
            }

            fn fired(&self) -> Vec<u64> {
                self.callbacks.try_iter().collect()
            }
        }

        #[test]
        fn queued_events_preserve_each_quiet_boundary() {
            for (gap, expected) in [(30, 1), (49, 1), (50, 2), (51, 2), (100, 2)] {
                let mut fixture = Fixture::new();
                fixture.add(1, "a.json", DEBOUNCE);
                let path = fixture.dir.path().join("a.json");
                // Both events are already queued before the consumer resumes. In wall-clock
                // terms it may be arbitrarily late; only these receipt times determine bursts.
                fixture.event(0, path.clone());
                fixture.event(gap, path);
                fixture.next();
                fixture.next();
                fixture.idle(200);
                assert_eq!(fixture.fired(), vec![1; expected], "gap={gap}ms");
            }
        }

        #[test]
        fn unrelated_events_do_not_extend_a_watch_deadline() {
            let mut fixture = Fixture::new();
            fixture.add(1, "a.json", DEBOUNCE);
            let path = fixture.dir.path().join("a.json");
            fixture.event(0, path.clone());
            fixture.event(30, fixture.dir.path().join("b.json"));
            fixture.event(40, fixture.dir.path().join("child").join("a.json"));
            fixture.event(45, fixture.dir.path().with_file_name("elsewhere").join("a.json"));
            for _ in 0..4 {
                fixture.next();
            }
            fixture.idle(50);
            assert_eq!(fixture.fired(), vec![1]);
            fixture.idle(200);
            assert!(fixture.fired().is_empty());
        }

        #[test]
        fn each_watch_has_its_own_quiet_boundary() {
            let mut fixture = Fixture::new();
            fixture.add(1, "a.json", DEBOUNCE);
            fixture.add(2, "a.json", Duration::from_millis(120));
            let path = fixture.dir.path().join("a.json");
            fixture.event(0, path.clone());
            fixture.event(100, path);
            fixture.next();
            fixture.next();
            assert_eq!(fixture.fired(), vec![1]);
            fixture.idle(150);
            assert_eq!(fixture.fired(), vec![1]);
            fixture.idle(220);
            assert_eq!(fixture.fired(), vec![2]);
        }

        #[test]
        fn remove_cancels_pending_callback_and_preserves_a_shared_watch() {
            let mut fixture = Fixture::new();
            fixture.add(1, "a.json", DEBOUNCE);
            fixture.add(2, "b.json", DEBOUNCE);
            fixture.event(0, fixture.dir.path().join("a.json"));
            fixture.enqueue(30, Cmd::Remove(1));
            fixture.event(100, fixture.dir.path().join("b.json"));
            for _ in 0..3 {
                fixture.next();
            }
            fixture.idle(150);
            assert_eq!(fixture.fired(), vec![2]);
            assert!(!fixture.entries.contains_key(&1));
            // The shared OS subscription was not removed with entry 1.
            fixture.watcher.unwatch(fixture.dir.path()).unwrap();
        }

        #[test]
        fn queued_remove_does_not_erase_an_earlier_quiet_boundary() {
            let mut fixture = Fixture::new();
            fixture.add(1, "a.json", DEBOUNCE);
            fixture.event(0, fixture.dir.path().join("a.json"));
            fixture.enqueue(100, Cmd::Remove(1));
            fixture.next();
            fixture.next();
            assert_eq!(fixture.fired(), vec![1]);
            assert!(fixture.entries.is_empty());
            fixture.idle(200);
            assert!(fixture.fired().is_empty());
        }

        #[test]
        fn queued_add_observes_only_events_after_registration() {
            let mut fixture = Fixture::new();
            let path = fixture.dir.path().join("a.json");
            fixture.event(0, path.clone());
            let reply = fixture.enqueue_add(30, 1, "a.json", DEBOUNCE);
            fixture.event(100, path);
            fixture.next();
            fixture.next();
            reply.recv().unwrap().unwrap();
            assert!(fixture.entries[&1].due.is_none());
            fixture.next();
            fixture.idle(150);
            assert_eq!(fixture.fired(), vec![1]);
        }

        #[test]
        fn callbacks_and_rearming_progress_with_a_nonempty_queue() {
            let mut fixture = Fixture::new();
            fixture.add(1, "a.json", DEBOUNCE);
            fixture.event(0, fixture.dir.path().join("a.json"));
            for ms in 1..=400 {
                fixture.event(ms, fixture.dir.path().join("ignored"));
            }
            fixture.next();
            for _ in 1..=50 {
                fixture.next();
            }
            assert_eq!(fixture.fired(), vec![1]);
            // Model a lost OS subscription while retaining queued unrelated traffic.
            fixture.watcher.unwatch(fixture.dir.path()).unwrap();
            fixture.entries.get_mut(&1).unwrap().armed = false;
            for _ in 51..=250 {
                fixture.next();
            }
            assert!(fixture.entries[&1].armed);
            assert_eq!(fixture.next_rearm, fixture.start + 2 * REARM_INTERVAL);
            for _ in 251..=300 {
                fixture.next();
            }
            assert_eq!(fixture.fired(), vec![1]);
            // There are still 100 commands queued: neither callback required a full drain.
            assert!(fixture.rx.try_recv().is_ok());
        }

        #[test]
        fn enqueue_and_empty_watermarks_share_a_monotonic_clock() {
            let (tx, rx) = mpsc::channel();
            let queue = Hub { tx: Mutex::new(tx) };
            let (before, none) = queue.poll(&rx);
            assert!(none.is_none());
            queue.send(Cmd::Remove(1)).unwrap();
            queue.send(Cmd::Remove(2)).unwrap();
            let (first, one) = queue.poll(&rx);
            let (second, two) = queue.poll(&rx);
            let (after, none) = queue.poll(&rx);
            assert!(before <= first && first <= second && second <= after);
            assert!(matches!(one, Some(Cmd::Remove(1))));
            assert!(matches!(two, Some(Cmd::Remove(2))));
            assert!(none.is_none());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disable_switches_follow_typescript() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.to_string())
        };
        assert!(disabled(env(&[("OPENCODE_FILEWATCHER_DISABLE", "1")])));
        assert!(disabled(env(&[("OPENCODE_DISABLE_FILEWATCHER", "TRUE")])));
        assert!(!disabled(env(&[("OPENCODE_FILEWATCHER_DISABLE", "0"), ("OPENCODE_DISABLE_FILEWATCHER", "1")])));
        assert!(!disabled(env(&[])));
    }

    #[test]
    fn a_burst_of_writes_gives_one_callback() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let (tx, rx) = mpsc::channel();
        let _watch = watch(dir.path(), |name| name == "a.json", DEBOUNCE, move || tx.send(()).unwrap()).unwrap();
        for index in 0..5 {
            std::fs::write(dir.path().join("a.json"), index.to_string()).unwrap();
        }
        std::fs::write(dir.path().join("other"), "x").unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let quiet = Instant::now();
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
        assert!(quiet.elapsed() >= Duration::from_millis(300));
        std::fs::write(dir.path().join("other"), "y").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn an_atomic_save_over_a_watched_file_calls_back() {
        let dir = opencode_util::temp::tempdir().unwrap();
        std::fs::write(dir.path().join("a.json"), "0").unwrap();
        let (tx, rx) = mpsc::channel();
        let _watch = watch(dir.path(), |name| name == "a.json", DEBOUNCE, move || tx.send(()).unwrap()).unwrap();
        std::fs::write(dir.path().join("a.json.tmp"), "1").unwrap();
        std::fs::rename(dir.path().join("a.json.tmp"), dir.path().join("a.json")).unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_permission_change_calls_back() {
        use std::os::unix::fs::PermissionsExt;
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("a.json");
        std::fs::write(&file, "{}").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        let (tx, rx) = mpsc::channel();
        let _watch = watch(dir.path(), |name| name == "a.json", DEBOUNCE, move || tx.send(()).unwrap()).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
    }

    #[test]
    fn dropping_the_watch_ends_its_threads() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let (tx, rx) = mpsc::channel::<()>();
        let watch = watch(dir.path(), |_| true, DEBOUNCE, move || tx.send(()).unwrap()).unwrap();
        drop(watch);
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Err(mpsc::RecvTimeoutError::Disconnected));
    }
}
