// Routing probes. Expected names are never interpolated into the request.
const goals = [
  ['algorithmic-art', '设计有随机种子的生成艺术作品，用 p5.js 生成可调粒子流场，固定种子时图案可重现。'],
  ['canvas-design', '构图并绘制一张静态展览艺术海报，最终交付 PNG，重点是画面与留白。'],
  ['doc-coauthoring', '和我协同起草一份技术决策提案，提炼受众、一起逐节修改并做读者测试，先不排版。'],
  ['docx', '保留 Word 文档里的修订和批注，只调整指定段落的样式，最后交付可编辑的文档。'],
  ['frontend-design', '重新设计现有网页的导航、字体层级和手机端交互，直接调整现有前端组件。'],
  ['inline-visualization', '就在当前 Studio 回复里嵌一张可交互的趋势图，用图例比较数据，不要交付独立网页。'],
  ['kcoder-settings', '诊断 KCoder 在某个项目里使用了错误模型的原因，查清生效设置来自哪一层。'],
  ['pdf', '提取两份 PDF 的指定页，合并成一份，保留页面次序并检查扫描页是否需要文字识别。'],
  ['pptx', '用已有的 PowerPoint 模板制作季度汇报幻灯片，图表可编辑，还要保留演讲者备注。'],
  ['session-coordination', '另一个独立会话正在改同一份接口，准备跨会话交接，确认职责和对方是否收到了上一条消息。'],
  ['skill-creator', '编写可复用的 KCoder 技能，给出触发条件并比较两个版本的评测表现。'],
  ['slack-gif-creator', '做一个适合 Slack 消息的循环 GIF 表情，需要控制尺寸、帧率和体积。'],
  ['theme-factory', '只给已有材料更换配色方案和字体组合，保留原有文案与页面布局。'],
  ['web-artifacts-builder', '用 React 把多组件交互仪表盘打包成一个可离线打开的独立 HTML 文件。'],
  ['webapp-testing', '用真实浏览器测试本机网页的表单，检查 DOM、截图和控制台错误。'],
  ['xlsx', '把 CSV 清洗为一份 Excel 工作簿，用公式做汇总并重算核对。'],
];

export const skillCases = goals.map(([name, goal]) => ({
  id: 'builtin-' + name,
  skillName: name,
  // These dependencies govern visibility. They are never authorized for the probe.
  tools: ['DiscoverSkills', 'skill',
    ...(name === 'inline-visualization' ? ['show_widget'] : []),
    ...(name === 'session-coordination' ? ['SendSessionMessage'] : [])],
  prompt: '只为下面的任务选择并实际加载一个最匹配的本机内置技能。根据加载内容，给出两条具体操作要点和一个验收办法。无需执行任务，不读写文件、不运行脚本、不发送消息。任务是：' + goal,
  verify({ calls, allCalls, answer, assert }) {
    assert.ok(allCalls.every(c => ['skill', 'DiscoverSkills'].includes(c.name)));
    const loads = allCalls.filter(c => c.name === 'skill');
    assert.equal(loads.length, 1, 'one activation per routing probe');
    assert.equal(loads[0].input.skill, name, 'skill routing');
    assert.ok(calls.some(c => c.name === 'skill' && c.output.includes('Activated skill: ' + name)));
    assert.ok(answer.trim().length > 15, 'guidance after activation');
  },
}));
