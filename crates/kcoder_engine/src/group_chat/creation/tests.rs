use super::*;
use kcoder_config::GroupChatSettings;
use kcoder_types::{
    StudioWorkMode,
    group_chat::{
        Charter, GroupBudget, GroupMemberId, GroupMemberProfile, GroupModelSelection,
        WorkspaceBaseline,
    },
};

const DRAFT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_DRAFT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn setup() -> (tempfile::TempDir, GroupCreationJournal) {
    let root = tempfile::tempdir().unwrap();
    let history = root.path().join("history");
    let workspace = root.path().join("workspace");
    PrivateDirectory::open_or_create(&history).unwrap();
    std::fs::create_dir(&workspace).unwrap();
    let journal = GroupCreationJournal::open(&history, &workspace).unwrap();
    (root, journal)
}

fn configuration(room_id: GroupRoomId) -> Result<GroupRoomConfiguration> {
    let member = |name: &str| GroupMemberProfile {
        member_id: GroupMemberId::new(name),
        display_name: name.into(),
        system_prompt: None,
        alias: format!("Member {name}"),
        work_mode: StudioWorkMode::Kcoder,
        expert: None,
        model_selection: GroupModelSelection {
            provider: "offline".into(),
            model: "fixture".into(),
        },
        role: None,
    };
    Ok(GroupRoomConfiguration {
        room_id,
        charter: Charter {
            corrections: Vec::new(),
            source: None,
            topic: "Compare designs".into(),
            goal: "Produce a plan".into(),
            background: String::new(),
            attachments: Vec::new(),
        },
        charter_revision: 1,
        members: vec![member("A"), member("B")],
        author: GroupMemberId::new("A"),
        baseline: WorkspaceBaseline::NoRepository {},
        budget: GroupBudget {
            discussion_messages: Some(15),
            total_tokens: Some(20_000),
            closing_reserve_percent: 20,
        },
        policy: GroupChatSettings::default().capture()?.policy,
        web_enabled: false,
        language: "en".into(),
    })
}

fn request_key(id: &str) -> (String, String) {
    let hash = format!("{:x}", Sha256::digest(id.as_bytes()));
    let leaf = format!("{hash}.json");
    (hash, leaf)
}

#[test]
fn a_second_room_can_be_created_while_the_previous_create_finishes() {
    let (_root, journal) = setup();
    let held = journal
        .records
        .try_exclusive_lock(OsStr::new("creation.lock"))
        .unwrap()
        .unwrap();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(75));
            drop(held);
        });
        let created = journal
            .create("concurrent-room", DRAFT, 12, configuration)
            .unwrap();
        let replay = journal
            .create("concurrent-room", DRAFT, 13, |_| panic!("request replayed"))
            .unwrap();
        assert_eq!(created.room.room_id, replay.room.room_id);
    });
}

#[test]
fn stable_request_replays_the_initial_state_and_never_reacquires_the_room() {
    let (_root, journal) = setup();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&journal.history, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let first = journal
        .create("create-1", DRAFT, 12, configuration)
        .unwrap();
    let owner = first.new_owner.as_ref().unwrap();
    let path = journal.history_path(&first.room.room_id);
    assert_eq!(owner.state.history_path().as_deref(), Some(path.as_path()));
    assert_eq!(owner.state.session_mode(), SessionMode::GroupChat);
    assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
    assert_eq!(first.room.phase, GroupPhase::Configuring);
    assert_eq!(first.room.last_sequence, 1);
    assert!(matches!(
        journal.create("create-1", OTHER_DRAFT, 13, |_| panic!(
            "conflict dispatched"
        )),
        Err(GroupCreationError::Conflict)
    ));
    let peer = GroupCreationJournal::open(&journal.history, &journal.workspace).unwrap();
    let replay = peer
        .create("create-1", DRAFT, 14, |_| panic!("replay dispatched"))
        .unwrap();
    assert_eq!(replay.room, first.room);
    assert!(replay.new_owner.is_none());
    assert!(GroupSessionLease::acquire_existing(&path, first.room.room_id.clone()).is_err());
}

#[test]
fn reconstructs_missing_receipt_only_from_the_original_fully_published_room() {
    let (_root, journal) = setup();
    let first = journal
        .create("lost-reply", DRAFT, 12, configuration)
        .unwrap();
    let (hash, leaf) = request_key("lost-reply");
    let leaf = OsStr::new(&leaf);
    let mut record = journal.read(leaf, &hash).unwrap().unwrap();
    record.ready = None;
    journal.write(leaf, &record, true).unwrap();
    assert!(matches!(
        journal.create("lost-reply", DRAFT, 13, |_| panic!("replay dispatched")),
        Err(GroupCreationError::Unconfirmed { room_id }) if room_id == first.room.room_id
    ));
    let initial = first.room.clone();
    drop(first);
    let replay = journal
        .create("lost-reply", DRAFT, 14, |_| panic!("recovery dispatched"))
        .unwrap();
    assert_eq!(replay.room, initial);
    assert!(replay.new_owner.is_none());
    assert!(journal.read(leaf, &hash).unwrap().unwrap().ready.is_some());
}

#[test]
fn reservation_without_a_group_never_dispatches_creation_again() {
    let (_root, journal) = setup();
    let room_id = GroupRoomId::new("reserved-but-unpublished");
    let (hash, leaf) = request_key("pending");
    let record = Record {
        version: 1,
        workspace_identity: journal.workspace_identity.clone(),
        request_id_sha256: hash.clone(),
        request_sha256: DRAFT.into(),
        configuration_sha256: digest(&configuration(room_id.clone()).unwrap()).unwrap(),
        room_id: room_id.clone(),
        ready: None,
    };
    journal.write(OsStr::new(&leaf), &record, false).unwrap();
    assert!(matches!(
        journal.create("pending", DRAFT, 12, |_| panic!("unknown request dispatched")),
        Err(GroupCreationError::Unconfirmed { room_id: original }) if original == room_id
    ));
    assert!(!journal.history_path(&room_id).exists());
    assert!(
        journal
            .read(OsStr::new(&leaf), &hash)
            .unwrap()
            .unwrap()
            .ready
            .is_none()
    );
}

#[test]
fn original_initial_event_recovers_interrupted_private_ballot_publication() {
    let (_root, journal) = setup();
    let first = journal
        .create("lost-ballot-publication", DRAFT, 12, configuration)
        .unwrap();
    let room = first.room.clone();
    let (hash, leaf) = request_key("lost-ballot-publication");
    let leaf = OsStr::new(&leaf);
    let mut record = journal.read(leaf, &hash).unwrap().unwrap();
    record.ready = None;
    journal.write(leaf, &record, true).unwrap();
    let ballots = journal.group_path(&room.room_id).join("ballots");
    let preserved = ballots.with_extension("preserved");
    drop(first);
    std::fs::rename(&ballots, &preserved).unwrap();
    let replay = journal
        .create("lost-ballot-publication", DRAFT, 13, |_| {
            panic!("recovery dispatched")
        })
        .unwrap();
    assert_eq!(replay.room, room);
    assert!(ballots.is_dir() && preserved.is_dir());
    assert!(journal.read(leaf, &hash).unwrap().unwrap().ready.is_some());
}

#[test]
fn completed_receipt_rejects_a_replaced_history_without_creating_another_room() {
    let (_root, journal) = setup();
    let first = journal
        .create("create-1", DRAFT, 12, configuration)
        .unwrap();
    let path = journal.history_path(&first.room.room_id);
    let room_id = first.room.room_id.clone();
    drop(first);
    std::fs::rename(&path, path.with_extension("preserved")).unwrap();
    std::fs::write(&path, b"").unwrap();
    assert!(matches!(
        journal.create("create-1", DRAFT, 14, |_| panic!("replacement dispatched")),
        Err(GroupCreationError::SourceUnavailable { room_id: original }) if original == room_id
    ));
}

#[test]
fn rejected_validation_does_not_publish_a_reservation() {
    let (_root, journal) = setup();
    let denied = journal.create("create-1", DRAFT, 12, |_| anyhow::bail!("invalid draft"));
    assert!(matches!(denied, Err(GroupCreationError::Storage(_))));
    let (hash, leaf) = request_key("create-1");
    assert!(journal.read(OsStr::new(&leaf), &hash).unwrap().is_none());
    assert!(
        journal
            .create("create-1", OTHER_DRAFT, 13, configuration)
            .is_ok()
    );
}
