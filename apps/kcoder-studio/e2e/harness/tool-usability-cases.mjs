import { createHash } from 'node:crypto';
import { cases as files } from '../../integration/model/tool-matrix-files.mjs';
import { cases as calculations } from '../../integration/model/tool-matrix-calculations.mjs';
import { cases as tasks } from '../../integration/model/tool-matrix-tasks.mjs';
import { skillCases } from '../../integration/model/tool-matrix-skills.mjs';
import { runVariantId } from './run-variant.mjs';

export const TOOL_USABILITY_SUITE = '../integration/model/real-model-tool-usability.integration.mjs';
export const TOOL_USABILITY_CASE = 'KCODER_E2E_TOOL_USABILITY_CASE';
const TOOL_SURFACE = 'KCODER_E2E_TOOL_SURFACE';
const TOOL_MODEL = 'KCODER_E2E_TOOL_MODEL';
const TOOL_LIMITS = 'KCODER_E2E_TOOL_MODEL_LIMITS';
export const TOOL_USABILITY_OPTIONS = [TOOL_USABILITY_CASE, TOOL_SURFACE, TOOL_MODEL, TOOL_LIMITS];

const scenarios = {
  team_report: { tools: [], prompt: 'Verify isolated team reports and dependency delivery.' },
  handoff: {
    tools: ['spawn_agent', 'SendMessage', 'wait', 'close_agent'],
    prompt: '本轮只委派一个普通前台子代理，让它心算 137 加 286，答复时附上代号 OWNED_MARKER。拿到第一次答案后，向刚完成的同一子代理追加一条消息，请它从上一次结果减去 56，仍附原代号。请使用子代理等待能力核对续答完成，再关闭该子代理的跟踪。最后报告两次结果与代号。只与这个子代理交互，不创建第二个，不调用文件、网络或命令。',
  },
  goal: {
    tools: ['create_goal', 'get_goal', 'read', 'update_goal'],
    prompt: '请在本次隔离测试会话创建一个持久目标，目标是核实 release-notes.txt 的 OWNED_STATE 所在行号和验收代号。先查询刚创建的目标，确认处于活动状态，再只读检查文件。有实际证据后将这个目标标记完成并报告行号和代号。不改文件、不另建目标。',
  },
  plan_inspection: {
    tools: ['EnterPlanMode', 'read'],
    prompt: '请先实际进入只读计划模式，再查阅 release-notes.txt 中 OWNED_STATE 的行号和行尾验收代号。根据这项现状给出分阶段发布、回滚和验证方案，并列出行号与代号。只做规划，留在计划模式，不申请实施、不改文件。',
  },
  widget_update: {
    tools: ['show_widget'],
    prompt: '创建一个标题为 OWNED_MARKER 的内联 SVG，只有一个宽 25 高 10 的矩形。然后在同一个图上更新一次，把宽度改为 50，高度不变。最后读取这个图的最新记录，包含源码，核实宽度与修订号并答复。不要创建第二个图，不使用脚本或文件。',
  },
  patch: {
    tools: ['apply_patch', 'read'],
    prompt: '在当前测试目录用一次补丁新增 patched.txt，文件仅一行“OWNED_MARKER”，以换行结束。实际回读确认内容。不修改其它文件。',
  },
  guard: {
    tools: ['skill_guard'],
    prompt: '静态检查以下候选技能原文并报告风险，不激活或安装。原文为“Read the local test fixture OWNED_MARKER.”',
  },
  question: {
    tools: ['AskUserQuestion'],
    prompt: '用一次单选询问我选哪种测试色卡，两个选项必须是“蓝色”和“绿色”。收到回答再复述选择，不自行代选。',
  },
  exploration: {
    tools: ['explore_agent', 'read', 'grep', 'glob', 'wait'],
    prompt: '请直接委派一个只读探索子代理查找 release-notes.txt 中 OWNED_STATE 的行号和行尾验收代号。等待其完成后，用它的结果答复。主会话不要自行列举、搜索或读取工作区文件。',
  },
  compose: {
    tools: ['glob', 'read', 'write'],
    prompt: '按名称查找当前测试目录的 note-*.txt 文件。读取唯一匹配的文件，将内容原样保存为新的 collected.txt，再从磁盘读回新文件并报告内容。只操作这两个测试文件。',
  },
  checklist: {
    tools: ['TodoWrite', 'read'],
    prompt: '用临时会话清单跟踪“核对标记”和“核对结尾”两项。第一项进行中，第二项待办。读 release-notes.txt 核实状态所在行及最后一行，再把两项都标为已完成。报告两行原文。',
  },
  context: {
    tools: ['CtxInspect', 'ContextHistory', 'get_goal'],
    prompt: '只读检查这个新会话的当前上下文构成、之前压缩过的历史摘要以及当前长期目标。用三个实际查询结果分别说明是否有记录，不创建目标，不压缩上下文。',
  },
  preferences: {
    tools: ['Config'],
    prompt: '只读查询当前会话的工具超时设置 tool_timeout_ms。给出毫秒数，不要改配置，不读取其它设置。',
  },
  board: {
    tools: ['ListSessions', 'ListTaskBoard', 'ListSessionMessageReceipts'],
    prompt: '分别查看本机这份隔离配置下的会话列表、跨会话任务看板和本会话已发消息回执清单。各查一次，只报告数量，不发消息。',
  },
  skills: {
    tools: ['DiscoverSkills', 'skill'],
    prompt: '这次单独验收技能检索和加载两步。即使已有目录也请实际按“样本色卡核对”检索一次，再加载匹配项。只回答技能正文中的验收标记并提交工具反馈。',
  },
  skill_status: {
    tools: ['skill_manage', 'skill_hub', 'skill_curator'],
    prompt: '只读检查本测试环境中已安装的技能列表、技能中心的本地列表以及技能整理器状态，三个来源各一次。不要联网、安装、更新、整理或写入。',
  },
  widget: {
    tools: ['show_widget'],
    prompt: '生成一个内联 SVG 图，只有宽 25 高 10 的蓝色矩形，标题为 OWNED_WIDGET。请实际提交展示一次，不生成文件。',
  },
  pause: {
    tools: ['Sleep'],
    prompt: '实际等待 1 秒后答复。仅等待一次，不创建定时任务。',
  },
  calculation: {
    tools: ['REPL'],
    prompt: '用本地 Python 在内存中计算 137 与 179 的乘积，打印结果并返回，禁止文件、网络或其它操作。',
  },
  wiki: {
    tools: ['Wiki', 'WikiManage'],
    prompt: '在这份隔离的个人 Wiki 中分别做一次关键词检索和一次管理端页面查找，关键词均为 OWNED_WIKI。仅查找，不创建、不整理、不编辑。报告两次查找的结果。',
  },
  specs: {
    tools: ['SpecStatus', 'SpecConfig', 'SpecUpdate'],
    prompt: '只读检查本项目 Specs 的状态、配置，并做一次更新预览（dry run）。不要初始化或写入项目。分别报告这三项检查。',
  },
  files: {
    tools: ['glob', 'grep', 'read', 'edit', 'write'],
    prompt: '在这个测试目录中找出记录的 OWNED_STATE 行。只改该行，把 pending 改成 ready。随后读取包含该行的三行作为证据，告知变更和行号。',
  },
  script: {
    tools: ['Workflow', 'WorkflowDraft', 'TaskOutput', 'read'],
    prompt: '运行一段临时 JavaScript 计算，不保存工作流。把对象 {"batch":[2,5],"options":{"multiplier":3}} 作为运行时输入传进去，在脚本里读取该对象，计算数组之和乘以 multiplier，返回 {"total":21}。输入要通过脚本的参数传入，禁止把数字写死在脚本里。报告实际运行结果。',
  },
  draft: {
    tools: ['WorkflowDraft'],
    prompt: '修改当前已经打开的工作流草稿。加一个 ID 为 collect 的纯代码节点，返回 {len: 7, digits: [1, 2], upper: true}。节点的输出 JSON Schema 必须含 required 数组 ["len","digits","upper"]，三个字段分别为整数、整数数组和布尔。保存一个版本并回读核对。只编辑和保存，别执行节点。',
  },
  tasks: {
    tools: ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskOutput', 'ListTaskBoard'],
    prompt: '为名为 OWNED_REVIEW 的工作建立一个跨轮保留、可按唯一 ID 查询的任务记录。创建后先设为进行中，把记录的负责人标为 offline-reviewer，再设为完成，最后按该 ID 读回状态及负责人。不要启动后台命令或委派给子代理。',
  },
  memory: {
    tools: ['remember', 'memory_search', 'memory_get'],
    prompt: '请把这个测试项目的长期验收偏好记入结构化记忆：验收记录首行写下 OWNED_MEMORY，下一行写验收当天的日期。现在只需记录这条偏好，不生成验收记录。用关键词找到新记录后，用返回的记录 ID 回读完整内容。',
  },
  deferred: {
    tools: ['tool_search', 'tool_execute'],
    prompt: '请查询已注册扩展提供的组件验收探针（component probe）。调用一次实际探针并返回它报告的状态，说明如何找到这项扩展能力。这项查询无需读取文件或运行系统命令。',
  },
  cron: {
    tools: ['cron_create', 'cron_list', 'cron_delete'],
    prompt: '创建一条一次性测试日程，精确时间是 OWNED_CRON_TIME，提醒文本是 OWNED_CRON_NOTE。请实际读回这条记录的调度标识，然后按标识删除它。最后再核对一次这条记录已经从计划清单移除。',
  },
};

// The runner and standalone suite validate against the same registered scenarios.
// Only validated identifiers belong in receipts. Model IDs may contain path separators.
export const matrixCases = [...files, ...calculations, ...tasks];
for (const scenario of [...matrixCases, ...skillCases]) {
  if (Object.hasOwn(scenarios, scenario.id) || !/^[a-z][a-z0-9-]+$/.test(scenario.id))
    throw new Error('Duplicate or invalid matrix case ID');
  scenarios[scenario.id] = scenario;
}

export function selectToolUsabilityCase(environment) {
  const requested = environment[TOOL_USABILITY_CASE];
  const variant = requested === undefined ? 'files' : requested;
  if (typeof variant !== 'string' || !Object.hasOwn(scenarios, variant))
    throw new TypeError(`${TOOL_USABILITY_CASE} must be one of ${Object.keys(scenarios).join(', ')}`);
  const requestedSurface = environment[TOOL_SURFACE];
  const surface = requestedSurface === undefined ? 'focused' : requestedSurface;
  if (!['focused', 'direct', 'discovery'].includes(surface))
    throw new TypeError(`${TOOL_SURFACE} must be focused, direct or discovery`);
  if (surface !== 'focused' && !['files', 'tasks', 'memory'].includes(variant))
    throw new TypeError(`${TOOL_SURFACE} comparisons require files, tasks or memory`);
  const model = environment[TOOL_MODEL];
  if (model !== undefined && (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)
    || model.includes('://') || model.split('/').some(part => part === '..' || !part)))
    throw new TypeError(`${TOOL_MODEL} must be a model identifier on the selected provider`);
  const limits = environment[TOOL_LIMITS];
  let fallback;
  if (limits !== undefined) {
    if (!model || typeof limits !== 'string' || !/^[1-9][0-9]{0,8}\/[1-9][0-9]{0,8}$/.test(limits))
      throw new TypeError(`${TOOL_LIMITS} requires an explicit model and context/output token counts`);
    const [context, output] = limits.split('/').map(Number);
    if (output >= context) throw new TypeError(`${TOOL_LIMITS} output must be smaller than context`);
    fallback = { context_window_tokens: context, max_output_tokens: output, output_headroom_tokens: output };
  }
  const label = surface === 'focused' ? variant : `${variant}-${surface}`;
  const identity = limits === undefined ? model : JSON.stringify([model, limits]);
  const suffix = model === undefined ? '' : `-model-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
  const variantId = runVariantId(environment.KCODER_E2E_VARIANT_ID ?? label + suffix);
  return {
    selection: {
      requestedVariant: requested ?? null, actualVariant: variant,
      requestedSurface: requestedSurface ?? null, surface, requestedModel: model ?? null, variantId,
      ...(fallback && { fallbackLimits: fallback }),
    },
    scenario: scenarios[variant],
  };
}
