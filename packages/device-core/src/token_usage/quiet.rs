//! A reading goes through gigabytes of logs, and what the person does meanwhile comes first.

/// Lowers the priority of the calling thread for the rest of its life. A system that refuses leaves it as it is.
#[cfg(target_os = "macos")]
pub fn give_way() {
    // `setpriority` speaks for the whole process here. SAFETY: it takes no pointer and speaks for this thread alone.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
    }
}

/// Lowers the priority of the calling thread for the rest of its life. A system that refuses leaves it as it is.
#[cfg(target_os = "linux")]
pub fn give_way() {
    const NICE: libc::c_int = 10;

    // On Linux 0 is the calling thread, not the process. SAFETY: it takes no pointer.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, NICE);
    }
}

/// Lowers the priority of the calling thread for the rest of its life. A system that refuses leaves it as it is.
#[cfg(windows)]
pub fn give_way() {
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_LOWEST,
    };

    // SAFETY: the pseudo handle names this thread and is always valid.
    unsafe {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_LOWEST);
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub fn give_way() {}
