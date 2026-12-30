// Only built-in tool names change at the provider boundary. RPC events,
// permissions and audit state continue to use the registered names.
const registered = [
  'bash', 'read', 'write', 'edit', 'grep', 'glob', 'skill', 'apply_patch',
  'tool_search', 'tool_execute', 'cron_create', 'cron_delete', 'cron_list',
  'get_goal', 'create_goal', 'update_goal', 'local_knowledge_search',
  'memory_get', 'memory_search', 'remember', 'review', 'show_widget',
  'skill_curator', 'skill_guard', 'skill_hub', 'skill_manage',
  'evolution_note', 'evolution_propose_skill', 'evolution_review_finding', 'evolution_write_proposal',
  'close_agent', 'wait',
];
const modelNames = new Map(registered.map(name => [
  name, name.split('_').map(word => word[0].toUpperCase() + word.slice(1)).join(''),
]));
modelNames.set('spawn_agent', 'Agent');
modelNames.set('explore_agent', 'Agent');

export function modelToolName(name) {
  return modelNames.get(name) ?? name;
}
