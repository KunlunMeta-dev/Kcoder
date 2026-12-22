//! Kernel confinement for the group gate command, independent of ordinary Bash.
use std::{io, path::Path, process::Command};

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub fn configure_group_hook(command: &mut Command, shell: &Path) -> io::Result<()> {
    configure_group_helper(command, shell, &[], false)
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub fn configure_group_pdf(command: &mut Command, executable: &Path) -> io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let trusted = Path::new("/usr/bin/pdftotext").canonicalize()?;
    let metadata = std::fs::metadata(&trusted)?;
    if executable != trusted
        || !metadata.is_file()
        || metadata.uid() != 0
        || metadata.permissions().mode() & 0o022 != 0
        || !trusted.parent().is_some_and(|directory| {
            directory.ancestors().all(|ancestor| {
                std::fs::metadata(ancestor).is_ok_and(|metadata| {
                    metadata.is_dir()
                        && metadata.uid() == 0
                        && metadata.permissions().mode() & 0o022 == 0
                })
            })
        })
    {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    configure_group_helper(
        command,
        &trusted,
        &[
            "/etc/fonts",
            "/usr/share/fonts",
            "/usr/share/fontconfig",
            "/usr/share/poppler",
            "/var/cache/fontconfig",
        ],
        false,
    )
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub fn configure_group_lsp(command: &mut Command, node: &Path, entry: &Path) -> io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let trusted_node = Path::new("/usr/bin/node").canonicalize()?;
    let trusted_entry = Path::new("/usr/lib/node_modules/pyright/langserver.index.js");
    let trusted = |path: &Path| {
        path.ancestors().all(|path| {
            std::fs::metadata(path).is_ok_and(|metadata| {
                metadata.uid() == 0 && metadata.permissions().mode() & 0o022 == 0
            })
        })
    };
    if node != trusted_node
        || entry != trusted_entry
        || entry.canonicalize()? != trusted_entry
        || !trusted(node)
        || !trusted(entry)
        || !node.is_file()
        || !entry.is_file()
    {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    let runtime = [
        "/etc/ssl/openssl.cnf",
        "/lib64/ld-linux-x86-64.so.2",
        "/lib/x86_64-linux-gnu/libdl.so.2",
        "/lib/x86_64-linux-gnu/libstdc++.so.6",
        "/lib/x86_64-linux-gnu/libm.so.6",
        "/lib/x86_64-linux-gnu/libgcc_s.so.1",
        "/lib/x86_64-linux-gnu/libpthread.so.0",
        "/lib/x86_64-linux-gnu/libc.so.6",
        "/usr/lib/node_modules/pyright/langserver.index.js",
        "/usr/lib/node_modules/pyright/package.json",
        "/usr/lib/node_modules/pyright/dist/pyright-langserver.js",
        "/usr/lib/node_modules/pyright/dist/pyright-internal.js",
        "/usr/lib/node_modules/pyright/dist/vendor.js",
        "/usr/lib/node_modules/pyright/dist/typeshed-fallback",
    ];
    for path in runtime {
        if !trusted(&Path::new(path).canonicalize()?) {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
    }
    configure_group_helper(command, node, &runtime, true)
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn configure_group_helper(
    command: &mut Command,
    executable: &Path,
    additional_reads: &[&str],
    threaded_lsp: bool,
) -> io::Result<()> {
    use landlock::{
        ABI, Access, AccessFs, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset, RulesetAttr,
        RulesetCreatedAttr, RulesetStatus,
    };
    use std::os::unix::process::CommandExt;

    let unsupported = |_| io::Error::from(io::ErrorKind::PermissionDenied);
    let mut rules = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(AccessFs::from_all(ABI::V3))
        .map_err(unsupported)?
        .create()
        .map_err(|_| io::Error::from(io::ErrorKind::PermissionDenied))?;
    rules = rules
        .add_rule(PathBeneath::new(
            PathFd::new(executable)
                .map_err(|_| io::Error::from(io::ErrorKind::PermissionDenied))?,
            AccessFs::ReadFile | AccessFs::Execute,
        ))
        .map_err(|_| io::Error::from(io::ErrorKind::PermissionDenied))?;
    let loader_directories = [
        "/usr/lib",
        "/usr/lib64",
        "/lib",
        "/lib64",
        "/etc/ld.so.cache",
    ];
    let loader = if threaded_lsp {
        &[][..]
    } else {
        &loader_directories[..]
    };
    for path in loader.iter().chain(additional_reads).copied() {
        let metadata = match std::fs::metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let access = if metadata.is_dir() {
            if threaded_lsp {
                AccessFs::ReadFile | AccessFs::ReadDir
            } else {
                AccessFs::from_read(ABI::V3)
            }
        } else if metadata.is_file() {
            if threaded_lsp && path == "/lib64/ld-linux-x86-64.so.2" {
                AccessFs::ReadFile | AccessFs::Execute
            } else {
                AccessFs::ReadFile.into()
            }
        } else {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        };
        rules = rules
            .add_rule(PathBeneath::new(
                PathFd::new(path).map_err(|_| io::Error::from(io::ErrorKind::PermissionDenied))?,
                access,
            ))
            .map_err(|_| io::Error::from(io::ErrorKind::PermissionDenied))?;
    }
    let filter = syscall_filter(threaded_lsp);
    let mut rules = Some(rules);
    let parent = unsafe { libc::getpid() };
    // The ruleset and filter are constructed before fork. The child only
    // installs these owned kernel policies; failure prevents exec.
    unsafe {
        command.pre_exec(move || {
            // Even a killed host cannot leave a gate process running.
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0
                || libc::getppid() != parent
            {
                return Err(io::Error::from_raw_os_error(libc::ECHILD));
            }
            let core = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            if libc::setrlimit(libc::RLIMIT_CORE, &core) != 0 {
                return Err(io::Error::last_os_error());
            }
            if threaded_lsp {
                let cpu = libc::rlimit {
                    rlim_cur: 6,
                    rlim_max: 6,
                };
                if libc::setrlimit(libc::RLIMIT_CPU, &cpu) != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            // Mark inherited descriptors close-on-exec, including unrelated
            // descriptors that another host subsystem forgot to mark.
            if libc::syscall(libc::SYS_close_range, 3_u32, u32::MAX, 4_u32) != 0 {
                return Err(io::Error::last_os_error());
            }
            let status = rules
                .take()
                .ok_or_else(|| io::Error::from_raw_os_error(libc::EACCES))?
                .restrict_self()
                .map_err(|_| io::Error::from_raw_os_error(libc::EACCES))?;
            if status.ruleset != RulesetStatus::FullyEnforced || !status.no_new_privs {
                return Err(io::Error::from_raw_os_error(libc::EACCES));
            }
            let program = libc::sock_fprog {
                len: filter.len() as u16,
                filter: filter.as_ptr().cast_mut(),
            };
            let result = libc::syscall(libc::SYS_seccomp, 1_u32, 0_u32, &program);
            if result != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn syscall_filter(threaded_lsp: bool) -> Vec<libc::sock_filter> {
    fn instruction(code: u16, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }
    const LOAD_WORD: u16 = 0x20;
    const JUMP_EQUAL: u16 = 0x15;
    const JUMP_GREATER: u16 = 0x25;
    const RETURN: u16 = 0x06;
    const ALLOW: u32 = 0x7fff_0000;
    const KILL: u32 = 0x8000_0000;
    const DENY: u32 = 0x0005_0000 | libc::EPERM as u32;
    const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
    let mut filter = vec![
        instruction(LOAD_WORD, 0, 0, 4),
        instruction(JUMP_EQUAL, 1, 0, AUDIT_ARCH_X86_64),
        instruction(RETURN, 0, 0, KILL),
        instruction(LOAD_WORD, 0, 0, 0),
    ];
    // Bash needs descriptor duplication and flag inspection. In particular,
    // it may not use F_SETOWN/F_SETSIG to signal a process through a pipe.
    let mut fcntl_commands = vec![
        libc::F_DUPFD,
        libc::F_DUPFD_CLOEXEC,
        libc::F_GETFD,
        libc::F_SETFD,
        libc::F_GETFL,
    ];
    if threaded_lsp {
        fcntl_commands.push(libc::F_SETFL);
    }
    filter.push(instruction(
        JUMP_EQUAL,
        0,
        (2 * fcntl_commands.len() + 2) as u8,
        libc::SYS_fcntl as u32,
    ));
    filter.push(instruction(LOAD_WORD, 0, 0, 24));
    for operation in fcntl_commands {
        filter.push(instruction(JUMP_EQUAL, 0, 1, operation as u32));
        filter.push(instruction(RETURN, 0, 0, ALLOW));
    }
    filter.push(instruction(RETURN, 0, 0, DENY));
    if threaded_lsp {
        let mut allow_args = |syscall: libc::c_long, args: &[(u32, u32)]| {
            filter.push(instruction(
                JUMP_EQUAL,
                0,
                (args.len() * 4 + 2) as u8,
                syscall as u32,
            ));
            for (index, (arg, value)) in args.iter().enumerate() {
                let remaining = ((args.len() - index - 1) * 4) as u8;
                let offset = 16 + 8 * arg;
                filter.push(instruction(LOAD_WORD, 0, 0, offset + 4));
                filter.push(instruction(JUMP_EQUAL, 0, remaining + 3, 0));
                filter.push(instruction(LOAD_WORD, 0, 0, offset));
                filter.push(instruction(JUMP_EQUAL, 0, remaining + 1, *value));
            }
            filter.push(instruction(RETURN, 0, 0, ALLOW));
            filter.push(instruction(RETURN, 0, 0, DENY));
        };
        // GLIBC falls back to clone on ENOSYS. Only its same-process thread flags
        // are accepted, including a zero exit signal. Fork and network remain denied.
        let thread_flags = libc::CLONE_VM
            | libc::CLONE_FS
            | libc::CLONE_FILES
            | libc::CLONE_SIGHAND
            | libc::CLONE_THREAD
            | libc::CLONE_SYSVSEM
            | libc::CLONE_SETTLS
            | libc::CLONE_PARENT_SETTID
            | libc::CLONE_CHILD_CLEARTID;
        allow_args(libc::SYS_clone, &[(0, thread_flags as u32)]);
        allow_args(libc::SYS_prlimit64, &[(0, 0), (2, 0)]);
        allow_args(libc::SYS_sched_getaffinity, &[(0, 0)]);
        allow_args(libc::SYS_prctl, &[(0, libc::PR_SET_NAME as u32)]);
        // Only the three already-open standard I/O pipes may be inspected or
        // put into nonblocking mode by Node. No file/device ioctl is admitted.
        filter.extend([
            instruction(JUMP_EQUAL, 0, 11, libc::SYS_ioctl as u32),
            instruction(LOAD_WORD, 0, 0, 20),
            instruction(JUMP_EQUAL, 0, 8, 0),
            instruction(LOAD_WORD, 0, 0, 16),
            instruction(JUMP_GREATER, 6, 0, 2),
            instruction(LOAD_WORD, 0, 0, 28),
            instruction(JUMP_EQUAL, 0, 4, 0),
            instruction(LOAD_WORD, 0, 0, 24),
            instruction(JUMP_EQUAL, 1, 0, libc::TCGETS as u32),
            instruction(JUMP_EQUAL, 0, 1, libc::FIONBIO as u32),
            instruction(RETURN, 0, 0, ALLOW),
            instruction(RETURN, 0, 0, DENY),
        ]);
        filter.push(instruction(JUMP_EQUAL, 0, 1, libc::SYS_clone3 as u32));
        filter.push(instruction(RETURN, 0, 0, 0x0005_0000 | libc::ENOSYS as u32));
        for syscall in [
            libc::SYS_gettid,
            libc::SYS_chdir,
            libc::SYS_epoll_create1,
            libc::SYS_epoll_ctl,
            libc::SYS_epoll_pwait,
            libc::SYS_eventfd2,
            libc::SYS_pipe2,
            libc::SYS_readv,
            libc::SYS_writev,
        ] {
            filter.push(instruction(JUMP_EQUAL, 0, 1, syscall as u32));
            filter.push(instruction(RETURN, 0, 0, ALLOW));
        }
    }
    // The shell and loader need these operations. New processes, networking,
    // host signalling, namespace changes and alternative ABI
    // syscall numbers fall through to denial. Landlock restricts open/exec.
    for syscall in [
        libc::SYS_read,
        libc::SYS_write,
        libc::SYS_close,
        libc::SYS_fstat,
        libc::SYS_newfstatat,
        libc::SYS_statx,
        libc::SYS_lseek,
        libc::SYS_pread64,
        libc::SYS_mmap,
        libc::SYS_mprotect,
        libc::SYS_munmap,
        libc::SYS_brk,
        libc::SYS_madvise,
        libc::SYS_rt_sigaction,
        libc::SYS_rt_sigprocmask,
        libc::SYS_rt_sigreturn,
        libc::SYS_access,
        libc::SYS_faccessat,
        libc::SYS_faccessat2,
        libc::SYS_openat,
        libc::SYS_getpid,
        libc::SYS_getppid,
        libc::SYS_getpgrp,
        libc::SYS_getuid,
        libc::SYS_getgid,
        libc::SYS_geteuid,
        libc::SYS_getegid,
        libc::SYS_uname,
        libc::SYS_arch_prctl,
        libc::SYS_futex,
        libc::SYS_set_tid_address,
        libc::SYS_set_robust_list,
        libc::SYS_getrandom,
        libc::SYS_rseq,
        libc::SYS_getcwd,
        libc::SYS_getdents64,
        libc::SYS_readlink,
        libc::SYS_readlinkat,
        libc::SYS_dup,
        libc::SYS_dup2,
        libc::SYS_dup3,
        libc::SYS_clock_gettime,
        libc::SYS_clock_nanosleep,
        libc::SYS_execve,
        libc::SYS_exit,
        libc::SYS_exit_group,
    ] {
        filter.push(instruction(JUMP_EQUAL, 0, 1, syscall as u32));
        filter.push(instruction(RETURN, 0, 0, ALLOW));
    }
    filter.push(instruction(RETURN, 0, 0, DENY));
    filter
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
pub fn configure_group_hook(_: &mut Command, _: &Path) -> io::Result<()> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
pub fn configure_group_pdf(_: &mut Command, _: &Path) -> io::Result<()> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}
