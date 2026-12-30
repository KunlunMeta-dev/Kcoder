// For display only. Keep the stored ID for authorization, grouping and replay.
const builtins = new Map<string, string>([
  ['read', 'Read'],
  ['write', 'Write'],
  ['edit', 'Edit'],
  ['bash', 'Bash'],
  ['grep', 'Grep'],
  ['glob', 'Glob'],
  ['skill', 'Skill'],
  ['tool_search', 'ToolSearch'],
  ['cron_create', 'CronCreate'],
  ['cron_delete', 'CronDelete'],
  ['cron_list', 'CronList'],
  ['apply_patch', 'ApplyPatch'],
  ['close_agent', 'CloseAgent'],
  ['create_goal', 'CreateGoal'],
  ['evolution_note', 'EvolutionNote'],
  ['evolution_propose_skill', 'EvolutionProposeSkill'],
  ['evolution_review_finding', 'EvolutionReviewFinding'],
  ['evolution_write_proposal', 'EvolutionWriteProposal'],
  ['get_goal', 'GetGoal'],
  ['local_knowledge_search', 'LocalKnowledgeSearch'],
  ['memory_get', 'MemoryGet'],
  ['memory_search', 'MemorySearch'],
  ['remember', 'Remember'],
  ['review', 'Review'],
  ['show_widget', 'ShowWidget'],
  ['skill_curator', 'SkillCurator'],
  ['skill_guard', 'SkillGuard'],
  ['skill_hub', 'SkillHub'],
  ['skill_manage', 'SkillManage'],
  ['tool_execute', 'ToolExecute'],
  ['update_goal', 'UpdateGoal'],
  ['wait', 'Wait'],
  ['spawn_agent', 'Agent'],
  ['explore_agent', 'Agent'],
  // Older transcripts used underscored web tool IDs.
  ['web_search', 'WebSearch'],
  ['web_fetch', 'WebFetch'],
  ['web_browser', 'WebBrowser'],
])

function agentRole(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const fields = input as Record<string, unknown>
  const raw = fields.subagent_type ?? fields.agent_type
  if (typeof raw !== 'string') return
  const role = raw.trim().toLowerCase()
  switch (role) {
    case 'general':
    case 'general_purpose':
    case 'general-purpose':
      return 'general-purpose'
    case 'explore':
    case 'plan':
    case 'review':
    case 'verifier':
      return role
  }
}

export function toolActivityName(name: string, input?: unknown): string {
  const label = builtins.get(name) ?? name
  if (label !== 'Agent') return label
  const role = name === 'explore_agent' ? 'explore' : agentRole(input)
  return role ? `Agent · ${role}` : label
}
