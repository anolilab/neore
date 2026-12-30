//! Two clocks beside each other. The one on the wall can be set, by a person or a time server, and be wrong for a while; the other runs from the start of the
//! computer, sleep included, and nobody can set it, but it says nothing across a restart.

use crate::engine::now_ms;

#[derive(Clone, Copy, Debug)]
pub struct Clock {
    /// Milliseconds since the start of the computer.
    pub up: u64,
    /// Milliseconds since 1970.
    pub wall: u64,
}

impl Clock {
    pub fn read() -> Self {
        Clock {
            up: up_ms(),
            wall: now_ms(),
        }
    }
}

/// 0 where the system does not say, which leaves the clock on the wall alone.
#[cfg(unix)]
fn up_ms() -> u64 {
    // macOS counts sleep in this one, and its plain monotonic clock follows a set time.
    #[cfg(target_vendor = "apple")]
    const CLOCK: libc::clockid_t = libc::CLOCK_MONOTONIC_RAW;
    // Linux counts sleep in this one alone.
    #[cfg(target_os = "linux")]
    const CLOCK: libc::clockid_t = libc::CLOCK_BOOTTIME;
    #[cfg(not(any(target_vendor = "apple", target_os = "linux")))]
    const CLOCK: libc::clockid_t = libc::CLOCK_MONOTONIC;

    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };

    // SAFETY: `time` is a valid place for the answer.
    if unsafe { libc::clock_gettime(CLOCK, &mut time) } != 0 {
        return 0;
    }

    u64::try_from(time.tv_sec).unwrap_or(0) * 1000
        + u64::try_from(time.tv_nsec).unwrap_or(0) / 1_000_000
}

#[cfg(windows)]
fn up_ms() -> u64 {
    // SAFETY: it takes nothing and always answers. Sleep is counted.
    unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_clock_from_the_start_of_the_computer_goes_on() {
        let first = Clock::read();

        std::thread::sleep(std::time::Duration::from_millis(20));

        assert!(first.up > 0);
        assert!(Clock::read().up >= first.up + 15);
    }
}
