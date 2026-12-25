//! Every thread the first-party agent starts calls [`this_thread`] first. On Windows a thread has a security descriptor of
//! its own, and the default one (the token's) lets a same-user process open it and set its context or suspend it, which is
//! code running inside the agent and its key in memory, whatever the process's own descriptor says. With hardening on (only
//! `neore-host agent`'s `main` turns it on, never a test process) the thread gets the one of `winsys::thread_descriptor_text`.
//! Elsewhere there is nothing to do.

/// Hardens the calling thread, if the process asked for it.
#[inline]
pub(crate) fn this_thread() {
    #[cfg(windows)]
    crate::winsys::harden_this_thread();
}

/// Hardens every thread of the process, for the ones the system made after start (pool workers, the console-control
/// thread), which cannot call [`this_thread`]. Called at the start of each prompt.
#[inline]
pub(crate) fn all_threads() {
    #[cfg(windows)]
    crate::winsys::harden_all_threads();
}
