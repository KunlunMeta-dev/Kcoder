use super::*;

#[test]
fn session_overlay_is_pinned_while_user_settings_reload() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("config");
    std::fs::create_dir(&home).unwrap();
    let user = home.join("settings.json");
    let overlay = temp.path().join("template.json");
    std::fs::write(&user, r#"{"max_retries":1}"#).unwrap();
    std::fs::write(
        &overlay,
        r#"{"max_tokens":128,"tools":{"disabled":["PRIVATE_OVERLAY_SENTINEL"]}}"#,
    )
    .unwrap();
    let live = SettingsLoader::new(temp.path())
        .with_config_dir(&home)
        .with_executable_dir(temp.path())
        .with_overlay_files([overlay.clone()]);
    let frozen = live.clone().freeze_overlays().unwrap();
    assert!(!format!("{frozen:?}").contains("PRIVATE_OVERLAY_SENTINEL"));
    std::fs::write(&user, r#"{"max_retries":2}"#).unwrap();
    std::fs::write(&overlay, r#"{"max_tokens":256}"#).unwrap();
    let loaded = frozen.load().unwrap().settings;
    assert_eq!(loaded.max_tokens, Some(128));
    assert_eq!(loaded.max_retries, 2);
    assert_eq!(live.load().unwrap().settings.max_tokens, Some(256));
    std::fs::remove_file(&overlay).unwrap();
    assert_eq!(frozen.load().unwrap().settings.max_tokens, Some(128));
    assert!(live.load().is_err());
}

#[test]
fn overlay_diagnostics_are_indexed_and_omit_private_values() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("config");
    std::fs::create_dir(&home).unwrap();
    let first = temp.path().join("first.json");
    let second = temp.path().join("PRIVATE_PATH.json");
    std::fs::write(&first, "{}").unwrap();
    let loader = SettingsLoader::new(temp.path())
        .with_config_dir(&home)
        .with_executable_dir(temp.path())
        .with_overlay_files([first, second.clone()]);
    let check = |kind, hint: &str| {
        for error in [
            loader.clone().freeze_overlays().unwrap_err(),
            loader.load().unwrap_err(),
            loader.load_for_management().unwrap_err(),
        ] {
            assert_eq!(
                error.downcast_ref::<SettingsLoadFailure>().unwrap().kind,
                kind
            );
            let text = format!("{error:?}");
            assert!(text.contains("--settings-file #2"), "{text}");
            assert!(text.contains(hint), "{text}");
            assert!(text.contains("config validate"), "{text}");
            assert!(!text.contains("PRIVATE"), "{text}");
        }
    };
    check(
        SettingsLoadFailureKind::OverlayUnavailable,
        "does not exist",
    );
    std::fs::create_dir(&second).unwrap();
    check(SettingsLoadFailureKind::OverlayUnavailable, "directory");
    std::fs::remove_dir(&second).unwrap();
    std::fs::write(&second, r#"{"max_retries":"PRIVATE_VALUE"}"#).unwrap();
    check(
        SettingsLoadFailureKind::Schema,
        "/max_retries expected integer",
    );
    std::fs::write(
        &second,
        r#"{"providers":{"PRIVATE_NAME":{"api_format":false}}}"#,
    )
    .unwrap();
    check(SettingsLoadFailureKind::Schema, "/providers/*");
    std::fs::write(&second, "{ PRIVATE_VALUE").unwrap();
    check(SettingsLoadFailureKind::Parse, "line 1");
}

#[test]
fn denied_overlay_is_not_misreported_as_missing() {
    let error = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        .context(SettingsLoadFailure::new(
            SettingsLoadFailureKind::PrivateAccess,
        ));
    let failure = SettingsLoadFailure::overlay_error(
        0,
        std::path::Path::new("inaccessible.json"),
        Some(&error),
    );
    assert_eq!(
        failure.downcast_ref::<SettingsLoadFailure>().unwrap().kind,
        SettingsLoadFailureKind::PrivateAccess
    );
    assert!(failure.to_string().contains("permission denied"));
}
