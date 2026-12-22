//! Shared, fail-closed inspection policy for permissions and restricted shell tools.

use super::command_syntax::{delegated_shell_segments, split_shell_list};

/// A literal command with the following validated top-level shell operator.
pub struct LiteralInspection<'a> {
    pub program: String,
    pub arguments: Vec<String>,
    /// Arguments whose explicit path prefix makes their glob expansion non-options.
    pub file_patterns: Vec<usize>,
    pub operator: &'a str,
    pub builtin: bool,
}

/// Parse a literal inspection list. Before execution, the caller must bind all
/// named programs to trusted implementations that match their inspected behavior.
pub fn parse_literal_inspection(command: &str) -> Option<Vec<LiteralInspection<'_>>> {
    if command.len() > 16 * 1024 {
        return None;
    }
    let segments = split_shell_list(command.trim_matches([' ', '\t', '\n']))?;
    if segments.len() > 16 {
        return None;
    }
    segments
        .into_iter()
        .map(|(segment, operator)| {
            let (words, file_patterns) = inspection_words(segment)?;
            let mut words = words.into_iter();
            let program = words.next()?;
            let arguments: Vec<_> = words.collect();
            let builtin = builtin_is_read_only(&program, &arguments);
            (builtin || program_is_read_only(&program, &arguments)).then_some(LiteralInspection {
                program,
                arguments,
                file_patterns,
                operator,
                builtin,
            })
        })
        .collect()
}

fn inspection_words(segment: &str) -> Option<(Vec<String>, Vec<usize>)> {
    let mut file_patterns = Vec::new();
    let trimmed = segment.trim_matches([' ', '\t', '\n']);
    if let Some(body) = trimmed
        .strip_prefix("[ ")
        .and_then(|s| s.strip_suffix(" ]"))
    {
        let args = literal_words(body)?;
        if !test_arguments_are_read_only(&args) {
            return None;
        }
        let mut words = vec!["test".to_string()];
        words.extend(args);
        return Some((words, file_patterns));
    }
    let words = literal_word_list(segment, Some(&mut file_patterns))?;
    // Limit unquoted globs to ordinary file consumers whose extra operands
    // cannot become an output path or an expression.
    if !file_patterns.is_empty()
        && !matches!(
            words.first()?.as_str(),
            "ls" | "dir"
                | "vdir"
                | "cat"
                | "du"
                | "cut"
                | "paste"
                | "nl"
                | "fold"
                | "expand"
                | "unexpand"
                | "rg"
                | "rev"
                | "fmt"
                | "b2sum"
                | "grep"
                | "head"
                | "tail"
                | "wc"
                | "stat"
                | "md5sum"
                | "sha1sum"
                | "sha224sum"
                | "sha256sum"
                | "sha384sum"
                | "sha512sum"
        )
    {
        return None;
    }
    for index in &mut file_patterns {
        *index = index.checked_sub(1)?;
    }
    Some((words, file_patterns))
}

fn explicit_path_glob(token: &str) -> bool {
    token
        .split_once('/')
        .is_some_and(|(first, _)| !first.starts_with('-') && !first.contains(['*', '?']))
        && !token.contains("**")
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/._-*?".contains(&byte))
}

fn builtin_is_read_only(name: &str, args: &[String]) -> bool {
    match name {
        "pwd" => args
            .iter()
            .all(|arg| matches!(arg.as_str(), "-L" | "-P" | "--")),
        "echo" | "true" | "false" => true,
        "printf" => args.first().is_none_or(|arg| !arg.starts_with("-v")),
        "test" => test_arguments_are_read_only(args),
        _ => false,
    }
}

fn test_arguments_are_read_only(args: &[String]) -> bool {
    match args {
        [] | [_] => true,
        [operator, _] => matches!(
            operator.as_str(),
            "-e" | "-f"
                | "-d"
                | "-r"
                | "-w"
                | "-x"
                | "-L"
                | "-h"
                | "-s"
                | "-b"
                | "-c"
                | "-p"
                | "-S"
                | "-n"
                | "-z"
        ),
        [left, operator, right] => match operator.as_str() {
            "=" | "==" | "!=" | "-ef" | "-nt" | "-ot" => true,
            "-eq" | "-ne" | "-lt" | "-le" | "-gt" | "-ge" => {
                left.parse::<i64>().is_ok() && right.parse::<i64>().is_ok()
            }
            _ => false,
        },
        _ => false,
    }
}

fn program_is_read_only(name: &str, args: &[String]) -> bool {
    match name {
        "arch" | "hostid" | "logname" => args
            .iter()
            .all(|arg| matches!(arg.as_str(), "--help" | "--version")),
        "dir" | "vdir" => true,
        "groups" | "users" => known_options(args, "", "", HELP_OPTIONS),
        "who" => known_options(args, "abdHlmpqrstTu", "", HELP_OPTIONS),
        "nproc" => args.iter().all(|arg| {
            matches!(arg.as_str(), "--all" | "--help" | "--version")
                || arg
                    .strip_prefix("--ignore=")
                    .is_some_and(|v| v.parse::<u32>().is_ok())
        }),
        "uptime" => args.iter().all(|arg| {
            matches!(
                arg.as_str(),
                "-p" | "-s" | "-V" | "--pretty" | "--since" | "--version" | "--help"
            )
        }),
        "free" => args.iter().all(|arg| {
            matches!(
                arg.as_str(),
                "--bytes"
                    | "--kilo"
                    | "--mega"
                    | "--giga"
                    | "--tera"
                    | "--kibi"
                    | "--mebi"
                    | "--gibi"
                    | "--tebi"
                    | "--human"
                    | "--si"
                    | "--wide"
                    | "--total"
                    | "--version"
                    | "--help"
            ) || arg
                .strip_prefix('-')
                .is_some_and(|v| !v.is_empty() && v.chars().all(|c| "bkmgthwltV".contains(c)))
        }),
        "ps" => ps_inspection(args),
        "date" => date_inspection(args),
        "rev" => known_options(args, "hV", "", HELP_OPTIONS),
        "fmt" => known_options(
            args,
            "cstu",
            "gpw",
            &[
                ("width", true),
                ("goal", true),
                ("prefix", true),
                ("split-only", false),
                ("uniform-spacing", false),
            ],
        ),
        "sed" => sed_arguments_are_read_only(args),
        "tail" => {
            let rest = match args {
                [count, rest @ ..]
                    if count.strip_prefix('-').is_some_and(|n| {
                        !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())
                    }) =>
                {
                    rest
                }
                _ => args,
            };
            known_options(rest, "qvz", "cn", TAIL_OPTIONS)
        }
        "sort" => sort_only_checks_order(args),
        "uniq" => {
            option_operands(args, "cdiDuz", "fsw", UNIQ_OPTIONS).is_some_and(|count| count <= 1)
        }
        "tr" => known_options(args, "cCdst", "", TR_OPTIONS),
        "cmp" => known_options(args, "bls", "in", CMP_OPTIONS),
        "comm" => known_options(args, "123z", "", COMM_OPTIONS),
        "diff" => known_options(args, "abBcdEeinNpqrsTtuvwyZ", "CFIUSXxDW", DIFF_OPTIONS),
        "fold" => known_options(args, "bs", "w", FOLD_OPTIONS),
        "expand" => known_options(args, "i", "t", EXPAND_OPTIONS),
        "unexpand" => known_options(args, "af", "t", UNEXPAND_OPTIONS),
        "paste" => known_options(args, "sz", "d", PASTE_OPTIONS),
        "nl" => known_options(args, "p", "bdfhilnsvw", NL_OPTIONS),
        "od" => known_options(args, "abcdfhilovx", "AjNt", OD_OPTIONS),
        "base32" | "base64" => known_options(args, "di", "w", BASE64_OPTIONS),
        "b2sum" | "md5sum" | "sha1sum" | "sha224sum" | "sha256sum" | "sha384sum" | "sha512sum" => {
            known_options(args, "bctwz", "", CHECKSUM_OPTIONS)
        }
        "cksum" => known_options(args, "", "", HELP_OPTIONS),
        "git" => git_reads_repository_metadata(args),
        "find" => find_arguments_are_read_only(args, true),
        _ => inspection_arguments_are_read_only(name, args),
    }
}

// These forms are for the clean system invocation only. Do not extend
// permission rules for ordinary shell execution based on this classification.
fn date_inspection(args: &[String]) -> bool {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-u" | "--utc" | "--universal" | "-R" | "--rfc-email" | "-I" | "--iso-8601"
            | "--help" | "--version" => {}
            "-d" | "--date" | "-r" | "--reference" => {
                if iter.next().is_none() {
                    return false;
                }
            }
            value
                if value.starts_with('+')
                    || value.starts_with("--date=")
                    || value.starts_with("--reference=")
                    || value.starts_with("--iso-8601=")
                    || value.starts_with("--rfc-3339=") => {}
            // A bare numeric operand sets the clock.
            _ => return false,
        }
    }
    true
}

fn ps_inspection(args: &[String]) -> bool {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "aux" | "auxww" | "ax" | "axu" | "ef" | "--no-headers" | "--no-header" | "--forest"
            | "--version" => {}
            "-p" | "-o" | "-eo" | "-Ao" | "-axo" | "-eLo" | "-C" | "-u" | "-U" | "--pid"
            | "--ppid" | "--sort" | "--format" => {
                if iter.next().is_none_or(|v| v.starts_with('-')) {
                    return false;
                }
            }
            value if value.starts_with("--sort=") || value.starts_with("--format=") => {}
            value
                if value.strip_prefix('-').is_some_and(|flags| {
                    !flags.is_empty() && flags.chars().all(|c| "AeafFHLlTwWx".contains(c))
                }) => {}
            _ => return false,
        }
    }
    true
}

fn sort_only_checks_order(args: &[String]) -> bool {
    match args {
        [option] if matches!(option.as_str(), "--help" | "--version") => true,
        [check, rest @ ..]
            if matches!(
                check.as_str(),
                "-c" | "-C"
                    | "--check"
                    | "--check=quiet"
                    | "--check=silent"
                    | "--check=diagnose-first"
            ) =>
        {
            known_options(rest, "bdfgiMhnrVsuz", "kt", SORT_OPTIONS)
        }
        _ => false,
    }
}

fn git_reads_repository_metadata(args: &[String]) -> bool {
    match args {
        [version] => version == "--version",
        [command, option, _] if command == "rev-parse" && option == "--sq-quote" => true,
        [command, option, reference]
            if command == "check-ref-format" && option == "--normalize" =>
        {
            !reference.starts_with('-')
        }
        [command, options @ ..] if command == "rev-parse" => {
            !options.is_empty()
                && options.iter().all(|option| {
                    matches!(
                        option.as_str(),
                        "--show-toplevel"
                            | "--git-dir"
                            | "--show-prefix"
                            | "--is-inside-work-tree"
                            | "--absolute-git-dir"
                            | "--git-common-dir"
                            | "--is-bare-repository"
                            | "--is-inside-git-dir"
                            | "--is-shallow-repository"
                            | "--show-cdup"
                            | "--show-object-format"
                            | "--show-superproject-working-tree"
                    )
                })
        }
        [command, options @ .., reference] if command == "symbolic-ref" && reference == "HEAD" => {
            options
                .iter()
                .all(|option| matches!(option.as_str(), "--short" | "-q" | "--quiet"))
        }
        _ => false,
    }
}

fn sed_arguments_are_read_only(args: &[String]) -> bool {
    let mut has_script = false;
    let mut args = args.iter();
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--" => {
                return has_script
                    || args
                        .next()
                        .is_some_and(|script| sed_script_is_read_only(script));
            }
            "-n" | "--quiet" | "--silent" | "-E" | "-r" | "--regexp-extended" | "-s"
            | "--separate" | "-u" | "--unbuffered" | "-z" | "--null-data" => {}
            "-e" | "--expression" => {
                if !args
                    .next()
                    .is_some_and(|script| sed_script_is_read_only(script))
                {
                    return false;
                }
                has_script = true;
            }
            option if option.starts_with("--expression=") => {
                if !sed_script_is_read_only(&option["--expression=".len()..]) {
                    return false;
                }
                has_script = true;
            }
            option if option.starts_with('-') && option != "-" => return false,
            operand if !has_script => {
                if !sed_script_is_read_only(operand) {
                    return false;
                }
                has_script = true;
            }
            _ => {}
        }
    }
    has_script
}

fn sed_script_is_read_only(script: &str) -> bool {
    let script = script.trim();
    if let Some(expression) = script.strip_prefix('/') {
        return expression.split_once('/').is_some_and(|(pattern, action)| {
            !pattern.is_empty()
                && !pattern.contains(['\\', '[', ']', '\n', '\r'])
                && matches!(action, "p" | "d" | "q")
        });
    }
    if let Some(substitution) = script.strip_prefix("s/") {
        // A deliberately small substitution grammar. Escapes and bracket
        // expressions can change how sed recognizes its delimiters.
        if substitution.contains(['\\', '[', ']', '\n', '\r']) {
            return false;
        }
        let mut fields = substitution.split('/');
        return fields.next().is_some_and(|pattern| !pattern.is_empty())
            && fields.next().is_some()
            && fields.next().is_some_and(|flags| {
                flags.bytes().all(|flag| {
                    matches!(flag, b'g' | b'p' | b'i' | b'I' | b'm' | b'M' | b'0'..=b'9')
                })
            })
            && fields.next().is_none();
    }
    let Some(address) = script.strip_suffix(['p', 'd', 'q']) else {
        return false;
    };
    let valid_address = |part: &str| {
        !part.is_empty() && (part == "$" || part.bytes().all(|byte| byte.is_ascii_digit()))
    };
    address.is_empty()
        || address.split_once(',').map_or_else(
            || valid_address(address),
            |(first, last)| valid_address(first) && valid_address(last),
        )
}

const HELP_OPTIONS: &[(&str, bool)] = &[("help", false), ("version", false)];
const SORT_OPTIONS: &[(&str, bool)] = &[
    ("debug", false),
    ("dictionary-order", false),
    ("field-separator", true),
    ("general-numeric-sort", false),
    ("human-numeric-sort", false),
    ("ignore-case", false),
    ("ignore-leading-blanks", false),
    ("ignore-nonprinting", false),
    ("key", true),
    ("month-sort", false),
    ("numeric-sort", false),
    ("reverse", false),
    ("stable", false),
    ("unique", false),
    ("version-sort", false),
    ("zero-terminated", false),
];
const UNIQ_OPTIONS: &[(&str, bool)] = &[
    ("check-chars", true),
    ("count", false),
    ("help", false),
    ("ignore-case", false),
    ("repeated", false),
    ("skip-chars", true),
    ("skip-fields", true),
    ("unique", false),
    ("version", false),
    ("zero-terminated", false),
];
const TR_OPTIONS: &[(&str, bool)] = &[
    ("complement", false),
    ("delete", false),
    ("help", false),
    ("squeeze-repeats", false),
    ("truncate-set1", false),
    ("version", false),
];
const CMP_OPTIONS: &[(&str, bool)] = &[
    ("bytes", true),
    ("help", false),
    ("ignore-initial", true),
    ("print-bytes", false),
    ("quiet", false),
    ("silent", false),
    ("verbose", false),
    ("version", false),
];
const COMM_OPTIONS: &[(&str, bool)] = &[
    ("check-order", false),
    ("help", false),
    ("nocheck-order", false),
    ("output-delimiter", true),
    ("total", false),
    ("version", false),
    ("zero-terminated", false),
];
const DIFF_OPTIONS: &[(&str, bool)] = &[
    ("brief", false),
    ("context", false),
    ("exclude", true),
    ("exclude-from", true),
    ("expand-tabs", false),
    ("help", false),
    ("ignore-all-space", false),
    ("ignore-blank-lines", false),
    ("ignore-case", false),
    ("ignore-matching-lines", true),
    ("ignore-space-change", false),
    ("ignore-trailing-space", false),
    ("label", true),
    ("new-file", false),
    ("no-dereference", false),
    ("recursive", false),
    ("report-identical-files", false),
    ("side-by-side", false),
    ("strip-trailing-cr", false),
    ("text", false),
    ("unified", false),
    ("version", false),
    ("width", true),
];
const FOLD_OPTIONS: &[(&str, bool)] = &[
    ("bytes", false),
    ("help", false),
    ("spaces", false),
    ("version", false),
    ("width", true),
];
const EXPAND_OPTIONS: &[(&str, bool)] = &[
    ("help", false),
    ("initial", false),
    ("tabs", true),
    ("version", false),
];
const UNEXPAND_OPTIONS: &[(&str, bool)] = &[
    ("all", false),
    ("first-only", false),
    ("help", false),
    ("tabs", true),
    ("version", false),
];
const PASTE_OPTIONS: &[(&str, bool)] = &[
    ("delimiters", true),
    ("help", false),
    ("serial", false),
    ("version", false),
    ("zero-terminated", false),
];
const NL_OPTIONS: &[(&str, bool)] = &[
    ("body-numbering", true),
    ("footer-numbering", true),
    ("header-numbering", true),
    ("help", false),
    ("line-increment", true),
    ("no-renumber", false),
    ("number-format", true),
    ("number-separator", true),
    ("number-width", true),
    ("section-delimiter", true),
    ("starting-line-number", true),
    ("version", false),
    ("join-blank-lines", true),
];
const OD_OPTIONS: &[(&str, bool)] = &[
    ("address-radix", true),
    ("endian", true),
    ("format", true),
    ("help", false),
    ("output-duplicates", false),
    ("read-bytes", true),
    ("skip-bytes", true),
    ("version", false),
];
const BASE64_OPTIONS: &[(&str, bool)] = &[
    ("decode", false),
    ("help", false),
    ("ignore-garbage", false),
    ("version", false),
    ("wrap", true),
];
const CHECKSUM_OPTIONS: &[(&str, bool)] = &[
    ("binary", false),
    ("check", false),
    ("help", false),
    ("ignore-missing", false),
    ("quiet", false),
    ("status", false),
    ("strict", false),
    ("tag", false),
    ("text", false),
    ("version", false),
    ("warn", false),
    ("zero", false),
];

const TAIL_OPTIONS: &[(&str, bool)] = &[
    ("bytes", true),
    ("lines", true),
    ("quiet", false),
    ("silent", false),
    ("verbose", false),
    ("zero-terminated", false),
    ("help", false),
    ("version", false),
];

/// Classify complete commands using literal Bash arguments and known program behavior.
pub fn shell_command_is_read_only(command: &str) -> bool {
    delegated_shell_segments(command).is_some_and(|segments| {
        segments
            .iter()
            .all(|segment| shell_segment_is_read_only(segment))
    })
}

pub(super) fn shell_segment_is_read_only(segment: &str) -> bool {
    let Some(words) = literal_words(segment) else {
        return false;
    };
    let Some(program) = words.first() else {
        return true;
    };
    inspection_arguments_are_read_only(program, &words[1..])
}

fn inspection_arguments_are_read_only(program: &str, args: &[String]) -> bool {
    match program {
        "pwd" | "ls" | "cat" | "head" | "tail" | "wc" | "cut" | "stat" | "du" | "df" | "which"
        | "whereis" | "realpath" | "readlink" | "dirname" | "basename" | "echo" | "grep" | "ps"
        | "uname" | "id" | "whoami" | "printenv" => true,
        "rg" => known_options(
            args,
            "abchilnopqsuvwxFHILNPSUV0",
            "efgjmrtABCEMT",
            RG_OPTIONS,
        ),
        "file" => known_options(args, "bcdEhiklLnNrsSv0", "eFfmP", FILE_OPTIONS),
        "find" => find_arguments_are_read_only(args, false),
        // Interactive monitors can save configuration; batch output has no such input path.
        "top" => args.iter().any(|arg| arg == "-b" || arg == "--batch-mode"),
        _ => false,
    }
}

/// Decode only literal words. Expansions and shell syntax require explicit authorization.
/// In double quotes Bash preserves backslashes before ordinary characters; empty quoted words are arguments too.
fn literal_words(command: &str) -> Option<Vec<String>> {
    literal_word_list(command, None)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LiteralWordKind {
    Plain,
    Quoted,
    FilePattern,
}

fn literal_word_list(
    command: &str,
    mut file_patterns: Option<&mut Vec<usize>>,
) -> Option<Vec<String>> {
    use LiteralWordKind::{FilePattern, Plain, Quoted};

    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut started = false;
    let mut kind = Plain;
    let mut chars = command.chars();
    while let Some(ch) = chars.next() {
        if ch == '\0' {
            return None;
        }
        match (quote, ch) {
            (Some('\''), '\'') | (Some('"'), '"') => quote = None,
            (Some('\''), ch) => word.push(ch),
            (Some('"'), '\\') => {
                let next = chars.next()?;
                if !matches!(next, '$' | '`' | '"' | '\\' | '\n') {
                    word.push('\\');
                }
                if next != '\n' {
                    word.push(next);
                }
            }
            (_, '\\') => {
                if kind == FilePattern {
                    return None;
                }
                let next = chars.next()?;
                if next != '\n' {
                    word.push(next);
                    started = true;
                    kind = Quoted;
                }
            }
            (None, '\'' | '"') => {
                if kind == FilePattern {
                    return None;
                }
                quote = Some(ch);
                started = true;
                kind = Quoted;
            }
            (_, '$' | '`') => return None,
            (None, ' ' | '\t' | '\n') => {
                if started {
                    append_literal_word(
                        std::mem::take(&mut word),
                        kind,
                        &mut words,
                        file_patterns.as_deref_mut(),
                    )?;
                    started = false;
                    kind = Plain;
                }
            }
            (None, '*' | '?') if file_patterns.is_some() && kind != Quoted => {
                word.push(ch);
                started = true;
                kind = FilePattern;
            }
            (None, ';' | '|' | '&' | '<' | '>' | '(' | ')' | '{' | '}' | '[' | ']' | '*' | '?') => {
                return None;
            }
            (None, '#' | '~') if !started => return None,
            (_, ch) => {
                word.push(ch);
                started = true;
            }
        }
    }
    if quote.is_some() {
        return None;
    }
    if started {
        append_literal_word(word, kind, &mut words, file_patterns)?;
    }
    Some(words)
}

fn append_literal_word(
    word: String,
    kind: LiteralWordKind,
    words: &mut Vec<String>,
    file_patterns: Option<&mut Vec<usize>>,
) -> Option<()> {
    if kind == LiteralWordKind::FilePattern {
        if !explicit_path_glob(&word) {
            return None;
        }
        file_patterns?.push(words.len());
    }
    words.push(word);
    Some(())
}

fn known_options(args: &[String], switches: &str, values: &str, long: &[(&str, bool)]) -> bool {
    option_operands(args, switches, values, long).is_some()
}

fn option_operands(
    args: &[String],
    switches: &str,
    values: &str,
    long: &[(&str, bool)],
) -> Option<usize> {
    let mut index = 0;
    let mut operands = 0;
    while let Some(arg) = args.get(index) {
        index += 1;
        if arg == "--" {
            return Some(operands + args.len() - index);
        }
        if let Some(option) = arg.strip_prefix("--") {
            let (name, value) = option
                .split_once('=')
                .map_or((option, None), |(name, value)| (name, Some(value)));
            let (_, takes_value) = long.iter().find(|(allowed, _)| *allowed == name)?;
            if *takes_value && value.is_none() {
                args.get(index)?;
                index += 1;
            } else if !takes_value && value.is_some() {
                return None;
            }
        } else if let Some(options) = arg.strip_prefix('-').filter(|options| !options.is_empty()) {
            for (offset, flag) in options.char_indices() {
                if values.contains(flag) {
                    if offset + flag.len_utf8() == options.len() {
                        args.get(index)?;
                        index += 1;
                    }
                    break;
                }
                if !switches.contains(flag) {
                    return None;
                }
            }
        } else {
            operands += 1;
        }
    }
    Some(operands)
}

fn find_arguments_are_read_only(args: &[String], system_inspection: bool) -> bool {
    let mut index = 0;
    while let Some(arg) = args.get(index) {
        index += 1;
        match arg.as_str() {
            "-H"
            | "-L"
            | "-P"
            | "-depth"
            | "-mount"
            | "-xdev"
            | "-noleaf"
            | "-ignore_readdir_race"
            | "-noignore_readdir_race"
            | "-daystart"
            | "-follow"
            | "-print"
            | "-print0"
            | "-ls"
            | "-prune"
            | "-quit"
            | "-true"
            | "-false"
            | "-empty"
            | "-readable"
            | "-writable"
            | "-executable"
            | "-nouser"
            | "-nogroup"
            | "-a"
            | "-and"
            | "-o"
            | "-or"
            | "-not"
            | "!"
            | "("
            | ")" => {}
            "-printf" | "-fstype" | "-lname" | "-ilname" | "-newermt" | "-newerat" | "-newerct"
                if system_inspection =>
            {
                if args.get(index).is_none() {
                    return false;
                }
                index += 1;
            }
            "-name" | "-iname" | "-path" | "-ipath" | "-wholename" | "-iwholename" | "-regex"
            | "-iregex" | "-regextype" | "-type" | "-xtype" | "-maxdepth" | "-mindepth"
            | "-mtime" | "-mmin" | "-atime" | "-amin" | "-ctime" | "-cmin" | "-newer"
            | "-anewer" | "-cnewer" | "-size" | "-perm" | "-user" | "-group" | "-uid" | "-gid"
            | "-inum" | "-links" | "-samefile" => {
                if args.get(index).is_none() {
                    return false;
                }
                index += 1;
            }
            _ if arg.starts_with('-') => return false,
            _ => {}
        }
    }
    true
}

// Options are deliberately enumerated: new/unknown options cannot silently gain an inspection grant.
// Executing preprocessors/hostname helpers and compiling magic databases are excluded.
const FILE_OPTIONS: &[(&str, bool)] = &[
    ("brief", false),
    ("checking-printout", false),
    ("debug", false),
    ("exclude", true),
    ("exclude-quiet", true),
    ("separator", true),
    ("files-from", true),
    ("mime", false),
    ("mime-type", false),
    ("mime-encoding", false),
    ("keep-going", false),
    ("dereference", false),
    ("magic-file", true),
    ("no-buffer", false),
    ("no-pad", false),
    ("no-dereference", false),
    ("parameter", true),
    ("raw", false),
    ("special-files", false),
    ("version", false),
    ("print0", false),
    ("extension", false),
    ("apple", false),
    ("help", false),
];

const RG_OPTIONS: &[(&str, bool)] = &[
    ("regexp", true),
    ("file", true),
    ("glob", true),
    ("ignore-file", true),
    ("iglob", true),
    ("type", true),
    ("type-not", true),
    ("type-add", true),
    ("type-clear", true),
    ("type-list", false),
    ("after-context", true),
    ("before-context", true),
    ("context", true),
    ("context-separator", true),
    ("no-context-separator", false),
    ("max-count", true),
    ("max-columns", true),
    ("max-columns-preview", false),
    ("max-depth", true),
    ("max-filesize", true),
    ("threads", true),
    ("encoding", true),
    ("engine", true),
    ("regex-size-limit", true),
    ("dfa-size-limit", true),
    ("replace", true),
    ("color", true),
    ("colors", true),
    ("sort", true),
    ("sortr", true),
    ("path-separator", true),
    ("field-match-separator", true),
    ("field-context-separator", true),
    ("hyperlink-format", true),
    ("binary", false),
    ("text", false),
    ("byte-offset", false),
    ("column", false),
    ("count", false),
    ("count-matches", false),
    ("crlf", false),
    ("debug", false),
    ("trace", false),
    ("files", false),
    ("files-with-matches", false),
    ("files-without-match", false),
    ("fixed-strings", false),
    ("follow", false),
    ("heading", false),
    ("no-heading", false),
    ("hidden", false),
    ("ignore-case", false),
    ("case-sensitive", false),
    ("smart-case", false),
    ("invert-match", false),
    ("json", false),
    ("line-buffered", false),
    ("block-buffered", false),
    ("line-number", false),
    ("no-line-number", false),
    ("line-regexp", false),
    ("word-regexp", false),
    ("multiline", false),
    ("multiline-dotall", false),
    ("no-multiline", false),
    ("null", false),
    ("null-data", false),
    ("only-matching", false),
    ("pcre2", false),
    ("no-pcre2", false),
    ("pcre2-version", false),
    ("pretty", false),
    ("quiet", false),
    ("stats", false),
    ("no-stats", false),
    ("trim", false),
    ("no-trim", false),
    ("unrestricted", false),
    ("with-filename", false),
    ("no-filename", false),
    ("no-messages", false),
    ("no-config", false),
    ("no-ignore", false),
    ("no-ignore-vcs", false),
    ("no-ignore-dot", false),
    ("no-ignore-global", false),
    ("no-ignore-parent", false),
    ("no-ignore-exclude", false),
    ("no-require-git", false),
    ("one-file-system", false),
    ("help", false),
    ("version", false),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_inspections_accept_bounded_queries_and_reject_mutating_variants() {
        for command in [
            "date -u +%Y-%m-%d",
            "date --date=yesterday +%s",
            "date -r README.md",
            "nproc --all",
            "nproc --ignore=1",
            "arch",
            "hostid",
            "uptime -p",
            "free -h",
            "free -mt",
            "free --wide --bytes",
            "ps aux | head -n 10",
            "ps -ef",
            "ps -eo pid,comm",
            "ps -p 123 -o etime,comm",
            "ps aux --sort=-rss",
            "groups",
            "users",
            "who -b",
            "logname",
            "dir -la",
            "vdir ./logs/*.log",
            "rev ./logs/*.log",
            "fmt -w 80 README.md",
            "base32 -w0 file",
            "b2sum ./logs/*.log",
            "rg --files -g '*.rs'",
            "rg -n 'fn main' src/*.rs",
            "du -sh ./logs/*",
            "tail -50 logs/*.log",
            "find . -name '*.rs' -printf '%p'",
            "find . -newermt yesterday -type f",
            "git rev-parse --git-common-dir --is-shallow-repository",
            "[ -f README.md ] && cat README.md",
            "[ 3 -gt 2 ] && pwd",
        ] {
            assert!(parse_literal_inspection(command).is_some(), "{command}");
        }
        for command in [
            "date 121212122026",
            "date -u -s tomorrow",
            "date --set=now",
            "date --date=now 12121212",
            "date -u -- 12121212",
            "date -us tomorrow",
            "free -s 1",
            "ps -o",
            "ps --watch",
            "tail -20 -f file",
            "tail -20f file",
            "find . -printf '%p' -fprintf out '%p'",
            "find . -newermt yesterday -delete",
            "rg --pre helper src/*.rs",
            "fmt -w 80 file > out",
            "[ -v array ]",
            "[ -f file ] && rm file",
            "[ -f $(pwd) ]",
            "nproc --ignore=1; touch file",
        ] {
            assert!(parse_literal_inspection(command).is_none(), "{command}");
        }
        // Parallel dispatch must not silently broaden the permission policy.
        for command in [
            "date -u",
            "find . -printf '%p'",
            "nproc --all",
            "[ -f README.md ]",
        ] {
            assert!(!shell_command_is_read_only(command), "{command}");
        }
    }

    #[test]
    fn unicode_and_carriage_return_are_literal_bash_characters() {
        for command in ["cat\u{a0}other", "\u{a0}", "cat\rother"] {
            assert!(!shell_command_is_read_only(command), "{command:?}");
        }
        assert_eq!(literal_words("cat a\u{a0}b").unwrap(), ["cat", "a\u{a0}b"]);
        assert!(
            !super::super::command_syntax::scoped_shell_command_matches_allowed_prefixes(
                "docker exec exact\u{a0}other",
                &["docker exec exact".into()]
            )
        );
    }

    #[test]
    fn literal_words_follow_bash_quote_and_escape_semantics() {
        assert_eq!(
            literal_words(r#"rg '' a\ b '--pre' --p\re "--p\re""#).unwrap(),
            ["rg", "", "a b", "--pre", "--pre", r"--p\re"]
        );
        assert_eq!(literal_words("r\\\ng --p\\\nre").unwrap(), ["rg", "--pre"]);
        assert_eq!(
            literal_words("cat '$HOME' \"\\$HOME\"").unwrap(),
            ["cat", "$HOME", "$HOME"]
        );
        for command in [
            "cat $HOME",
            "cat \"$HOME\"",
            "cat *.txt",
            "rg $'--pre' helper",
            "cat 'unclosed",
        ] {
            assert!(literal_words(command).is_none(), "{command}");
        }
    }
}
