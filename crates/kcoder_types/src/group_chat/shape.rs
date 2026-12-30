//! Pure structural checks shared by the group-chat contracts.
use std::collections::BTreeSet;

const MAX_ATOM_BYTES: usize = 256;

pub(super) type Shape = Result<(), &'static str>;

/// A bounded single-line identifier or label, preserved exactly as supplied.
pub(super) fn atom(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ATOM_BYTES
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

pub(super) fn filled(value: &str) -> bool {
    !value.trim().is_empty()
}

pub(super) fn sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn all_unique<T: Ord>(items: impl IntoIterator<Item = T>) -> bool {
    let mut seen = BTreeSet::new();
    items.into_iter().all(|item| seen.insert(item))
}

pub(super) fn require(condition: bool, problem: &'static str) -> Shape {
    if condition { Ok(()) } else { Err(problem) }
}

/// Debug output names the type only, so diagnostics cannot dump user or model text.
macro_rules! redacted_debug {
    ($($name:ident),+ $(,)?) => {
        $(impl std::fmt::Debug for $name {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.debug_struct(stringify!($name)).finish_non_exhaustive()
            }
        })+
    };
}
pub(super) use redacted_debug;
