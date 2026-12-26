//! How many cores this process may count on, and what that fixes in the child.
//!
//! Every thread reserves address space: a stack (2 MiB for Rust, 8 MiB for a C thread), and under
//! glibc an allocator arena of 64 MiB for each thread that allocates. The child runs under
//! `RLIMIT_AS`, so a pool sized by the host's core count made the same document fit on a 2-core
//! machine and not on an 8-core one. Everything that sizes a pool in the child reads this number
//! instead, and it never exceeds `MAX_THREADS`.

use std::path::Path;

/// The most threads a pool in the child gets, however many cores the host reports.
const MAX_THREADS: usize = 4;

/// glibc keeps this many malloc arenas at most (it would allow 8 per core).
pub const MALLOC_ARENAS: &str = "2";

/// Cores for the pools of one child: the cgroup CPU quota if there is one, else
/// `available_parallelism()` (which already reads the affinity mask), clamped to `1..=MAX_THREADS`.
pub fn budget() -> usize {
    budget_from(
        Path::new("/sys/fs/cgroup"),
        std::thread::available_parallelism().map_or(1, usize::from),
    )
}

fn budget_from(cgroup: &Path, available: usize) -> usize {
    quota_cores(cgroup)
        .unwrap_or(available)
        .clamp(1, MAX_THREADS)
}

/// The CPU quota in whole cores, rounded up: cgroup v2 `cpu.max` (`max 100000` is no quota,
/// `50000 100000` is half a core), else cgroup v1 `cpu/cpu.cfs_quota_us` over `cpu.cfs_period_us`
/// (a quota of -1 is none).
fn quota_cores(cgroup: &Path) -> Option<usize> {
    let read = |path: &str| std::fs::read_to_string(cgroup.join(path)).ok();

    if let Some(max) = read("cpu.max") {
        let mut fields = max.split_whitespace();

        return cores(fields.next()?, fields.next()?);
    }

    cores(
        read("cpu/cpu.cfs_quota_us")?.trim(),
        read("cpu/cpu.cfs_period_us")?.trim(),
    )
}

fn cores(quota: &str, period: &str) -> Option<usize> {
    let quota: u64 = quota.parse().ok()?;
    let period: u64 = period.parse().ok().filter(|period| *period > 0)?;

    usize::try_from(quota.div_ceil(period)).ok()
}

/// Caps the glibc malloc arenas of this process. Call it before the threads that allocate exist.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn cap_malloc_arenas() {
    // SAFETY: `mallopt` only sets an allocator parameter.
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 2);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn cap_malloc_arenas() {}

#[cfg(test)]
mod tests {
    use super::*;

    fn cgroup(files: &[(&str, &str)]) -> tempdir::Dir {
        tempdir::Dir::new(files)
    }

    mod tempdir {
        use std::path::{Path, PathBuf};

        pub struct Dir(PathBuf);

        impl Dir {
            pub fn new(files: &[(&str, &str)]) -> Self {
                static NEXT: std::sync::atomic::AtomicUsize =
                    std::sync::atomic::AtomicUsize::new(0);

                let root = std::env::temp_dir().join(format!(
                    "cpus-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                ));

                for (name, text) in files {
                    let path = root.join(name);

                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(path, text).unwrap();
                }

                std::fs::create_dir_all(&root).unwrap();

                Self(root)
            }

            pub fn path(&self) -> &Path {
                &self.0
            }
        }

        impl Drop for Dir {
            fn drop(&mut self) {
                std::fs::remove_dir_all(&self.0).ok();
            }
        }
    }

    #[test]
    fn a_v2_quota_is_rounded_up_to_whole_cores() {
        let half = cgroup(&[("cpu.max", "50000 100000\n")]);
        let two_and_a_bit = cgroup(&[("cpu.max", "250000 100000\n")]);

        assert_eq!(budget_from(half.path(), 64), 1);
        assert_eq!(budget_from(two_and_a_bit.path(), 64), 3);
    }

    #[test]
    fn no_quota_means_the_cores_available_clamped_to_the_cap() {
        let none = cgroup(&[("cpu.max", "max 100000\n")]);

        assert_eq!(budget_from(none.path(), 12), MAX_THREADS);
        assert_eq!(budget_from(none.path(), 2), 2);
        assert_eq!(budget_from(none.path(), 0), 1);
    }

    #[test]
    fn a_missing_file_falls_back_to_the_cores_available() {
        let empty = cgroup(&[]);

        assert_eq!(budget_from(empty.path(), 3), 3);
        assert_eq!(
            budget_from(Path::new("/nonexistent/cgroup"), 8),
            MAX_THREADS
        );
    }

    #[test]
    fn a_v1_quota_is_read_and_minus_one_is_none() {
        let two = cgroup(&[
            ("cpu/cpu.cfs_quota_us", "200000\n"),
            ("cpu/cpu.cfs_period_us", "100000\n"),
        ]);
        let unlimited = cgroup(&[
            ("cpu/cpu.cfs_quota_us", "-1\n"),
            ("cpu/cpu.cfs_period_us", "100000\n"),
        ]);

        assert_eq!(budget_from(two.path(), 64), 2);
        assert_eq!(budget_from(unlimited.path(), 64), MAX_THREADS);
    }

    #[test]
    fn a_zero_period_is_ignored() {
        let bad = cgroup(&[("cpu.max", "50000 0\n")]);

        assert_eq!(budget_from(bad.path(), 2), 2);
    }
}
