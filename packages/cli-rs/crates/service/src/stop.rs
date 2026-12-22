//! Stops the registered service and waits for its process to exit.

use opencode_api::transport::Transport;
use opencode_local::lock;
use opencode_local::registration::{self, Registration};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::handoff;
use crate::probe::{self, REQUEST_TIMEOUT};

/// What happens to persistent terminals (`StopOptions.pty`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Pty {
    /// Drop any published handoff.
    #[default]
    Clear,
    /// Publish the terminals for the next service first.
    Handoff,
}

/// The SIGTERM grace period and the wait after SIGKILL: `attempts` polls `interval` apart.
#[derive(Clone, Copy, Debug)]
pub struct Poll {
    pub interval: Duration,
    pub attempts: u32,
}

impl Default for Poll {
    /// 50 ms × 100 (`stopPollInterval`, `stopPollAttempts`).
    fn default() -> Self {
        Self { interval: Duration::from_millis(50), attempts: 100 }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Server process {0} is still running")]
    StillRunning(u32),
    #[error(
        "Process {pid} is not the OpenCode server registered in {}, so it was not stopped. Remove that file if the server is gone.",
        file.display()
    )]
    NotTheServer { pid: u32, file: PathBuf },
}

/// Stops the registered service. Never signal a PID that has been reused by another process.
pub async fn stop(transport: Arc<dyn Transport>, file: &Path, pty: Pty, poll: Poll) -> Result<(), Error> {
    stop_info(transport, file, registration::read(file), pty, poll).await
}

/// Stops `expected`, a service probed earlier, only while `file` still registers it. A service that replaced it
/// in the meantime may be newer and is left running.
pub async fn replace(
    transport: Arc<dyn Transport>,
    file: &Path,
    expected: &Registration,
    pty: Pty,
    poll: Poll,
) -> Result<(), Error> {
    match registration::read(file) {
        Some(current) if current.same(expected) => stop_info(transport, file, Some(current), pty, poll).await,
        _ => Ok(()),
    }
}

async fn stop_info(
    transport: Arc<dyn Transport>,
    file: &Path,
    info: Option<Registration>,
    pty: Pty,
    poll: Poll,
) -> Result<(), Error> {
    if let Some(info) = &info
        && running(info.pid)
        && !registered_process(transport.as_ref(), info, file).await
    {
        return Err(Error::NotTheServer { pid: info.pid, file: file.to_owned() });
    }
    match (&info, pty) {
        (Some(info), Pty::Handoff) => handoff::prepare(transport, file, info, REQUEST_TIMEOUT).await,
        _ => handoff::clear(file),
    }
    match info {
        Some(info) => terminate(&info, file, poll).await,
        None => Ok(()),
    }
}

/// Signals the process in `info` while `file` still registers it: SIGTERM, then SIGKILL when it
/// outlives the grace period. Removes the registration unless another service took it over.
pub async fn terminate(info: &Registration, file: &Path, poll: Poll) -> Result<(), Error> {
    if !registration::read(file).is_some_and(|current| current.same(info)) {
        return Ok(());
    }
    signal(info.pid, Signal::Term);
    // The registration can disappear or change hands before this process exits. Only the pid that
    // was signalled tells whether it has stopped, so escalate on that process.
    if !stopped(info.pid, poll).await {
        signal(info.pid, Signal::Kill);
        if !stopped(info.pid, poll).await {
            return Err(Error::StillRunning(info.pid));
        }
    }
    let (info, file) = (info.clone(), file.to_owned());
    // Cleanup is best-effort, as remove_file was. A lock error must leave the registration alone.
    // Keep blocking lock/filesystem work off the runtime, after all signalling and exit waits.
    let _ = tokio::task::spawn_blocking(move || unregister(&info, &file)).await;
    Ok(())
}

fn unregister(info: &Registration, file: &Path) -> Result<(), lock::Error> {
    let file = std::path::absolute(file)?;
    let name = file.file_name().ok_or_else(|| std::io::Error::other("registration has no filename"))?;
    let dir = file.parent().ok_or_else(|| std::io::Error::other("registration has no parent"))?.join("locks");
    // Same explicit dir/key as TS registration and client cleanup. Legacy writers do not participate.
    let key = format!("service-registration:{}", name.to_string_lossy());
    let options = lock::Options {
        timeout: Duration::from_secs(1),
        base_delay: Duration::from_millis(10),
        max_delay: Duration::from_millis(50),
        ..lock::Options::default()
    };
    lock::with_registration_lock(&dir, &key, &options, || {
        if registration::read(&file).is_some_and(|latest| latest.same(info)) {
            #[cfg(test)]
            registration_tests::before_remove();
            let _ = std::fs::remove_file(&file);
        }
    })
}

#[cfg(test)]
mod registration_tests {
    use super::*;
    use std::cell::RefCell;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpStream;
    use std::process::{Child, Command, Stdio};
    use std::rc::Rc;

    thread_local! {
        static BEFORE_REMOVE: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    }

    pub(super) fn before_remove() {
        let hook = BEFORE_REMOVE.with(|slot| slot.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }

    fn info(id: &str, pid: u32) -> Registration {
        Registration {
            id: Some(id.into()),
            version: Some("test".into()),
            url: "http://127.0.0.1:1".into(),
            pid,
            password: None,
        }
    }

    fn publish(file: &Path, info: &Registration) {
        let temporary = file.with_extension(format!("{}.tmp", info.id.as_deref().unwrap()));
        std::fs::write(&temporary, serde_json::to_vec(info).unwrap()).unwrap();
        std::fs::rename(temporary, file).unwrap();
    }

    #[test]
    fn removes_the_stopped_registration() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let stopped = info("stopped", 1);
        publish(&file, &stopped);
        unregister(&stopped, &file).unwrap();
        assert!(!file.exists());
    }

    #[test]
    fn preserves_a_successor_published_before_the_check() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let stopped = info("stopped", 1);
        let successor = info("successor", 2);
        publish(&file, &stopped);
        publish(&file, &successor);
        unregister(&stopped, &file).unwrap();
        assert_eq!(registration::read(&file), Some(successor));
    }

    #[test]
    fn preserves_a_typescript_successor_competing_between_check_and_remove() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let stopped = info("stopped", 1);
        let successor = info("successor", 2);
        publish(&file, &stopped);
        let destination = file.clone();
        let replacement = serde_json::to_string(&successor).unwrap();
        let pending = Rc::new(RefCell::new(None));
        let writer = pending.clone();
        BEFORE_REMOVE.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || {
                let mut child = fixture(&destination, "registration-publish", &[&replacement]);
                // The writer has actually contended for our lock, not just started a process.
                child.line("waiting");
                *writer.borrow_mut() = Some(child);
            }));
        });
        // Only temporary files are involved: no PID is probed or signalled.
        unregister(&stopped, &file).unwrap();
        let mut child = pending.borrow_mut().take().unwrap();
        child.line("published");
        let registered = registration::read(&file).unwrap();
        assert_eq!(registered.id, successor.id);
        assert_eq!(registered.pid, child.0.id());
        assert!(child.0.try_wait().unwrap().is_none());
        let url = opencode_api::js::parse_url(&registered.url).unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", url.port().unwrap())).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        stream.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.ends_with("successor alive"), "{response}");
        assert_eq!(registration::read(&file), Some(registered));
        drop(child.0.stdin.take());
        assert!(child.0.wait().unwrap().success());
    }

    struct Fixture(Child);

    impl Fixture {
        fn line(&mut self, expected: &str) {
            let mut line = String::new();
            BufReader::new(self.0.stdout.as_mut().unwrap()).read_line(&mut line).unwrap();
            assert_eq!(line.trim(), expected);
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            // Only the fixture child created here, never a registration's PID.
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn fixture(file: &Path, mode: &str, args: &[&str]) -> Fixture {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../client/test/fixture/service.ts");
        Fixture(
            Command::new("bun")
                .arg(script)
                .arg(file)
                .arg(mode)
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .expect("registration interop tests require Bun on PATH"),
        )
    }

    #[test]
    fn typescript_lock_bounds_cleanup_wait_and_preserves_registration() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let stopped = info("stopped", 1);
        publish(&file, &stopped);
        let mut child = fixture(&file, "registration-lock", &[]);
        child.line("locked");
        assert!(matches!(unregister(&stopped, &file), Err(lock::Error::Timeout(_))));
        assert_eq!(registration::read(&file), Some(stopped.clone()));
        drop(child.0.stdin.take());
        assert!(child.0.wait().unwrap().success());
        unregister(&stopped, &file).unwrap();
        assert!(!file.exists());
    }

    #[test]
    fn lock_io_error_leaves_registration_untouched() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let stopped = info("stopped", 1);
        publish(&file, &stopped);
        std::fs::write(dir.path().join("locks"), "not a directory").unwrap();
        assert!(matches!(unregister(&stopped, &file), Err(lock::Error::Io(_))));
        assert_eq!(registration::read(&file), Some(stopped));
    }

    #[test]
    fn recovers_a_killed_typescript_registration_owner_without_waiting_for_staleness() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let stopped = info("stopped", 1);
        publish(&file, &stopped);
        let mut child = fixture(&file, "registration-lock", &[]);
        child.line("locked");
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        let locks = dir.path().join("locks");
        let owner = std::fs::read_dir(&locks).unwrap().next().unwrap().unwrap().path();
        let before = std::fs::read(owner.join("meta.json")).unwrap();
        let breaker = owner.with_extension("lock.breaker");
        std::fs::create_dir(&breaker).unwrap();
        assert!(matches!(unregister(&stopped, &file), Err(lock::Error::Timeout(_))));
        assert_eq!(registration::read(&file), Some(stopped.clone()));
        assert_eq!(std::fs::read(owner.join("meta.json")).unwrap(), before);
        std::fs::remove_dir(&breaker).unwrap();
        unregister(&stopped, &file).unwrap();
        assert!(!file.exists());
        assert_eq!(std::fs::read_dir(locks).unwrap().count(), 0);
    }
}

/// Whether `info.pid` is the process that registered in `file`. On Linux, a process that started after
/// the file was last written cannot have written it. Elsewhere, the service must answer with its pid,
/// or accept the connection and not answer in time (a hung service).
async fn registered_process(transport: &dyn Transport, info: &Registration, file: &Path) -> bool {
    #[cfg(target_os = "linux")]
    if let (Some(started), Ok(written)) = (started(info.pid), std::fs::metadata(file).and_then(|meta| meta.modified()))
    {
        // `/proc` times are in clock ticks; allow for that and for coarse file times.
        return started <= written + Duration::from_secs(1);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = file;
    let probe = probe::probe(transport, info, REQUEST_TIMEOUT).await;
    probe.service.is_some() || probe.timed_out
}

/// When `pid` started: field 22 of `/proc/<pid>/stat`, in clock ticks since boot, against `/proc/uptime`.
#[cfg(target_os = "linux")]
fn started(pid: u32) -> Option<std::time::SystemTime> {
    // USER_HZ, the unit of `/proc` process times, is 100 on every architecture Rust targets but Alpha.
    const TICKS: f64 = 100.0;
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The command name (field 2) may hold spaces and parentheses; the fields after it do not.
    let ticks: f64 = stat.rsplit_once(')')?.1.split_whitespace().nth(19)?.parse().ok()?;
    let uptime: f64 = std::fs::read_to_string("/proc/uptime").ok()?.split_whitespace().next()?.parse().ok()?;
    std::time::SystemTime::now().checked_sub(Duration::try_from_secs_f64(uptime - ticks / TICKS).ok()?)
}

#[derive(Clone, Copy)]
pub(crate) enum Signal {
    Term,
    Kill,
}

/// Sends `signal`, ignoring failure (a process that is gone needs none).
pub(crate) fn signal(pid: u32, signal: Signal) {
    #[cfg(unix)]
    {
        use rustix::process::{Pid, Signal as Raw, kill_process};
        let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) else { return };
        let raw = match signal {
            Signal::Term => Raw::TERM,
            Signal::Kill => Raw::KILL,
        };
        let _ = kill_process(pid, raw);
    }
    // libuv's `uv_kill` terminates the process for either signal.
    #[cfg(windows)]
    {
        let _ = signal;
        let _ = opencode_util::win::terminate(pid);
    }
}

/// Whether `pid` exists (`process.kill(pid, 0)`; any error counts as gone, but on Windows a process this user may
/// not open counts as alive).
pub(crate) fn running(pid: u32) -> bool {
    #[cfg(unix)]
    return i32::try_from(pid)
        .ok()
        .and_then(rustix::process::Pid::from_raw)
        .is_some_and(|pid| rustix::process::test_kill_process(pid).is_ok());
    #[cfg(windows)]
    return opencode_util::win::process_alive(pid);
}

async fn stopped(pid: u32, poll: Poll) -> bool {
    for attempt in 0..=poll.attempts {
        if !running(pid) {
            return true;
        }
        if attempt < poll.attempts {
            tokio::time::sleep(poll.interval).await;
        }
    }
    false
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;

    #[tokio::test]
    async fn replace_leaves_a_service_that_took_over_the_registration() {
        let mut newer = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let file = std::env::temp_dir().join(format!("opencode-stop-replace-{}.json", std::process::id()));
        let registration = |pid, version: &str| Registration {
            id: None,
            version: Some(version.into()),
            url: "http://127.0.0.1:1".into(),
            pid,
            password: None,
        };
        std::fs::write(&file, serde_json::to_string(&registration(newer.id(), "2.0.0")).unwrap()).unwrap();
        let transport: Arc<dyn Transport> = Arc::new(opencode_api::transport::Reqwest::default());
        replace(transport, &file, &registration(1, "1.0.0"), Pty::Clear, Poll::default()).await.unwrap();
        assert!(newer.try_wait().unwrap().is_none() && file.exists());
        newer.kill().unwrap();
        std::fs::remove_file(file).unwrap();
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn kill_ends_a_running_process() {
        // `ping` waits a second between echoes; `timeout` needs a console on stdin.
        let mut child = std::process::Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        assert!(running(child.id()));
        signal(child.id(), Signal::Kill);
        child.wait().unwrap();
        assert!(!running(child.id()));
    }
}
