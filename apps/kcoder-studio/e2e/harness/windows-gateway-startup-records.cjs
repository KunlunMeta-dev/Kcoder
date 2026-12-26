const phases=new Set(['module_imports','office_resources','channel_resources','component_image','server_configuration','browser_sessions','account_credentials','resource_policy','skill_node_runtime','public_access','storage_selection','storage_lease','relay_restore','release_resources','mobile_release_resources','native_target_warmup','device_guard_spawn','device_guard_ready','desktop_login']);
function gatewayStartupRecords(output){
 const records=[];
 for(const line of output.split('\n')){
  try{
   const value=JSON.parse(line.replace(/^\[gateway\]\s*/,''));
   if(value.event==='gateway-startup'&&phases.has(value.phase)&&['started','completed','failed'].includes(value.status)&&Number.isFinite(value.elapsedMs)&&value.elapsedMs>=0&&value.elapsedMs<=3600000)
    records.push({phase:value.phase,status:value.status,elapsedMs:value.elapsedMs});
  }catch{}
 }
 return records.slice(-36);
}
function desktopSessionCookieMetadata(cookies) {
 const selected=(cookies||[]).filter(cookie=>cookie.name==='kcoder_studio_session');
 return {present:selected.length>0,count:selected.length,metadata:selected.map(cookie=>({
  domain:cookie.domain,path:cookie.path,httpOnly:cookie.httpOnly,secure:cookie.secure,
  session:cookie.session,sameSite:cookie.sameSite,
  expires:Number.isFinite(cookie.expires)&&cookie.expires>=0?cookie.expires:null,
 }))};
}
/** Retain explicit capability failures without admitting arbitrary diagnostic text. */
function capabilityUnavailableRecord(value) {
 const groupReasons=new Set(['GROUP_CHAT_PLATFORM_UNSUPPORTED','GROUP_CHAT_WORKSPACE_UNTRUSTED',
  'GROUP_CHAT_SETTINGS_UNAVAILABLE','GROUP_CHAT_DISABLED','GROUP_CHAT_SETTING_DISABLED','GROUP_CHAT_HISTORY_DISABLED','GROUP_CHAT_HISTORY_UNAVAILABLE',
  'GROUP_CHAT_NATIVE_IDENTITY_UNAVAILABLE','GROUP_CHAT_ACCOUNT_UNSUPPORTED','GROUP_CHAT_NATIVE_IDENTITY_INVALID','GROUP_CHAT_WORKSPACE_READ_UNAVAILABLE']);
 if(value?.event!=='native_capability_unavailable')return null;
 const group=value.capability==='groupChatSetupV1'&&value.stage==='group_setup'&&groupReasons.has(value.reason);
 const scope=value.capability==='integrationScopeV1'&&value.stage==='native_scope_capture'&&value.reason==='NATIVE_IDENTITY_CAPTURE_FAILED';
 const modelReasons={
  settings:['GROUP_CHAT_MODEL_CONFIGURATION_UNAVAILABLE'],
  admission:['GROUP_CHAT_MODEL_PROVIDER_MISMATCH','GROUP_CHAT_MODEL_SELECTION_MISMATCH',
   'GROUP_CHAT_MODEL_NOT_CONFIGURED','GROUP_CHAT_MODEL_TOOLS_UNAVAILABLE','GROUP_CHAT_MODEL_TEXT_UNAVAILABLE',
   'GROUP_CHAT_MODEL_CONTEXT_LIMIT_UNAVAILABLE','GROUP_CHAT_MODEL_OUTPUT_RESERVATION_UNAVAILABLE',
   'GROUP_CHAT_MODEL_REQUEST_OVERRIDE_UNSUPPORTED','GROUP_CHAT_MODEL_OVERRIDE_FORMAT_UNSUPPORTED',
   'GROUP_CHAT_MODEL_OUTPUT_OVERRIDE_MUST_BE_NULL','GROUP_CHAT_MODEL_TEMPLATE_OVERRIDE_UNSUPPORTED',
   'GROUP_CHAT_MODEL_OVERRIDE_FIELD_UNSUPPORTED','GROUP_CHAT_MODEL_CANONICAL_NULL_LIMIT_MISSING','GROUP_CHAT_MODEL_TRAINING_MODE'],
  provider:['GROUP_CHAT_MODEL_CREDENTIAL_UNAVAILABLE','GROUP_CHAT_MODEL_PRIVATE_REQUEST_UNAVAILABLE'],
  provider_build:['GROUP_CHAT_MODEL_TRANSPORT_UNAVAILABLE'],engine_build:['GROUP_CHAT_MODEL_ENGINE_UNAVAILABLE'],
 };
 const model=value.capability==='groupChatRuntimeV1'&&Object.hasOwn(modelReasons,value.stage)
  &&modelReasons[value.stage].includes(value.reason);
 if(!group&&!scope&&!model)return null;
 const result={event:value.event,capability:value.capability,stage:value.stage,reason:value.reason};
 if(scope||model){
  if(Array.isArray(value.reasonSha256)&&value.reasonSha256.length<=6&&value.reasonSha256.every(item=>typeof item==='string'&&/^[a-f0-9]{64}$/.test(item)))
   result.reasonSha256=[...value.reasonSha256];
  if(Number.isSafeInteger(value.osError)&&value.osError>=-2147483648&&value.osError<=2147483647)result.osError=value.osError;
 }
 return result;
}
/** Keep only fixed lifecycle vocabulary and numeric timings, never raw log fields. */
function runtimeLifecycleRecords(output) {
 const methods=new Set(['initialize','thread/start','integrations/scope/read','group/create','group/validate','group/read','group/list']);
 const startup=new Set(['entry','settings_loaded','workspace_admitted','provider_ready','extensions_ready','skills_ready','engine_ready']);
 const setup=new Set(['started','authority_verified','settings_loaded','catalog_loaded','list_loaded','draft_checked','baseline_captured','authority_rechecked','room_created','history_verified']);
 const records=[];
 for(const line of output.split('\n')){
  try{
   const cleaned=line.replace(/\[(?:gateway|app-server)\]\s*/g,'');
   const value=JSON.parse(cleaned.slice(cleaned.indexOf('{')));
   const unavailable=capabilityUnavailableRecord(value);
   if(unavailable){records.push(unavailable);continue;}
   if(value.event==='native_rpc_selected_launch_observed'){
    const keys=['identityMatched','profileMatched','workspaceMatched','settingsMatched','imageMatched'];
    if(keys.every(key=>typeof value[key]==='boolean'))records.push({event:value.event,...Object.fromEntries(keys.map(key=>[key,value[key]]))});
   }
   if(value.event==='native_channel_original_preparation_unconfirmed'&&['original_ui_call','foreground_account','foreground_image','foreground_profile','foreground_workspace','foreground_task'].includes(value.stage)&&Array.isArray(value.reasonSha256)&&value.reasonSha256.length<=6&&value.reasonSha256.every(item=>/^[a-f0-9]{64}$/.test(item)))
    records.push({event:value.event,stage:value.stage,reasonSha256:value.reasonSha256});
   if(!Number.isFinite(value.elapsedMs)||value.elapsedMs<0||value.elapsedMs>3600000)continue;
   if(value.event==='native_rpc_prepare_observed'&&['started','existing_peer_ready','host_ready','producer_ready','peer_ready'].includes(value.stage))
    records.push({event:value.event,stage:value.stage,elapsedMs:value.elapsedMs});
   if(value.event==='gateway_rpc_observed'&&methods.has(value.method)&&['admitted','forwarded','responded'].includes(value.stage))
    records.push({event:value.event,method:value.method,stage:value.stage,elapsedMs:value.elapsedMs});
   if(value.event==='native_app_server_startup_observed'&&['core','frontend'].includes(value.role)&&startup.has(value.stage))
    records.push({event:value.event,role:value.role,stage:value.stage,elapsedMs:value.elapsedMs});
   if(value.event==='native_group_setup_observed'&&['read','list','validate','create'].includes(value.operation)&&setup.has(value.stage))
    records.push({event:value.event,operation:value.operation,stage:value.stage,elapsedMs:value.elapsedMs});
  }catch{}
 }
 return records.slice(-256);
}
module.exports={gatewayStartupRecords,desktopSessionCookieMetadata,runtimeLifecycleRecords,capabilityUnavailableRecord};
