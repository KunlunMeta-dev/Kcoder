import { createHash } from "node:crypto";
import { validArtifactRequest, validArtifactResponse } from "../shared/teamArtifact.mjs";
import {
  validIntegrationRequest,
  validIntegrationResponse,
} from "../shared/teamIntegration.mjs";
import {
  validSiteRequest,
  validSiteResponse,
  validTerminalClaim,
} from "../shared/teamSite.mjs";
import { requireCapturedNativeRemoteSourceClient } from "./remotes/source-client-owner.mjs";
import {
  validExecutionObservation,
  validExecutorPreview,
} from "../shared/teamExecution.mjs";
import { TEAM_EVENTS } from "./broker-team-events.mjs";
import {
  projectDeviceReview,
  rememberDeviceReview,
  deviceWriteAllowed,
} from "./team-device-review.mjs";
import { validTeamCapacity } from "../shared/teamCapacity.mjs";
import {
  validFeedbackRequest,
  validFeedbackResponse,
} from "../shared/teamFeedback.mjs";
const FEEDBACK = "teamWorkFeedbackV1";
const feedbackReaders = new WeakSet();
import {
  TEAM_OUTPUT_MAX_BYTES,
  validLibraryRequest,
  validLibraryResponse,
} from "../shared/teamLibrary.mjs";
const LIBRARY = "teamWorkLibraryV1";
const libraryReaders = new WeakSet();
const NOTEBOOK = "teamWorkNotebookV1";
const notebookReaders = new WeakSet();
import { validTeamSuggestion } from "../shared/teamSuggestion.mjs";
import { isContract } from "../shared/generated/validator.mjs";

// Up to 32 reports, including JSON escaping and the graph. This is a response
// allowance only. Requests, errors, notifications and all other methods keep
// the ordinary transport limit.
export const TEAM_REPORT_FRAME_BYTES = 16 * 1024 * 1024;
export function readsTeamReports(method) {
  return method === "team/result/read" || method === "team/knowledge/read";
}
// Per-client negotiation is independent of the shared host's initialize request.
// Only the target can bind a stored work identity or commit a graph transition.
const READ = "teamWorkReadV1",
  PLAN = "teamWorkPlanV1",
  RUN = "teamWorkRunV1",
  REVIEW = "teamWorkReviewV1";
const ARTIFACT = "teamArtifactReadV1";
const REPORT_POLICY = "teamWorkReportPolicyV1";
const RECOVERY = "teamWorkReportRecoveryV1";
const OVERVIEW = "teamProjectOverviewV1";
const RUN_REVISION = "teamRunRevisionV1";
const LIFECYCLE = "teamProjectLifecycleV1";
const RUN_V2 = "teamRunV2";
const LAYOUT = "teamWorkspaceLayoutV1";
const VERIFY_RUN = "teamRunVerificationV1";
const negotiated = new WeakMap();
const extensions = [ARTIFACT, RECOVERY, LIFECYCLE, RUN_V2, VERIFY_RUN, LAYOUT, OVERVIEW, RUN_REVISION, REPORT_POLICY];
const projectCapability = (cap) => cap === LIFECYCLE || cap === RUN_V2 || cap === LAYOUT || cap === OVERVIEW;
const enabled = (client, cap) =>
  client?.[READ] === true && client[cap] === true && negotiated.get(client)?.has(cap) === true;
const KNOWLEDGE = "teamWorkKnowledgeV1",
  PREPARE = "teamWorkPrepareV1";
const EXECUTOR = "teamWorkExecutorV1";
const CAPACITY = "teamWorkCapacityV1";
const capacityReaders = new WeakSet();
const EXECUTION = "teamWorkExecutionV1";
const executionReaders = new WeakSet();
const INTEGRATION = "teamWorkIntegrationV1";
const RETENTION = "teamWorkRetentionV1";
const retentionReaders = new WeakSet();
const integrationCapability = (cap) => cap === INTEGRATION || cap === RETENTION;
const integrationReaders = new WeakSet();
const SITE = "teamWorkSiteV1";
const siteReaders = new WeakSet();
const isLocal = (client) => {
  try {
    return !!requireCapturedNativeRemoteSourceClient(
      client.nativeRemoteSourceOwner,
    ).localPilotBinding();
  } catch {
    return false;
  }
};
const COMPLETE = "teamWorkCompletionV1";
const CREATE = "teamWorkCreateV1";
const DEFERRED = "teamWorkDeferredMembersV1";
const POLICY = "teamWorkPolicyV1";
const SUGGEST = "teamWorkSuggestV1";
const suggestion = "team/plan/suggest";
const EXECUTORS = ["teamExecutorCodexV1", "teamExecutorClaudeV1"];
export const TEAM_WORK_CAPABILITIES = [
  READ,
  CREATE,
  DEFERRED,
  ...extensions,
  TEAM_EVENTS,
  EXECUTOR,
  CAPACITY,
  EXECUTION,
  PLAN,
  POLICY,
  RUN,
  REVIEW,
  SITE,
  INTEGRATION,
  RETENTION,
  COMPLETE,
  KNOWLEDGE,
  LIBRARY,
  NOTEBOOK,
  FEEDBACK,
  PREPARE,
  ...EXECUTORS,
  SUGGEST,
];
const methods = new Map([
  ["team/artifact/read", ARTIFACT],
  ["team/project/listArchived", LIFECYCLE],
  ["team/project/overview", OVERVIEW],
  ["team/project/archive", LIFECYCLE],
  ["team/run/preview", LAYOUT],
  ["team/run/diff", LAYOUT],
  ["team/run/apply", LAYOUT],
  ["team/run/reconcile", LAYOUT],
  ["team/run/read", RUN_V2],
  ["team/run/start", RUN_V2],
  ["team/run/control", RUN_V2],
  ["team/work/create", CREATE],
  [suggestion, SUGGEST],
  ["team/executor/read", EXECUTOR],
  ["team/capacity/read", CAPACITY],
  ["team/integration/read", INTEGRATION],
  ["team/integration/preview", INTEGRATION],
  ["team/integration/check", INTEGRATION],
  ["team/integration/feedback", INTEGRATION],
  ["team/integration/accept", INTEGRATION],
  ["team/integration/retain", RETENTION],
  ["team/site/read", SITE],
  ["team/site/take", SITE],
  ["team/site/return", SITE],
  ["team/knowledge/read", KNOWLEDGE],
  ["team/library/read", LIBRARY],
  ["team/notebook/read", NOTEBOOK],
  ["team/notebook/update", NOTEBOOK],
  ["team/library/save", LIBRARY],
  ["team/feedback/assign", FEEDBACK],
  ["team/feedback/read", FEEDBACK],
  ["team/feedback/review", FEEDBACK],
  ["team/knowledge/set", KNOWLEDGE],
  ["team/list", READ],
  ["team/read", READ],
  ["team/attempts", READ],
  ["team/operation/read", READ],
  ["team/plan/validate", PLAN],
  ["team/plan/save", PLAN],
  ["team/start", RUN],
  ["team/control", RUN],
  ["team/retry", RUN],
  ["team/review/record", REVIEW],
  ["team/result/read", REVIEW],
]);
const requestTypes = {
  "team/project/listArchived": "TeamProjectArchiveList",
  "team/project/overview": "TeamProjectOverviewRequest",
  "team/project/archive": "TeamProjectArchive",
  "team/run/preview": "TeamRead",
  "team/run/diff": "TeamWorkspaceInspect",
  "team/run/apply": "TeamWorkspaceApply",
  "team/run/reconcile": "TeamWorkspaceApply",
  "team/run/read": "TeamRead",
  "team/run/start": "TeamWorkspaceStart",
  "team/run/control": "TeamWorkspaceControl",
  "team/work/create": "TeamCreateWork",
  "team/executor/read": "TeamRead",
  "team/capacity/read": "TeamRead",
  "team/site/read": "TeamSiteRead",
  "team/site/take": "TeamSiteChange",
  "team/site/return": "TeamSiteChange",
  "team/list": "TeamRoot",
  "team/read": "TeamRead",
  "team/attempts": "TeamRead",
  "team/result/read": "TeamRead",
  "team/knowledge/read": "TeamRead",
  "team/notebook/read": "TeamNotebookRead",
  "team/notebook/update": "TeamNotebookUpdate",
  "team/knowledge/set": "TeamKnowledge",
  "team/operation/read": "TeamReadOperation",
  "team/plan/validate": "TeamValidate",
  "team/plan/save": "TeamSave",
  "team/start": "TeamStart",
  "team/control": "TeamControl",
  "team/retry": "TeamRetry",
  "team/review/record": "TeamReview",
};
const writes = new Set([
  "team/project/archive",
  "team/run/apply",
  "team/run/reconcile",
  "team/run/start",
  "team/run/control",
  "team/work/create",
  "team/integration/check",
  "team/integration/feedback",
  "team/integration/accept",
  "team/integration/retain",
  "team/site/take",
  "team/site/return",
  "team/plan/save",
  "team/start",
  "team/control",
  "team/retry",
  "team/review/record",
  "team/knowledge/set",
  "team/library/save",
  "team/notebook/update",
  "team/feedback/assign",
  "team/feedback/review",
]);
const fields = (value, keys) =>
  value != null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
const atom = (value, max = 256) =>
  typeof value === "string" &&
  value.trim() === value &&
  value.length > 0 &&
  Buffer.byteLength(value) <= max &&
  !/\p{Cc}/u.test(value);
const id = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const revision = (value) => Number.isSafeInteger(value) && value > 0;
const node = (value) =>
  fields(value, [
    "nodeId",
    "sourceThreadId",
    "workId",
    "dependsOn",
    "title",
    "scopeRef",
    "priority",
    "expert",
  ]) &&
  id(value.nodeId) &&
  id(value.sourceThreadId) &&
  id(value.workId) &&
  Array.isArray(value.dependsOn) &&
  value.dependsOn.every(id) &&
  (value.title == null || atom(value.title, 1024)) &&
  (value.scopeRef == null || id(value.scopeRef)) &&
  (value.scopeRef !== "prepare" || atom(value.title, 512)) &&
  (value.priority == null ||
    ["high", "normal", "low"].includes(value.priority)) &&
  (value.expert == null ||
    (fields(value.expert, ["id", "version", "definitionSha256"]) &&
      atom(value.expert.id) &&
      atom(value.expert.version) &&
      typeof value.expert.definitionSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(value.expert.definitionSha256)));
const nodes = (rows) =>
  Array.isArray(rows) &&
  rows.length > 0 &&
  rows.length <= 32 &&
  rows.every(node) &&
  rows.reduce((total, item) => total + item.dependsOn.length, 0) <= 128 &&
  new Set(rows.map((row) => row.sourceThreadId)).size === rows.length &&
  new Set(rows.map((row) => row.nodeId)).size === rows.length;
const root = ["threadId", "workId"];
const reference = [...root, "graphId"];
const mutation = [...reference, "graphRevision", "requestId"];

function requestValid(method, p) {
  if (method === "team/artifact/read") return validArtifactRequest(p);
  if (methods.get(method) === FEEDBACK) return validFeedbackRequest(method, p);
  if (methods.get(method) === LIBRARY) return validLibraryRequest(method, p);
  if (integrationCapability(methods.get(method)))
    return validIntegrationRequest(method, p);
  if (method === suggestion)
    return (
      fields(p, [...root, "nodes", "title", "requestId"]) &&
      id(p.threadId) &&
      id(p.workId) &&
      atom(p.title, 512) &&
      id(p.requestId) &&
      nodes(p.nodes) &&
      p.nodes.length >= 2 &&
      isContract("TeamSuggest", p)
    );
  if (
    !isContract(requestTypes[method], p) ||
    !atom(p?.threadId) ||
    !id(p.workId)
  )
    return false;
  if (projectCapability(methods.get(method))) {
    if (!p.workId.startsWith("team-project-") || !id(p.threadId)) return false;
    if (writes.has(method) && (!p.confirmed || !id(p.requestId))) return false;
    if (method === "team/project/overview")
      return p.projects.length > 0 && p.projects.length <= 32 &&
        p.projects[0].threadId === p.threadId && p.projects[0].workId === p.workId &&
        p.projects.every(row => id(row.threadId) && id(row.workId) && row.workId.startsWith("team-project-")) &&
        new Set(p.projects.map(row => row.workId)).size === p.projects.length;
    if (methods.get(method) === LIFECYCLE) return true;
    if (method === "team/run/control" && p.expectedRunRevision != null &&
        !/^[0-9a-f]{64}$/.test(p.expectedRunRevision)) return false;
    if (!id(p.graphId) || (writes.has(method) && !revision(p.graphRevision))) return false;
    return method !== "team/run/control" ||
      (id(p.runId) && ["pause", "resume", "resume_verified", "resume_scoped", "stop"].includes(p.action));
  }
  if (methods.get(method) === SITE)
    return validSiteRequest(p, writes.has(method));
  if (methods.get(method) === NOTEBOOK) {
    if (!p.workId.startsWith("team-project-") || !id(p.graphId) || !revision(p.graphRevision)) return false;
    if (!writes.has(method)) return true;
    if (!id(p.requestId) || !Number.isSafeInteger(p.revision) || p.revision < 0) return false;
    if (p.change.action === "add") return atom(p.change.title) && p.change.body.trim().length > 0 &&
      Buffer.byteLength(p.change.body) <= 32768 && !p.change.body.includes("\0");
    return p.change.action === "configure" || id(p.change.id);
  }
  if (method === "team/list") return fields(p, root);
  if (method === "team/work/create")
    return fields(p, [...root, "title", "requestId"]) && id(p.requestId) &&
      p.workId === "team-" + p.requestId && atom(p.title, 512) &&
      p.title.trim() === p.title && p.title.length > 0 && Buffer.byteLength(p.title) <= 512;
  if (method === "team/plan/validate")
    return fields(p, [...root, "nodes"]) && nodes(p.nodes);
  if (method === "team/operation/read")
    return (
      fields(p, [...root, "method", "requestId"]) &&
      writes.has(p.method) &&
      atom(p.requestId)
    );
  if (!writes.has(method)) return fields(p, reference) && id(p.graphId);
  if (!atom(p.requestId)) return false;
  if (method === "team/plan/save")
    return (
      fields(p, [...mutation, "title", "nodes"]) &&
      atom(p.title, 1024) &&
      nodes(p.nodes) &&
      ((p.graphId == null && p.graphRevision == null) ||
        (id(p.graphId) && revision(p.graphRevision)))
    );
  if (!id(p.graphId) || !revision(p.graphRevision)) return false;
  if (method === "team/knowledge/set")
    return (
      fields(p, [...mutation, "nodeId", "resultId", "action"]) &&
      id(p.nodeId) &&
      id(p.resultId) &&
      ["publish", "revoke"].includes(p.action)
    );
  if (method === "team/start") return fields(p, [...mutation, "executorToken", "reportRecovery", "strict"]);
  if (method === "team/control")
    return (
      fields(p, [...mutation, "action", "executorToken", "reportRecovery", "strict", "reportBasis"]) &&
      ["pause", "resume", "stop"].includes(p.action)
    );
  if (method === "team/retry")
    return (
      fields(p, [...mutation, "nodeId", "attemptId", "executorToken", "reportRecovery", "strict"]) &&
      id(p.nodeId) &&
      atom(p.attemptId)
    );
  return (
    fields(p, [...mutation, "action", "resultId"]) &&
    ["approve", "reject", "approve_and_complete"].includes(p.action) &&
    atom(p.resultId)
  );
}

export function projectTeamCapabilities(projected, client, authorized) {
  const external = EXECUTORS.some((name) => projected[name] === true);
  delete projected.teamWorkerV1;
  for (const cap of TEAM_WORK_CAPABILITIES) {
    if (Object.hasOwn(projected, cap))
      projected[cap] =
        authorized &&
        client?.channel === "runtime" &&
        projected[READ] === true &&
        projected[cap] === true &&
        client[cap] === true &&
        (cap !== DEFERRED || projected[CREATE] === true) &&
        (!projectCapability(cap) || (projected[DEFERRED] === true &&
          isLocal(client) && !external && !client.nativeRemoteSourceOwner?.pairedDevice)) &&
        (cap !== OVERVIEW || [LIFECYCLE, RUN_V2].every(
          name => projected[name] === true && client[name] === true
        )) &&
        (cap !== RUN_REVISION || (projected[RUN_V2] === true && client[RUN_V2] === true)) &&
        (cap !== LAYOUT || [RUN_V2, VERIFY_RUN].every(
          name => projected[name] === true && client[name] === true
        )) &&
        (cap !== VERIFY_RUN || (projected[RUN_V2] === true && client[RUN_V2] === true)) &&
        (cap !== REPORT_POLICY || (isLocal(client) && !client.nativeRemoteSourceOwner?.pairedDevice &&
          [RECOVERY, DEFERRED].every(name => projected[name] === true && client[name] === true))) &&
        (cap !== RECOVERY || (!external && [RUN, REVIEW].every(
          (key) => projected[key] === true && client[key] === true))) &&
        (cap !== NOTEBOOK || (projected[LIBRARY] === true && projected[DEFERRED] === true)) &&
        (cap !== CREATE || (isLocal(client) && !external &&
          [PREPARE, PLAN, RUN, REVIEW].every(key => client[key] === true && projected[key] === true) &&
          !client.nativeRemoteSourceOwner?.pairedDevice)) &&
        (cap !== CAPACITY || (!external && isLocal(client))) &&
        (cap !== RETENTION || projected[INTEGRATION] === true) &&
        ((cap !== SITE && !integrationCapability(cap)) ||
          (!external &&
            isLocal(client) &&
            projected[RUN] === true &&
            projected[REVIEW] === true)) &&
        (cap !== COMPLETE ||
          (projected[RUN] === true && projected[REVIEW] === true)) &&
        (cap !== POLICY || projected[PLAN] === true) &&
        (cap !== SUGGEST ||
          (!external && projected[PLAN] === true && projected[RUN] === true)) &&
        (cap !== KNOWLEDGE || projected[REVIEW] === true) &&
        (cap !== FEEDBACK ||
          ([PLAN, POLICY, RUN, REVIEW].every(
            (key) => projected[key] === true,
          ) &&
            !external &&
            isLocal(client) &&
            !client.nativeRemoteSourceOwner?.pairedDevice)) &&
        (cap !== LIBRARY ||
          (projected[KNOWLEDGE] === true &&
            !external &&
            isLocal(client) &&
            !client.nativeRemoteSourceOwner?.pairedDevice)) &&
        ((cap !== PREPARE && !EXECUTORS.includes(cap)) ||
          projected[RUN] === true);
  }
  negotiated.set(client, new Set(extensions.filter((key) => projected[key] === true)));
  if (projected[INTEGRATION] === true) integrationReaders.add(client);
  else integrationReaders.delete(client);
  if (projected[CAPACITY] === true) capacityReaders.add(client);
  if (projected[NOTEBOOK] === true) notebookReaders.add(client);
  else notebookReaders.delete(client);
  if (projected[LIBRARY] === true) libraryReaders.add(client);
  else libraryReaders.delete(client);
  if (projected[FEEDBACK] === true) feedbackReaders.add(client);
  else feedbackReaders.delete(client);
  if (projected[CAPACITY] !== true) capacityReaders.delete(client);
  if (projected[RETENTION] === true) retentionReaders.add(client);
  else retentionReaders.delete(client);
  if (projected[SITE] === true) siteReaders.add(client);
  else siteReaders.delete(client);
  if (projected[EXECUTION] === true) executionReaders.add(client);
  else executionReaders.delete(client);
  projectDeviceReview(client, projected, authorized);
}

export function admitTeamRequest(
  client,
  message,
  backend,
  owners,
  authorized,
  temporary,
) {
  const { method, params } = message;
  const cap = methods.get(method);
  if (
    !cap ||
    client?.channel !== "runtime" ||
    !client.initialized ||
    client[READ] !== true ||
    backend?.[READ] !== true ||
    client[cap] !== true ||
    backend[cap] !== true
  )
    return { code: -32601, message: "Team work method unavailable" };
  if (
    (cap === SITE || integrationCapability(cap)) &&
    (!(cap === SITE ? siteReaders : integrationReaders).has(client) ||
      (cap === RETENTION &&
        (!retentionReaders.has(client) ||
          client[INTEGRATION] !== true ||
          backend[INTEGRATION] !== true)) ||
      !isLocal(client) ||
      owners.get(params?.threadId) !== client ||
      client[RUN] !== true ||
      backend[RUN] !== true ||
      client[REVIEW] !== true ||
      backend[REVIEW] !== true ||
      EXECUTORS.some((k) => backend[k] === true))
  )
    return { code: -32601, message: "Local worksite unavailable" };
  if (((method === "team/run/start" && params?.revisionGuard != null) ||
       (method === "team/run/control" && params?.expectedRunRevision != null)) &&
      (!enabled(client, RUN_REVISION) || backend[RUN_REVISION] !== true))
    return { code: -32601, message: "Workspace control revision unavailable" };
  // Admission must support the same checks as a later scoped resume.
  const scoped = (method === "team/run/control" && params?.action === "resume_scoped") ||
    (method === "team/run/start" && params?.layout != null);
  if (method === "team/run/control" && params?.layout != null &&
      (params.action !== "resume_scoped" || !params.expectedRunRevision ||
       !enabled(client, RUN_REVISION) || backend[RUN_REVISION] !== true))
    return { code: -32601, message: "Workspace revision unavailable" };
  if (scoped && [LAYOUT, VERIFY_RUN].some(name => !enabled(client, name) || backend[name] !== true))
    return { code: -32601, message: "Workspace layout unavailable" };
  if (["team/run/apply", "team/run/reconcile"].includes(method) && owners.get(params?.threadId) !== client)
    return { code: -32023, message: "Persistent team work owner required" };
  if (method === 'team/run/control' && params?.action === 'resume_verified' &&
      (!enabled(client, VERIFY_RUN) || backend[VERIFY_RUN] !== true))
    return {code:-32601,message:'Team verification unavailable'};
  if (method === 'team/run/start' && params?.verification != null) {
    if (!enabled(client, VERIFY_RUN) || backend[VERIFY_RUN] !== true)
      return {code:-32601,message:'Team verification unavailable'};
    const rules=params.verification;
    if (!Array.isArray(rules) || rules.length<1 || rules.length>32 ||
      !rules.every(v=>isContract("TeamWorkspaceRule",v) && id(v.nodeId) && (v.file || v.command)
        && (v.file==null || Buffer.byteLength(v.file)<=1024)
        && (v.command==null || Buffer.byteLength(v.command)<=512)) ||
      new Set(rules.map(v=>v.nodeId)).size!==rules.length)
      return {code:-32602,message:'Invalid team verification'};
  }
  if ((cap === ARTIFACT || projectCapability(cap)) && !enabled(client, cap))
    return { code: -32601, message: "Team work method unavailable" };
  if (projectCapability(cap) &&
      (!isLocal(client) || client.nativeRemoteSourceOwner?.pairedDevice ||
        ![CREATE, DEFERRED].every(key => client[key] === true && backend[key] === true)))
    return { code: -32601, message: "Local team project unavailable" };
  if (!authorized)
    return { code: -32001, message: "Target authorization unavailable" };
  if (
    Array.isArray(params?.nodes) &&
    params.nodes.some((n) => n?.expert != null || n?.priority != null) &&
    (client[POLICY] !== true ||
      backend[POLICY] !== true ||
      client[PLAN] !== true ||
      backend[PLAN] !== true ||
      (params.nodes.some((n) => n?.expert != null) &&
        EXECUTORS.some((name) => backend[name] === true)))
  )
    return { code: -32601, message: "Team work policy was not negotiated" };
  if (
    method === "team/review/record" &&
    params?.action === "approve_and_complete" &&
    ![READ, RUN, REVIEW, COMPLETE].every(
      (key) => client[key] === true && backend[key] === true,
    )
  )
    return { code: -32601, message: "Work completion unavailable" };
  if (cap === EXECUTOR && owners.get(params?.threadId) !== client)
    return { code: -32601, message: "Original project owner is required" };
  if (
    cap === FEEDBACK &&
    (!feedbackReaders.has(client) ||
      !isLocal(client) ||
      ![PLAN, POLICY, RUN, REVIEW].every(
        (key) => backend[key] === true && client[key] === true,
      ) ||
      owners.get(params?.threadId) !== client ||
      client.nativeRemoteSourceOwner?.pairedDevice)
  )
    return { code: -32601, message: "Original project required" };
  if (
    cap === NOTEBOOK && (!notebookReaders.has(client) ||
      ![LIBRARY, DEFERRED].every(key => client[key] === true && backend[key] === true))
  ) return { code: -32601, message: "Project notebook unavailable" };
  if (
    (cap === LIBRARY || cap === NOTEBOOK) &&
    (!isLocal(client) ||
      !libraryReaders.has(client) ||
      backend[KNOWLEDGE] !== true ||
      client[KNOWLEDGE] !== true ||
      owners.get(params?.threadId) !== client ||
      client.nativeRemoteSourceOwner?.pairedDevice)
  )
    return { code: -32601, message: "Original project required" };
  if (
    cap === CAPACITY &&
    (!isLocal(client) ||
      !capacityReaders.has(client) ||
      owners.get(params?.threadId) !== client)
  )
    return { code: -32601, message: "Capacity view unavailable" };
  if (cap === CREATE && (!isLocal(client) || client.nativeRemoteSourceOwner?.pairedDevice ||
      EXECUTORS.some(key => backend[key] === true) ||
      ![PREPARE, PLAN, RUN, REVIEW].every(key => client[key] === true && backend[key] === true)))
    return { code: -32601, message: "Team project creation unavailable" };
  if (!requestValid(method, params))
    return { code: -32602, message: "Invalid team work request" };
  if (method === "team/plan/save" && params.nodes.some(node =>
      node.scopeRef === "prepare" && node.sourceThreadId === "slot-" + node.nodeId) &&
      (!isLocal(client) || client.nativeRemoteSourceOwner?.pairedDevice ||
       ![CREATE, DEFERRED].every(key => backend[key] === true && client[key] === true)))
    return { code: -32601, message: "Deferred team members unavailable" };
  if (
    method === suggestion &&
    (EXECUTORS.some((name) => backend[name] === true) ||
      ![RUN, PLAN].every(
        (name) => client[name] === true && backend[name] === true,
      ))
  )
    return { code: -32601, message: "Native team suggestion is unavailable" };
  const launches =
    method === "team/start" ||
    method === "team/retry" ||
    (method === "team/control" && params.action === "resume");
  if (
    launches &&
    (backend[EXECUTOR] === true ||
      EXECUTORS.some((k) => backend[k] === true)) &&
    (client[EXECUTOR] !== true || backend[EXECUTOR] !== true)
  )
    return {
      code: -32601,
      message: "Team executor preview was not negotiated",
    };
  if (params.reportRecovery != null &&
      (!launches || !enabled(client, RECOVERY) || backend[RECOVERY] !== true))
    return { code: -32601, message: "Team report recovery unavailable" };
  if (params.reportBasis != null && (method !== "team/control" || params.action !== "pause" ||
      !enabled(client, REPORT_POLICY) || backend[REPORT_POLICY] !== true ||
      !params.workId.startsWith("team-project-") || !/^[a-f0-9]{64}$/.test(params.reportBasis)))
    return { code: -32601, message: "Report pause unavailable" };
  if (params.strict != null && cap === RUN &&
      (!launches || params.reportRecovery !== true || !enabled(client, REPORT_POLICY) ||
       backend[REPORT_POLICY] !== true || !params.workId.startsWith("team-project-")))
    return { code: -32601, message: "Report policy unavailable" };
  const needsPreview = launches && backend[EXECUTOR] === true;
  if (
    needsPreview
      ? typeof params.executorToken !== "string" ||
        !/^[a-f0-9]{64}$/.test(params.executorToken)
      : params.executorToken != null
  )
    return { code: -32602, message: "Invalid executor confirmation" };
  if (
    launches &&
    EXECUTORS.some((name) => backend[name] === true && client[name] !== true)
  )
    return { code: -32601, message: "Team executor was not negotiated" };
  if (
    (cap === KNOWLEDGE &&
      (client[REVIEW] !== true || backend[REVIEW] !== true)) ||
    (params.nodes?.some((n) => n.scopeRef === "prepare") &&
      (client[PREPARE] !== true ||
        backend[PREPARE] !== true ||
        client[RUN] !== true ||
        backend[RUN] !== true))
  )
    return { code: -32601, message: "Team work feature unavailable" };
  if (
    temporary(params.threadId) ||
    (method === "team/project/overview" && params.projects.some(row => temporary(row.threadId))) ||
    params.nodes?.some((n) => temporary(n.sourceThreadId)) ||
    ((writes.has(method) || method === suggestion) &&
      owners.get(params.threadId) !== client)
  )
    return { code: -32023, message: "Persistent team work owner required" };
  if (
    (writes.has(method) || method === suggestion) &&
    !deviceWriteAllowed(client, message)
  )
    return {
      code: -32602,
      message: "Fresh confirmation required for the original result",
    };
  return null;
}

function validGraph(g, p, temporary) {
  if (
    !isContract("TeamGraph", g) ||
    !fields(g, [
      ...reference,
      "graphRevision",
      "title",
      "state",
      "nodes",
      "attempts",
      "resultId",
      "stopRequested",
      "strict",
    ]) ||
    (g.stopRequested !== undefined && (g.stopRequested !== true ||
      !["stopped", "needs_reconciliation"].includes(g.state))) ||
    g.threadId !== p.threadId ||
    g.workId !== p.workId ||
    !id(g.graphId) ||
    (p.graphId != null && p.graphId !== g.graphId) ||
    !revision(g.graphRevision) ||
    !atom(g.title, 1024) ||
    !atom(g.state) ||
    (g.resultId != null && !atom(g.resultId)) ||
    !nodes(g.nodes) ||
    g.nodes.some((n) => temporary(n.sourceThreadId)) ||
    !Array.isArray(g.attempts) ||
    g.attempts.length > 96
  )
    return false;
  const ids = new Set(g.nodes.map((n) => n.nodeId));
  return (
    g.nodes.every((n) => n.dependsOn.every((dep) => ids.has(dep))) &&
    g.attempts.every(
      (a) =>
        fields(a, [
          "nodeId",
          "attemptId",
          "generation",
          "state",
          "execution",
          "uncertainty",
          "reportFailure",
        ]) &&
        validExecutionObservation(a) &&
        ids.has(a.nodeId) &&
        atom(a.attemptId) &&
        revision(a.generation) &&
        atom(a.state),
    )
  );
}

function resultValid(method, p, r, temporary) {
  if (method === "team/artifact/read")
    return validGraph(r?.graph, p, temporary) &&
      validArtifactResponse(p, r, (bytes) => createHash("sha256").update(bytes).digest("hex"));
  if (method === "team/project/overview") {
    if (!isContract("TeamProjectOverviewPage", r) || r.items.length > p.projects.length) return false;
    const requested = new Map(p.projects.map(item => [item.workId, item.threadId]));
    return r.items.every(row => requested.get(row.workId) === row.threadId &&
      requested.delete(row.workId) && !temporary(row.threadId) &&
      (row.run == null || (id(row.run.graphId) && revision(row.run.graphRevision) && id(row.run.runId) &&
        ["running", "stopping", "paused", "unknown"].includes(row.run.state))) &&
      ["draft", "workspace", "report", "mixed"].includes(row.mode) &&
      [row.completed, row.running, row.total, row.attention].every(n => Number.isSafeInteger(n) && n >= 0) &&
      row.completed + row.running <= row.total && row.total <= 320 &&
      (row.updatedAtMs == null || Number.isSafeInteger(row.updatedAtMs)));
  }
  if (method === "team/project/listArchived")
    return isContract("TeamProjectArchivePage", r) &&
      [r.archivedWorkIds, r.restrictedWorkIds].every((ids) =>
        ids.length <= 4096 && ids.every((work) => id(work) && work.startsWith("team-project-")) &&
        new Set(ids).size === ids.length);
  if (method === "team/project/archive")
    return isContract("TeamProjectArchiveResult", r) &&
      r.threadId === p.threadId && r.workId === p.workId && r.archived === p.archived;
  if (method==="team/run/preview")
    return isContract("TeamWorkspacePreview",r) && r.graphId===p.graphId && revision(r.graphRevision);
  if (["team/run/diff","team/run/apply","team/run/reconcile"].includes(method))
    return isContract("TeamWorkspaceChanges",r) && r.graphId===p.graphId && r.graphRevision===p.graphRevision &&
      r.runId===p.runId && r.nodeId===p.nodeId && r.files.length<=128 && Buffer.byteLength(r.patch)<=393216 &&
      /^[0-9a-f]{64}$/.test(r.digest) && (method==="team/run/diff"||r.digest===p.digest);
  if (methods.get(method) === RUN_V2)
    return isContract("TeamWorkspaceStatus", r) &&
      r.graphId === p.graphId && revision(r.graphRevision) &&
      (r.runRevision == null || (!!r.runId && /^[a-f0-9]{64}$/.test(r.runRevision))) &&
      (r.runId == null ? !writes.has(method) : id(r.runId)) &&
      (method !== "team/run/control" || r.runId === p.runId) &&
      id(r.state) && r.members.length <= 32 &&
      new Set(r.members.map(m => m.nodeId)).size === r.members.length &&
      r.members.every(m => id(m.nodeId) && id(m.state) && m.interaction == null &&
        (m.threadId == null || (id(m.threadId) && !temporary(m.threadId))) &&
        (m.turnId == null || id(m.turnId)));
  if (method === "team/work/create")
    return fields(r, root) && isContract("TeamRoot", r) &&
      r.threadId === p.threadId && r.workId === p.workId;
  if (methods.get(method) === NOTEBOOK) {
    return isContract("TeamNotebookPage", r) && r.graphId === p.graphId &&
      r.graphRevision === p.graphRevision && (r.requestId ?? null) === (p.requestId ?? null) &&
      Number.isSafeInteger(r.revision) && r.revision >= 0 && (!writes.has(method) || r.revision > p.revision) &&
      r.notes.length <= 128 && new Set(r.notes.map(note => note.id)).size === r.notes.length &&
      r.notes.every(note => id(note.id) && atom(note.title) && Buffer.byteLength(note.body) <= 32768 &&
        (note.authorNodeId == null || id(note.authorNodeId)) && revision(note.createdAtMs));
  }
  if (method === suggestion) return validTeamSuggestion(p.nodes, r);
  if (method === "team/list")
    return (
      fields(r, ["graphs"]) &&
      Array.isArray(r.graphs) &&
      r.graphs.length <= 10 &&
      r.graphs.every((g) => validGraph(g, p, temporary)) &&
      new Set(r.graphs.map((g) => g.graphId)).size === r.graphs.length
    );
  if (method === "team/plan/validate") {
    if (
      !fields(r, ["valid", "order"]) ||
      r.valid !== true ||
      !Array.isArray(r.order) ||
      r.order.length !== p.nodes.length
    )
      return false;
    const byId = new Map(p.nodes.map((n) => [n.nodeId, n]));
    const seen = new Set();
    for (const key of r.order) {
      if (
        seen.has(key) ||
        !byId.get(key)?.dependsOn.every((dep) => seen.has(dep))
      )
        return false;
      seen.add(key);
    }
    return true;
  }
  // Loss of a source must not prevent the owner from stopping or revoking.
  // A bare receipt proves acceptance only, never a terminal graph transition.
  if (
    ((method === "team/control" && p.action === "stop") ||
      (method === "team/knowledge/set" && p.action === "revoke")) &&
    fields(r, ["operation"])
  ) {
    const op = r.operation;
    return (
      isContract("TeamOperation", op) &&
      fields(op, ["method", "requestId", "graphId", "state"]) &&
      op.graphId === p.graphId &&
      op.method === method &&
      op.requestId === p.requestId &&
      op.state === "accepted"
    );
  }
  if (
    method === "team/executor/read" &&
    !validExecutorPreview(r?.graph, r?.executor)
  )
    return false;
  if (method === "team/site/read" && !validSiteResponse(p, r?.graph, r?.site))
    return false;
  const terminal =
    method === "team/site/take" &&
    (Object.hasOwn(r, "session_id") || Object.hasOwn(r, "testPort"));
  if (terminal && !validTerminalClaim(p, r)) return false;
  const lookup = method === "team/operation/read";
  const names = integrationCapability(methods.get(method))
    ? method === "team/integration/read"
      ? ["graph", "operation", "history", "worktrees", "retention"]
      : ["graph", "operation", "candidate", "retention"]
    : method === "team/feedback/read"
      ? ["graph", "operation", "feedback"]
      : method === "team/library/read"
        ? ["graph", "operation", "library"]
        : method === "team/capacity/read"
          ? ["graph", "operation", "capacity"]
          : method === "team/executor/read"
            ? ["graph", "operation", "executor"]
            : method === "team/site/read"
              ? ["graph", "operation", "site"]
              : terminal
                ? ["graph", "operation", "session_id", "testPort"]
                : lookup
                  ? ["operation"]
                  : readsTeamReports(method)
                    ? ["graph", "operation", "outputs"]
                    : ["graph", "operation"];
  const target =
    method === "team/feedback/assign" ? { ...p, graphId: null } : p;
  if (!fields(r, names) || (!lookup && !validGraph(r.graph, target, temporary)))
    return false;
  if (
    methods.get(method) === FEEDBACK &&
    !validFeedbackResponse(method, p, r.graph, r.feedback)
  )
    return false;
  if (
    method === "team/library/read" &&
    !validLibraryResponse(p, r.graph, r.library)
  )
    return false;
  if (
    method === "team/capacity/read" &&
    !validTeamCapacity(r.graph, r.capacity)
  )
    return false;
  if (
    integrationCapability(methods.get(method)) &&
    !validIntegrationResponse(method, p, r)
  )
    return false;
  if (Object.hasOwn(r, "outputs")) {
    if (method === "team/knowledge/read" && r.graph.state !== "completed")
      return false;
    if (!Array.isArray(r.outputs) || r.outputs.length > r.graph.nodes.length)
      return false;
    if (
      r.outputs.length &&
      (!["waiting_review", "completed"].includes(r.graph.state) ||
        !r.graph.resultId)
    )
      return false;
    const current = new Map();
    for (const a of r.graph.attempts)
      if (
        !current.has(a.nodeId) ||
        current.get(a.nodeId).generation < a.generation
      )
        current.set(a.nodeId, a);
    for (const row of r.outputs) {
      if (
        !fields(row, ["nodeId", "attemptId", "text"]) ||
        !id(row.nodeId) ||
        !id(row.attemptId) ||
        !["reported", "verified"].includes(current.get(row.nodeId)?.state) ||
        current.get(row.nodeId)?.attemptId !== row.attemptId ||
        typeof row.text !== "string" ||
        Buffer.byteLength(row.text) > TEAM_OUTPUT_MAX_BYTES
      )
        return false;
      current.delete(row.nodeId);
    }
  }
  const op = r.operation;
  if (op == null) return !writes.has(method);
  if (
    !isContract("TeamOperation", op) ||
    !fields(op, ["method", "requestId", "graphId", "state"]) ||
    !atom(op.requestId) ||
    !atom(op.state) ||
    !id(op.graphId) ||
    !writes.has(op.method) ||
    (!lookup && op.graphId !== r.graph.graphId)
  )
    return false;
  return (
    (!lookup && !writes.has(method)) ||
    (op.requestId === p.requestId && op.method === (lookup ? p.method : method))
  );
}

function projectExecution(result, client) {
  if (result.runRevision != null && !enabled(client, RUN_REVISION)) {
    result = { ...result };
    delete result.runRevision;
    delete result.recoveryRequired;
  }
  if (result.layout && !enabled(client, LAYOUT)) {
    result={...result,canStart:false};
    delete result.layout;
  }
  if (Array.isArray(result.members) && result.members.some(m=>m.verification!=null) && !enabled(client,VERIFY_RUN)) {
    result={...result,canStart:false,members:result.members.map(m=>{
      const member={...m};
      delete member.verification;
      return member;
    })};
  }
  if (
    result.retention &&
    (client?.[RETENTION] !== true || !retentionReaders.has(client))
  ) {
    result = { ...result };
    delete result.retention;
  }
  const execution = client?.[EXECUTION] === true && executionReaders.has(client);
  const recovery = enabled(client, RECOVERY);
  const reportPolicy = enabled(client, REPORT_POLICY);
  if (execution && recovery && reportPolicy) return result;
  const strip = (graph) => {
    const copy = { ...graph, attempts: graph.attempts.map((row) => {
      const attempt = { ...row };
      if (!execution) {
        delete attempt.execution;
        delete attempt.uncertainty;
      }
      if (!recovery) delete attempt.reportFailure;
      return attempt;
    }) };
    if (!recovery) delete copy.stopRequested;
    if (!reportPolicy) delete copy.strict;
    return copy;
  };
  if (result.graph) {
    const graph = strip(result.graph);
    const projected = { ...result, graph };
    if (result.capacity && !recovery) {
      const verified = new Set(graph.attempts.filter(a => a.state === "verified").map(a => a.attemptId));
      projected.capacity = { ...result.capacity, meters: result.capacity.meters.filter(m => verified.has(m.attemptId)) };
    }
    return projected;
  }
  if (result.graphs) return { ...result, graphs: result.graphs.map(strip) };
  return result;
}

export function projectTeamResponse(
  message,
  pending,
  owners,
  authorized,
  temporary,
) {
  const { method, params: p, client } = pending;
  const base = { jsonrpc: "2.0", id: message.id, collectionScope: "team" };
  const mutation = writes.has(method);
  if (
    authorized &&
    !pending.siteOwnerConflict &&
    (!pending.teamViewerCurrent || pending.teamViewerCurrent()) &&
    (methods.get(method) !== LAYOUT || owners.get(p.threadId) === client || (!mutation && !!pending.teamViewerCurrent)) &&
    (methods.get(method) !== ARTIFACT || enabled(client, ARTIFACT)) &&
    (!projectCapability(methods.get(method)) ||
      (enabled(client, methods.get(method)) && isLocal(client) &&
        client[DEFERRED] === true && !client.nativeRemoteSourceOwner?.pairedDevice)) &&
    (methods.get(method) !== FEEDBACK ||
      (client[FEEDBACK] === true &&
        feedbackReaders.has(client) &&
        isLocal(client) &&
        owners.get(p.threadId) === client &&
        !client.nativeRemoteSourceOwner?.pairedDevice)) &&
    (methods.get(method) !== NOTEBOOK ||
      (client[NOTEBOOK] === true && notebookReaders.has(client) && client[DEFERRED] === true)) &&
    (![LIBRARY, NOTEBOOK].includes(methods.get(method)) ||
      (client[LIBRARY] === true &&
        isLocal(client) &&
        libraryReaders.has(client) &&
        owners.get(p.threadId) === client &&
        !client.nativeRemoteSourceOwner?.pairedDevice)) &&
    (method !== "team/capacity/read" ||
      (client[CAPACITY] === true &&
        isLocal(client) &&
        capacityReaders.has(client) &&
        owners.get(p.threadId) === client)) &&
    (method !== "team/executor/read" ||
      (client[EXECUTOR] === true && owners.get(p.threadId) === client)) &&
    (methods.get(method) !== RETENTION ||
      (retentionReaders.has(client) && client[RETENTION] === true)) &&
    (!integrationCapability(methods.get(method)) ||
      (integrationReaders.has(client) &&
        client[INTEGRATION] === true &&
        isLocal(client) &&
        owners.get(p.threadId) === client)) &&
    (methods.get(method) !== SITE ||
      (siteReaders.has(client) &&
        isLocal(client) &&
        owners.get(p.threadId) === client)) &&
    !temporary(p.threadId) &&
    !p.nodes?.some((n) => temporary(n.sourceThreadId)) &&
    ((!mutation && method !== suggestion) || owners.get(p.threadId) === client)
  ) {
    // Only pre-commit refusal codes. Never forward arbitrary upstream text.
    if (
      method === suggestion && message.error?.code === -32602 &&
      ["suggestion_already_requested", "team_suggestion_limit"].includes(message.error.message)
    )
      return { ...base, error: { code: -32602, message: message.error.message } };
    if (
      message.error?.code === -32602 &&
      [
        "stale_draft",
        "stale_revision",
        "team_expert_unavailable",
        "team_completion_blocked",
        "team_independent_review_required",
        "team_executor_changed",
        "team_capacity_invalid",
        "team_capacity_changed",
        "team_capacity_unavailable",
        "team_library_unavailable",
        "team_notebook_stale",
        "team_notebook_conflict",
        "team_notebook_invalid",
        "team_notebook_full",
        "team_note_missing",
        "team_feedback_unavailable",
        "feedback_reviewer_required",
        "feedback_signature_invalid",
        "feedback_stale",
        "team_budget_exhausted",
        "team_integration_stale",
        "team_integration_blocked",
        "team_integration_unavailable",
        "team_integration_uncommitted",
        "team_site_changed",
        "team_site_held",
        "team_site_busy",
        "team_site_unavailable",
      ].includes(message.error.message)
    )
      return {
        ...base,
        error: { code: -32602, message: message.error.message },
      };
    if (message.error && [-32600, -32601, -32602].includes(message.error.code))
      return {
        ...base,
        error: {
          code: message.error.code,
          message: "Team work request rejected",
        },
      };
    if (!message.error && resultValid(method, p, message.result, temporary)) {
      rememberDeviceReview(client, method, message.result);
      const result=projectExecution(message.result, client);
      // A joined viewer may inspect the original patch but never offer application.
      if (method === "team/run/diff" && owners.get(p.threadId) !== client && ["ready","matches","unchanged","unconfirmed"].includes(result.state))
        return { ...base,result:{...result,state:"viewer"} };
      return { ...base, result };
    }
  }
  return {
    ...base,
    error: mutation
      ? {
          code: -32034,
          message:
            "Unknown team work outcome. Check the original request receipt.",
        }
      : { code: -32603, message: "Team work response could not be verified" },
  };
}
