//! Keep enough descriptors for simultaneous resident sessions and their MCP
//! connections. macOS launch services can start the server with a soft limit
//! of 256, which four concurrent admissions can exhaust.

use std::mem::MaybeUninit;

pub(crate) fn prepare() {
    let mut limits = MaybeUninit::<libc::rlimit>::uninit();
    // SAFETY: getrlimit receives writable storage for exactly one rlimit.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limits.as_mut_ptr()) } != 0 {
        return;
    }
    // SAFETY: the successful call initialized both fields.
    let inherited = unsafe { limits.assume_init() };
    // Only this process's soft limit may increase. Some hosts impose a kernel
    // ceiling below the advertised hard limit. Try smaller budgets in that case.
    for desired in [4096, 2048, 1024, 512] {
        let target = inherited.rlim_max.min(desired);
        if target <= inherited.rlim_cur {
            return;
        }
        let limits = libc::rlimit {
            rlim_cur: target,
            rlim_max: inherited.rlim_max,
        };
        // SAFETY: both fields are initialized and the pointer is valid for the call.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limits) } == 0 {
            return;
        }
    }
}
