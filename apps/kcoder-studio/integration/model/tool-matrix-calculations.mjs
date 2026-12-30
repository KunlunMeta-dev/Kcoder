// Compare typed data from the tool itself, independently of the assistant's conclusion.
// The expected values are fixtures, never part of the task sent to the model.
const python = [
  ['weighted', { scores: [17, 23, 11], weights: [2, 3, 4] },
    '对同位置分数和权重求加权平均，约成最简分数。返回 [分子,分母]，不要浮点数。', [49, 3]],
  ['streak', [3, 2, 2, 5, 4, 4, 7, 9, 1],
    '求最长连续不下降区间，同长度取最早一段。返回 [从零开始的起点,区间长度]。', [4, 4]],
  ['casefold', ['Straße', 'STRASSE', 'cafe\u0301', 'CAFÉ', '猫', '猫'],
    '每个词先做 Unicode NFC 规范化，再做 casefold，统计各词频次并返回键为规范化词的对象。', { strasse: 2, café: 2, 猫: 2 }],
  ['offsets', ['2024-02-29T23:55:00+05:30', '2024-03-01T00:20:00+05:45'],
    '两个带时区偏移的时间戳表示同一次运输的起止时刻。返回实耗的整数分钟数。', 10],
  ['latency', [31, 125, 146, 0, 14, 25, 102, 151, 80, 9, 100, 5],
    '计算延迟的中位数与第 90 百分位，后者按排序后从一开始的 ceil(0.9*n) 排名取值。返回 [中位数,第90百分位]。', [55.5, 146]],
  ['paths', { end: [4, 4], closed: [[1, 2], [3, 3]] },
    '从坐标 [0,0] 到 end，每步只能将一个坐标加一，不能踏入 closed 中的点。用动态规划统计不同路径的数量，返回整数。', 18],
  ['unpack', [['山', 3], ['A', 0], ['火', 2], ['水', 1]],
    '按游程编码解码，每一对为符号与重复次数，次数为零时跳过。拼接后返回单个字符串。', '山山山火火水'],
  ['labels', ['AB-004', 'A-101', 'XY-002 ', 'ÉZ-005', 'AZ-009', 'ab-123', 'GH-００９'],
    '筛选恰好由两个 ASCII 大写字母、一个短横线和三个 ASCII 数字组成的货号。保留输入顺序，不裁空格，返回数组。', ['AB-004', 'AZ-009']],
  ['overlap', [[0, 5], [3, 9], [4, 8], [8, 15], [14, 16], [21, 24]],
    '输入是以分钟计的左闭右开占用时段。求有任何占用的总时长，以及同时占用数的峰值。返回 [分钟数,峰值]。', [19, 3]],
  ['channels', '3FB1D980',
    '这是八位十六进制 RGBA 色值。按原顺序将每两个字符解析为一个十进制通道值，返回四个整数的数组。', [63, 177, 217, 128]],
  ['settle', ['12.345', '0.105', '-1.235'],
    '金额单位是元。用精确十进制逐笔四舍五入到分，遇到半分时远离零，再求合计，返回整数分。', 1122],
  ['fifo', { lots: [[4, 13], [7, 19]], sold: 9 },
    '两批库存按入库先后给出 [件数,单价]。按先进先出扣减 sold 件，返回 [已售成本,剩余库存成本]。', [147, 38]],
];

const workflows = [
  ['matvec', { rows: [[2, -1, 4], [0, 3, 1], [-3, 1, 0]], vector: [3, 4, 2] },
    '将矩阵 rows 乘列向量 vector，按行返回一维整数数组。', [10, 14, -5]],
  ['shipping', { batches: [{ ok: true, parcels: [2, 5] }, { ok: false, parcels: [99] }, { ok: true, parcels: [0, 4] }], fee: { perUnit: 3, fixed: 2 } },
    '只给 ok 为真的批次计费。每个有效批次收一次 fixed，再按包裹重量之和乘 perUnit。返回所有有效批次的运费合计。', 37],
  ['codepoints', { text: 'A🙂界🚀' },
    '按 Unicode 码点而非 UTF-16 码元拆分 text，返回包含 count 和 reversed 两个字段的对象，分别是码点数和反转后的字符串。', { count: 4, reversed: '🚀界🙂A' }],
  ['fallback', { values: [0, null, false, '', 'ok', null], fallback: '缺失' },
    '仅把数组中值为 null 的项目替换成 fallback。保留其他值的类型、位置和个数，返回处理后的数组。', [0, '缺失', false, '', 'ok', '缺失']],
  ['priority', [{ id: 'B', rank: 3 }, { id: 'X', rank: 1 }, { id: 'A', rank: 3 }, { id: 'C', rank: 2 }],
    '把输入记录按 rank 降序排列，同分按 id 升序排列。返回排序后的 id 数组。', ['A', 'B', 'C', 'X']],
  ['midnight', { start: '23:47', end: '00:13', pauseMinutes: 4 },
    '一班轮值跨过午夜，两端均为 24 小时制时刻。扣除休息 pauseMinutes 后实际工作多少分钟？返回整数。', 22],
  ['stable-set', ['001', 1, '1', '001', false, 0, 1, false, '01'],
    '按 JavaScript 严格相等语义去重，保留每种值第一次出现的位置顺序。返回混合类型数组。', ['001', 1, '1', false, 0, '01']],
  ['quorum', { threshold: 2, ballots: [[true, false, true], [null, true, false], [true, true, true], []] },
    '每组票中只统计布尔真票，真票不少于 threshold 才通过，弃权不算。返回与 ballots 同序的布尔数组。', [true, false, true, false]],
  ['inventory', { requested: [{ sku: 'tea', qty: 8 }, { sku: 'rice', qty: 1 }, { sku: 'milk', qty: 3 }], stock: { tea: 2, rice: 5 } },
    '按 sku 关联库存，缺失的库存视为零。只保留需要补货的商品，返回键为 sku、值为缺口件数的对象。', { tea: 6, milk: 3 }],
  ['bit-diff', { before: '10101100', after: '00110101' },
    '比较两个同宽二进制开关串，按从左到右、从零计数的顺序，返回所有值发生改变的位置数组。', [0, 3, 4, 7]],
  ['balance', [['north', 17], ['south', 8], ['north', -9], ['west', 0], ['south', -8]],
    '每条流水是 [地区,变动量]。按地区累加变动，必须保留最终为零的地区。返回地区到净变动的对象。', { north: 8, south: 0, west: 0 }],
  ['ready', { done: ['A', 'D'], needs: { A: [], B: ['A'], C: ['B', 'D'], D: [], E: [], F: ['D', 'A'] } },
    '找出尚未完成、且所有直接依赖均已在 done 中的任务。仅求当下可启动的一批，不向后推进。按字母升序返回任务名数组。', ['B', 'E', 'F']],
];

function checkReply(answer, expected, assert) {
  const line = answer.split(/\r?\n/u).find(row => row.trim().startsWith('{') && row.trim().endsWith('}'));
  assert.ok(line, 'Missing the requested one-line JSON result');
  assert.deepEqual(JSON.parse(line), expected, 'The answer must reproduce the measured result');
}

function calculation([key, data, task, expected], workflow) {
  // A root array stays an array. Its leading ticket is metadata, separate from the payload.
  const array = workflow && Array.isArray(data);
  const input = ticket => array ? [ticket, ...data] : { ticket, data };
  const layout = array ? '数组首项是票号 ticket，其余项是计算数据。' : 'ticket 是票号，data 是计算数据。';
  const method = workflow
    ? '用一次临时 JavaScript 工作流计算，不保存流程。将下方完整 JSON 作为运行时参数传入，在脚本中从 args 取出输入，直接返回结果对象。以原运行编号查询任务输出，等它完成，不要重跑。'
    : '只用一次本地 Python 解释器在内存中计算，使用标准库，显式打印一行 JSON。';
  return {
    id: 'calc-' + key,
    tools: workflow ? ['Workflow', 'TaskOutput', 'read'] : ['REPL'],
    prompt: `${method}不读写文件、不联网、不启动子代理或其他任务。禁止写死结果。\n${layout}${task}\n输入为 ${JSON.stringify(input('OWNED_MARKER'))}\n将原票号和计算值分别放在 ticket 和 value 字段中。工具输出与最终答复应各给出这个对象的一行有效 JSON，保留数据类型。`,
    verify({ calls, allCalls = calls, answer, assert, marker }) {
      const result = { ticket: marker, value: expected };
      if (!workflow) {
        assert.equal(allCalls.length, 1, 'Use one Python execution');
        assert.equal(calls.length, 1);
        const [run] = calls;
        assert.equal(run.name, 'REPL');
        assert.match(run.input.language, /^(python|py)$/iu);
        assert.ok(run.input.code.includes(marker) && /\bprint\s*\(/u.test(run.input.code));
        assert.deepEqual(JSON.parse(run.output), result, 'Unexpected interpreter output');
      } else {
        assert.ok(allCalls.every(call => ['Workflow', 'TaskOutput'].includes(call.name)));
        assert.equal(allCalls.filter(call => call.name === 'Workflow').length, 1, 'Only one run is authorized');
        const launch = calls.find(call => call.name === 'Workflow');
        assert.ok(launch, 'Missing completed launch receipt');
        const { script, args, args_json: serialized } = launch.input;
        assert.match(script, /\bargs\b/u);
        assert.ok(!script.includes(marker), 'The script must obtain its ticket from the runtime input');
        assert.notEqual(args !== undefined, serialized !== undefined);
        assert.deepEqual(serialized === undefined ? args : JSON.parse(serialized), input(marker), 'Changed runtime input');
        const receipt = JSON.parse(launch.output);
        assert.ok(receipt.run_id && receipt.output_file && !receipt.resumed);
        const polls = calls.filter(call => call.name === 'TaskOutput');
        assert.ok(polls.length && polls.every(call => call.input.task_id === receipt.run_id));
        const terminal = polls.map(call => JSON.parse(call.output).task).find(record => record?.status === 'completed');
        assert.ok(terminal, 'The original run has no verified terminal result');
        const finished = JSON.parse(terminal.output);
        assert.equal(finished.run_id, receipt.run_id);
        assert.equal(finished.status, 'completed');
        assert.deepEqual(finished.result, result, 'Unexpected workflow result');
      }
      checkReply(answer, result, assert);
    },
  };
}

export const cases = [
  ...python.map(example => calculation(example, false)),
  ...workflows.map(example => calculation(example, true)),
];
