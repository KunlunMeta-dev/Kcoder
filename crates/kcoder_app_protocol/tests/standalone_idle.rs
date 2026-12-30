use kcoder_app_protocol::{
    CAPABILITY_SERVER_STANDALONE_IDLE_V1, ServerIdleShutdownParams, StandaloneIdleShutdownReceipt,
};
use serde_json::{from_value, json, to_value};

#[test]
fn standalone_idle_is_opt_in_and_never_supplies_a_workspace_or_thread() {
    assert_eq!(
        CAPABILITY_SERVER_STANDALONE_IDLE_V1,
        "serverStandaloneIdleV1"
    );
    let legacy: ServerIdleShutdownParams = from_value(json!({"instanceId":"one"})).unwrap();
    assert!(!legacy.standalone_chat && !legacy.workspace_handover);
    let requested: ServerIdleShutdownParams =
        from_value(json!({"instanceId":"one","standaloneChat":true})).unwrap();
    assert!(requested.standalone_chat && !requested.workspace_handover);
    for invalid in [
        json!({"standaloneChat":true}),
        json!({"instanceId":"one","standaloneChat":"true"}),
        json!({"instanceId":"one","standaloneChat":null}),
        json!({"instanceId":"one","standaloneThreadId":"forged"}),
        json!({"instanceId":"one","workspacePath":"/foreign"}),
    ] {
        assert!(from_value::<ServerIdleShutdownParams>(invalid).is_err());
    }
    let receipt = StandaloneIdleShutdownReceipt {
        accepted: true,
        instance_id: "one".into(),
        standalone_thread_id: "original".into(),
    };
    assert_eq!(
        to_value(receipt).unwrap(),
        json!({"accepted":true,"instanceId":"one","standaloneThreadId":"original"})
    );
}
