//! Root, ancestor and leaf links, and special files that must never block.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{WorkspaceEntryKind, WorkspaceReadError};
use std::os::unix::fs::symlink;
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn ancestor_and_leaf_links_are_reported_and_never_followed() {
    let fixture = Fixture::new();
    symlink(&fixture.outside, fixture.path("dir-link")).unwrap();
    symlink(
        fixture.outside.join("sentinel.txt"),
        fixture.path("leaf-link"),
    )
    .unwrap();
    symlink("../outside/sentinel.txt", fixture.path("src/relative-link")).unwrap();
    symlink(fixture.base.join("absent"), fixture.path("dangling")).unwrap();
    // A link to a directory inside the workspace is still a link.
    symlink(fixture.path("src"), fixture.path("inside-link")).unwrap();
    let before = fixture.state();
    let capability = fixture.open(&[]);
    for path in [
        "dir-link/sentinel.txt",
        "leaf-link",
        "src/relative-link",
        "dangling",
        "inside-link/lib.rs",
    ] {
        assert_eq!(
            read(&capability, path).unwrap_err(),
            WorkspaceReadError::Link,
            "{path}"
        );
    }
    assert_eq!(
        scan(&capability, "dir-link").unwrap_err(),
        WorkspaceReadError::Link
    );
    let listed = scan(&capability, "").unwrap();
    for name in [
        "dir-link",
        "leaf-link",
        "src/relative-link",
        "dangling",
        "inside-link",
    ] {
        let entry = listed
            .entries()
            .iter()
            .find(|entry| entry.path == rel(name))
            .unwrap();
        assert_eq!(entry.kind, WorkspaceEntryKind::Link, "{name}");
        assert_eq!(entry.len, None);
    }
    assert!(
        !names(&listed)
            .iter()
            .any(|name| name.contains("sentinel") || name.starts_with("inside-link/"))
    );
    assert_eq!(fixture.state(), before);
}

#[test]
fn fifos_and_sockets_are_classified_without_blocking() {
    let fixture = Fixture::new();
    nix::unistd::mkfifo(
        &fixture.path("fifo"),
        nix::sys::stat::Mode::from_bits_truncate(0o644),
    )
    .unwrap();
    let _listener = std::os::unix::net::UnixListener::bind(fixture.path("socket")).unwrap();
    let capability = fixture.open(&[]);
    let (sender, receiver) = mpsc::channel();
    let worker = capability.clone();
    std::thread::spawn(move || {
        let fifo = read(&worker, "fifo");
        let socket = read(&worker, "socket");
        let listed = scan(&worker, "").map(|scan| {
            ["fifo", "socket"].map(|name| {
                scan.entries()
                    .iter()
                    .find(|entry| entry.path == rel(name))
                    .map(|entry| entry.kind)
            })
        });
        sender
            .send((fifo.map(|_| ()), socket.map(|_| ()), listed))
            .unwrap();
    });
    let (fifo, socket, listed) = receiver
        .recv_timeout(Duration::from_secs(10))
        .expect("special-file reads must not block");
    assert_eq!(fifo.unwrap_err(), WorkspaceReadError::SpecialFile);
    assert_eq!(socket.unwrap_err(), WorkspaceReadError::SpecialFile);
    assert_eq!(listed.unwrap(), [Some(WorkspaceEntryKind::Special); 2]);
}
