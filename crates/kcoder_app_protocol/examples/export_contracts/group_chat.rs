//! Group creation request, diagnostic and initial-state contracts.
use kcoder_app_protocol::group_chat::*;
use serde_json::Value;
use std::collections::BTreeMap;

pub(super) fn register(
    fixtures: &mut Value,
    schemas: &mut BTreeMap<String, Value>,
) -> Result<(), Box<dyn std::error::Error>> {
    super::register::<GroupChatDraft>("GroupChatDraft", fixtures, schemas)?;
    super::register::<GroupChatCreateParams>("GroupChatCreateParams", fixtures, schemas)?;
    super::register::<GroupChatValidateResult>("GroupChatValidateResult", fixtures, schemas)?;
    super::register::<GroupChatCreateResult>("GroupChatCreateResult", fixtures, schemas)?;
    super::register::<GroupChatListParams>("GroupChatListParams", fixtures, schemas)?;
    super::register::<GroupChatRoomSummary>("GroupChatRoomSummary", fixtures, schemas)?;
    super::register::<GroupChatListResult>("GroupChatListResult", fixtures, schemas)?;
    super::register::<GroupChatReadParams>("GroupChatReadParams", fixtures, schemas)?;
    super::register::<GroupChatReadResult>("GroupChatReadResult", fixtures, schemas)?;
    super::register::<GroupChatCallProcessParams>("GroupChatCallProcessParams", fixtures, schemas)?;
    super::register::<GroupChatCallProcessResult>("GroupChatCallProcessResult", fixtures, schemas)?;
    super::register::<GroupChatEventParams>("GroupChatEventParams", fixtures, schemas)?;
    super::register::<GroupChatGatewayRequestParams>(
        "GroupChatGatewayRequestParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatGatewayCloseParams>(
        "GroupChatGatewayCloseParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatGatewayEventParams>(
        "GroupChatGatewayEventParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatControlParams>("GroupChatControlParams", fixtures, schemas)?;
    super::register::<GroupChatBudgetExtendParams>(
        "GroupChatBudgetExtendParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatCharterUpdateParams>(
        "GroupChatCharterUpdateParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatMemberJoinParams>("GroupChatMemberJoinParams", fixtures, schemas)?;
    super::register::<GroupChatDeleteParams>("GroupChatDeleteParams", fixtures, schemas)?;
    super::register::<GroupChatDeleteResult>("GroupChatDeleteResult", fixtures, schemas)?;
    super::register::<GroupChatMemberControlParams>(
        "GroupChatMemberControlParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatSendParams>("GroupChatSendParams", fixtures, schemas)?;
    super::register::<GroupChatControlResult>("GroupChatControlResult", fixtures, schemas)?;
    super::register::<GroupChatDecisionEditParams>(
        "GroupChatDecisionEditParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatDecisionConfirmParams>(
        "GroupChatDecisionConfirmParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatDecisionResolveParams>(
        "GroupChatDecisionResolveParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatPlanFinalizeParams>(
        "GroupChatPlanFinalizeParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatQuestionSkipParams>(
        "GroupChatQuestionSkipParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatConsultAskParams>("GroupChatConsultAskParams", fixtures, schemas)?;
    super::register::<GroupChatArbitrationSetParams>(
        "GroupChatArbitrationSetParams",
        fixtures,
        schemas,
    )?;
    super::register::<GroupChatPlanToTaskParams>("GroupChatPlanToTaskParams", fixtures, schemas)?;
    Ok(())
}
