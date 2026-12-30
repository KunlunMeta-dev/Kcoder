//! Literal inspections run without the interactive shell environment.

use super::invocation::ShellInvocation;
use crate::ToolError;

#[cfg(target_os = "linux")]
pub(super) use linux::InspectionPlan;

#[cfg(not(target_os = "linux"))]
pub(super) struct InspectionPlan;

#[cfg(not(target_os = "linux"))]
impl InspectionPlan {
    pub(super) fn into_invocation(self) -> Result<ShellInvocation, ToolError> {
        Err(ToolError::Execution(
            "System Bash inspection is unavailable".into(),
        ))
    }
}

pub(super) fn plan(command: &str, run_in_background: bool) -> Option<InspectionPlan> {
    #[cfg(target_os = "linux")]
    if !run_in_background {
        return linux::plan(command);
    }
    let _ = (command, run_in_background);
    None
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use crate::bash::invocation::bash_execution_options;
    use kcoder_tool_input::syntax::shell::parse_literal_inspection;
    use std::collections::HashMap;
    use std::fs;
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Component, Path};
    use std::sync::OnceLock;

    const SYSTEM_DIRECTORIES: &[&str] = &["/usr/bin", "/bin"];
    const SYSTEM_PROGRAM_ROOTS: &[&str] = &["/usr/bin", "/bin", "/usr/lib"];
    const SYSTEM_PROGRAMS: &[&str] = &[
        "arch",
        "b2sum",
        "base32",
        "base64",
        "basename",
        "cat",
        "cksum",
        "cmp",
        "comm",
        "cut",
        "date",
        "df",
        "diff",
        "dir",
        "dirname",
        "du",
        "expand",
        "file",
        "find",
        "fmt",
        "fold",
        "free",
        "git",
        "grep",
        "groups",
        "head",
        "hostid",
        "id",
        "logname",
        "ls",
        "md5sum",
        "nl",
        "nproc",
        "od",
        "paste",
        "ps",
        "readlink",
        "realpath",
        "rev",
        "rg",
        "sed",
        "sha1sum",
        "sha224sum",
        "sha256sum",
        "sha384sum",
        "sha512sum",
        "sort",
        "stat",
        "tail",
        "tr",
        "uname",
        "unexpand",
        "uniq",
        "uptime",
        "users",
        "vdir",
        "wc",
        "whereis",
        "who",
        "whoami",
    ];
    struct SystemPrograms {
        shell: Option<String>,
        programs: HashMap<&'static str, OnceLock<Option<String>>>,
    }

    fn system_programs() -> &'static SystemPrograms {
        static PROGRAMS: OnceLock<SystemPrograms> = OnceLock::new();
        PROGRAMS.get_or_init(|| SystemPrograms {
            shell: resolve_system_program("bash"),
            programs: SYSTEM_PROGRAMS
                .iter()
                .map(|&name| (name, OnceLock::new()))
                .collect(),
        })
    }

    fn resolve_system_program(name: &str) -> Option<String> {
        let system = SYSTEM_DIRECTORIES.iter().find_map(|directory| {
            let directory = fs::canonicalize(directory).ok()?;
            if !SYSTEM_DIRECTORIES
                .iter()
                .any(|root| directory == Path::new(root))
                || !trusted_system_directory(&directory)
            {
                return None;
            }
            let candidate = directory.join(name);
            let metadata = fs::symlink_metadata(&candidate).ok()?;
            if metadata.uid() != 0 {
                return None;
            }
            let candidate = if metadata.file_type().is_symlink() {
                directory.join(fs::read_link(&candidate).ok()?)
            } else {
                candidate
            };
            // Preserve the executable's program identity as seen in argv[0].
            // A symlink to a multi-call binary may select entirely different commands.
            if candidate.file_name().and_then(|leaf| leaf.to_str()) != Some(name)
                || !trusted_system_program(&candidate)
            {
                return None;
            }
            candidate.into_os_string().into_string().ok()
        });
        // The Linux installer ships rg here on systems without /usr/bin/rg.
        // Never search a workspace or the caller's PATH.
        system.or_else(|| {
            let bundled = "/usr/local/lib/kcoder/rg";
            (name == "rg" && trusted_system_program(Path::new(bundled))).then(|| bundled.to_owned())
        })
    }

    fn trusted_system_directory(path: &Path) -> bool {
        path.ancestors().all(|entry| {
            fs::symlink_metadata(entry).is_ok_and(|metadata| {
                metadata.is_dir() && metadata.uid() == 0 && metadata.mode() & 0o022 == 0
            })
        })
    }

    fn trusted_system_program(path: &Path) -> bool {
        (SYSTEM_PROGRAM_ROOTS
            .iter()
            .any(|root| path.starts_with(root))
            || path == Path::new("/usr/local/lib/kcoder/rg"))
            && !path
                .components()
                .any(|segment| segment == Component::ParentDir)
            && path.parent().is_some_and(trusted_system_directory)
            && fs::symlink_metadata(path).is_ok_and(|metadata| {
                metadata.uid() == 0
                    && metadata.is_file()
                    && metadata.mode() & 0o6022 == 0
                    && metadata.mode() & 0o111 != 0
            })
            && fs::File::open(path).is_ok_and(|mut file| {
                let mut format = [0; 4];
                file.read_exact(&mut format).is_ok() && format == *b"\x7fELF"
            })
    }

    pub(in crate::bash) struct InspectionPlan {
        invocation: ShellInvocation,
        programs: Vec<&'static str>,
    }

    impl InspectionPlan {
        pub(in crate::bash) fn into_invocation(self) -> Result<ShellInvocation, ToolError> {
            // Classifiers use a process-stable list so a filesystem change cannot
            // turn a positive classification into ordinary shell execution.
            if !self
                .programs
                .iter()
                .all(|path| trusted_system_program(Path::new(path)))
            {
                return Err(ToolError::Execution(
                    "A trusted system Bash inspection program is no longer available".into(),
                ));
            }
            Ok(self.invocation)
        }
    }

    pub(super) fn plan(command: &str) -> Option<InspectionPlan> {
        let segments = parse_literal_inspection(command)?;
        let system = system_programs();
        let shell = system.shell.as_deref()?;
        let mut programs = vec![shell];
        let mut script = String::new();
        for segment in segments {
            if segment.builtin {
                script.push_str("builtin ");
                push_quoted(&mut script, &segment.program);
            } else {
                // Resolve only programs used by this inspection. Execution still
                // revalidates every selected executable in into_invocation.
                let path = system
                    .programs
                    .get(segment.program.as_str())?
                    .get_or_init(|| resolve_system_program(&segment.program))
                    .as_deref()?;
                if !programs.contains(&path) {
                    programs.push(path);
                }
                // Git reads Trace2 targets before it dispatches even --version.
                if segment.program == "git" {
                    script.push_str("GIT_TRACE2=0 GIT_TRACE2_EVENT=0 GIT_TRACE2_PERF=0 ");
                }
                push_quoted(&mut script, path);
                if segment.program == "git" {
                    script.push_str(" --no-pager --no-optional-locks -c core.fsmonitor=false");
                }
            }
            for (index, argument) in segment.arguments.into_iter().enumerate() {
                script.push(' ');
                if segment.file_patterns.contains(&index) {
                    script.push_str(&argument);
                } else {
                    push_quoted(&mut script, &argument);
                }
            }
            script.push(' ');
            script.push_str(segment.operator);
            script.push(' ');
        }
        let invocation = ShellInvocation {
            program: shell.into(),
            args: ["--noprofile", "--norc"]
                .into_iter()
                .map(str::to_owned)
                .chain(bash_execution_options(command))
                .chain(["-c".into(), script])
                .collect(),
        };
        Some(InspectionPlan {
            invocation,
            programs,
        })
    }

    fn push_quoted(target: &mut String, word: &str) {
        target.push('\'');
        target.push_str(&word.replace('\'', "'\\''"));
        target.push('\'');
    }
}
