//! Invalid pending markers and receipts must stop publication without echoing their payloads.
use super::*;

#[test]
fn malformed_pending_marker_stops_in_place_publication_without_echoing_json() {
    for bytes in [
        br#"{"PRIVATE_MARKER_CANARY":true}"#.as_slice(),
        br#"{"version":"#,
    ] {
        let fixture = Fixture::in_place();
        let marker = fixture.source.join(pending::LEAF);
        fs::write(&marker, bytes).unwrap();
        let mut coordinator = fixture.coordinator_when_unowned();
        coordinator.begin(fixture.plan.clone()).unwrap();
        coordinator
            .advance(ID, Phase::Planned, Phase::Stopping)
            .unwrap();
        let error = coordinator
            .advance(ID, Phase::Stopping, Phase::Stopped)
            .unwrap_err();
        assert_eq!(error.to_string(), "STORAGE_MIGRATION_PENDING");
        assert_eq!(error.root_cause().to_string(), "STORAGE_MIGRATION_PENDING");
        assert_eq!(
            coordinator.current().unwrap().unwrap().phase,
            Phase::Stopping
        );
        assert_eq!(fs::read(marker).unwrap(), bytes);
        fixture.assert_source_preserved();
    }
}

#[test]
fn malformed_pending_receipt_is_redacted_through_the_entire_error_chain() {
    let fixture = Fixture::in_place();
    let mut coordinator = fixture.stopped();
    fixture.complete_before_pending_cleanup(&mut coordinator);
    drop(coordinator);
    let root = PrivateDirectory::open_existing(&fixture.source).unwrap();
    let receipt = fixture
        .home
        .join(".config/kcoder-storage-migrations")
        .join(ID)
        .join("receipt.json");
    let bytes = br#"{"PRIVATE_RECEIPT_CANARY":true}"#;
    fs::write(&receipt, bytes).unwrap();
    let error = assert_target_admitted(&root).unwrap_err();
    assert_eq!(error.to_string(), "STORAGE_MIGRATION_PENDING");
    assert_eq!(error.root_cause().to_string(), "STORAGE_MIGRATION_PENDING");
    assert_eq!(fs::read(receipt).unwrap(), bytes);
    fixture.assert_source_preserved();
}

#[test]
fn an_unknown_source_pending_basename_does_not_become_a_copy_exclusion() {
    let fixture = Fixture::new();
    fs::write(
        fixture.source.join(pending::LEAF),
        b"unknown persistent bytes",
    )
    .unwrap();
    let mut coordinator = fixture.stopped();
    let staging = prepared(&mut coordinator);
    assert_eq!(
        coordinator
            .copy_component(ID, DOMAIN, &staging, &BTreeSet::new())
            .unwrap_err()
            .to_string(),
        "STORAGE_MIGRATION_PENDING"
    );
    assert_eq!(
        fs::read(fixture.source.join(pending::LEAF)).unwrap(),
        b"unknown persistent bytes"
    );
    assert!(!fixture.destination().exists());
    fixture.assert_source_preserved();
}
