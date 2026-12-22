pub(in crate::app_server) fn admission_code(error: &anyhow::Error) -> String {
    error
        .chain()
        .find_map(|cause| {
            let text = cause.to_string();
            (text.len() <= 120
                && (text.starts_with("REMOTE_")
                    || text.starts_with("BUDGET_")
                    || text.starts_with("OFFICE_"))
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'))
            .then_some(text)
        })
        .unwrap_or_else(|| "REMOTE_RECEIVER_EXECUTION_UNAVAILABLE".into())
}
