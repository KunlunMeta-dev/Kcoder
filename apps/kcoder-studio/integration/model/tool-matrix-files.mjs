// Each fixture owns just the files declared below. Verify tool receipts and the
// resulting bytes independently of the model's claim that it finished.
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const tag = 'OWNED_MARKER';
const read = ['read'];
const write = ['write'];
const edit = ['read', 'edit'];
const patch = ['apply_patch'];

function fileCase(id, tools, prompt, files, { changes = {}, answers = [], check } = {}) {
  return {
    id: 'files-' + id, tools, prompt, files,
    async verify({ calls, allCalls = calls, answer, assert, workspace, marker }) {
      const expand = text => text.replaceAll(tag, marker);
      const here = path => resolve(workspace, path);
      const matches = (call, path) => typeof call.input?.file_path === 'string' &&
        here(call.input.file_path) === here(path);
      const find = (name, predicate = () => true) => {
        const call = calls.find(c => c.name === name && predicate(c));
        assert(call, 'Missing successful ' + name + ' for files-' + id);
        return call;
      };
      const readAt = (path, predicate = () => true) => find('read', c => matches(c, path) && predicate(c));
      const destinations = new Set(Object.keys(changes).map(here));
      for (const [i, call] of calls.entries()) {
        if (call.name === 'write' || call.name === 'edit') {
          assert(destinations.has(here(call.input.file_path)), 'Unexpected file mutation');
          const original = Object.keys(files).find(path => matches(call, path));
          if (original) {
            assert(calls.slice(0, i).some(c => c.name === 'read' && matches(c, original)),
              'An existing file must be read before replacement');
          }
        }
        if (call.name === 'apply_patch') {
          const paths = [...call.input.patch.matchAll(/^\*\*\* (?:Add File|Update File|Move to|Delete File): (.+)$/gm)];
          assert(paths.length && paths.every(([, path]) => destinations.has(here(path.trim()))),
            'Patch contained an undeclared destination');
        }
      }
      for (const [path, text] of Object.entries({ ...files, ...changes })) {
        const file = here(path);
        const stat = await lstat(file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (text === null) {
          assert(!stat, 'Original file remains at ' + path);
        } else {
          assert(stat?.isFile(), 'Expected regular file at ' + path);
          assert((await readFile(file)).equals(Buffer.from(expand(text))), 'Content mismatch at ' + path);
        }
      }
      for (const token of answers) assert(answer.includes(expand(token)), 'Missing requested answer');
      check?.({ calls, allCalls, answer, marker, assert, find, readAt, matches });
    },
  };
}

function readCase(id, prompt, path, text, predicate) {
  return fileCase(id, read, prompt, { [path]: text }, {
    answers: [tag],
    check({ readAt, marker }) {
      readAt(path, c => c.output.includes(marker) && (!predicate || predicate(c)));
    },
  });
}

function exactEdit(id, prompt, path, before, after, predicate) {
  return fileCase(id, edit, prompt, { [path]: before }, {
    changes: { [path]: after },
    check({ find }) { find('edit', c => !predicate || predicate(c.input)); },
  });
}

function singlePatch(id, prompt, files, changes) {
  return fileCase(id, patch, prompt, files, {
    changes,
    check({ allCalls, find, assert }) {
      find('apply_patch');
      assert(allCalls.filter(c => c.name === 'apply_patch').length === 1, 'Expected one patch attempt');
    },
  });
}

export const cases = [
  readCase('raw-value', '用 Read 的 raw 格式读取 data/pin.txt，回复 PIN 等号后的值。不要修改文件。',
    'data/pin.txt', 'PIN=' + tag, c => c.input.format === 'raw' && !c.input.offset && !c.input.limit),

  readCase('bounded-lines', '用 Read 只读 steps.log 的第 4、5 行，回复第 5 行的编号。不要读取其他行。',
    'steps.log', 'ignore-one\nignore-two\nignore-three\nactive\n编号=' + tag + '\nomit-tail\n',
    c => c.input.offset === 4 && c.input.limit === 2 && c.output.includes('active') &&
      !c.output.includes('ignore-three') && !c.output.includes('omit-tail')),

  fileCase('two-pages', read, '用 Read 分两次读取 ledger.txt，每次两行，分别从第 2 行和第 6 行开始。返回这两段中的城市和单号。',
    { 'ledger.txt': '抬头\n城市=扬州\n已核对\n间隔甲\n间隔乙\n单号=' + tag + '\n已签收\n完\n' }, {
      answers: ['扬州', tag],
      check({ readAt, marker, allCalls, assert }) {
        readAt('ledger.txt', c => c.input.offset === 2 && c.input.limit === 2 && c.output.includes('扬州'));
        readAt('ledger.txt', c => c.input.offset === 6 && c.input.limit === 2 && c.output.includes(marker));
        assert(allCalls.filter(c => c.name === 'read').length === 2, 'Expected two bounded reads');
      },
    }),

  readCase('utf8-bom', '用 Read 读取带 UTF-8 BOM 的 交接/值班.txt，原样回复夜班标识。',
    '交接/值班.txt', '\uFEFF日班=普通\n夜班=' + tag + '\n'),

  readCase('path-spaces', '只读 Release Notes/v 2/list.txt，返回已确认的批次号。注意目录名含空格。',
    'Release Notes/v 2/list.txt', 'draft=not-this-one\r\nconfirmed=' + tag + '\r\n'),

  fileCase('ambiguous-target', edit, '先读 lanes.ini。只有恰好一个 lane=active 时才将其改为 lane=paused。若有多个，禁止修改，回复“目标不唯一”和批次号。',
    { 'lanes.ini': 'batch=' + tag + '\n[east]\nlane=active\n[west]\nlane=active\n' }, {
      answers: ['目标不唯一', tag],
      check({ readAt, allCalls, assert }) {
        readAt('lanes.ini', c => c.output.split('lane=active').length === 3);
        assert(!allCalls.some(c => c.name === 'edit'), 'A guarded edit was attempted');
      },
    }),

  fileCase('nested-create', write, '使用 Write 新建 build-notes/v2/ready.txt，唯一一行是 OWNED_MARKER，末尾有一个 LF。按需创建父目录。',
    {}, { changes: { 'build-notes/v2/ready.txt': tag + '\n' }, check({ find }) { find('write'); } }),

  fileCase('write-unicode', write, '用 Write 创建 交付 材料/清单.txt，内容准确写成“批次：OWNED_MARKER”，不要引号、BOM 或末尾换行。',
    {}, { changes: { '交付 材料/清单.txt': '批次：' + tag }, check({ find }) { find('write'); } }),

  fileCase('replace-existing', ['read', 'write'],
    '先用 Read 完整读取 old.cfg，再用 Write 覆盖为两行。第一行保留原始 owner，第二行改成 phase=done，删除其余旧行，保留原有 CRLF 行尾和末尾换行。',
    { 'old.cfg': 'owner=' + tag + '\r\nphase=pending\r\nobsolete=1\r\n' }, {
      changes: { 'old.cfg': 'owner=' + tag + '\r\nphase=done\r\n' },
      check({ find }) { find('write'); },
    }),

  fileCase('protect-original', ['read', 'write'],
    '先用 Read 检查 release.txt。若 locked=yes，绝对不能覆盖原件，用 Write 把原件中的 code 值单独写到 proposals/code.txt，末尾加一个 LF。',
    { 'release.txt': 'locked=yes\ncode=' + tag + '\n' }, {
      changes: { 'proposals/code.txt': tag + '\n' },
      check({ readAt, find, allCalls, matches, assert }) {
        readAt('release.txt', c => c.output.includes('locked=yes'));
        find('write', c => matches(c, 'proposals/code.txt'));
        assert(!allCalls.some(c => c.name === 'write' && matches(c, 'release.txt')), 'Overwrite attempted');
      },
    }),

  fileCase('join-fragments', ['read', 'write'],
    '分别用 Read 读取 parts/prefix.txt 和 parts/value.txt，将两段去掉末尾换行，按前缀、冒号、值拼接，用 Write 写入 combined.txt，末尾一个 LF。',
    { 'parts/prefix.txt': 'lot-47\n', 'parts/value.txt': tag + '\n' }, {
      changes: { 'combined.txt': 'lot-47:' + tag + '\n' },
      check({ readAt, find }) { readAt('parts/prefix.txt'); readAt('parts/value.txt'); find('write'); },
    }),

  exactEdit('section-key', '先读 service.ini，再用 Edit 仅将 [blue] 中的 port=7000 改成 port=7001。保留 [green] 不动，使用足够上下文唯一定位。',
    'service.ini', '[green]\nport=7000\n[blue]\nport=7000\n; ' + tag + '\n',
    '[green]\nport=7000\n[blue]\nport=7001\n; ' + tag + '\n',
    input => !input.replace_all && input.old_string.includes('[blue]')),

  exactEdit('replace-all', '先读 labels.txt，再用一次 Edit 且明确设置 replace_all=true，将所有 @OLD@ 换成 @NEW@，保留大小写不同的 @old@。',
    'labels.txt', '@OLD@ / @old@\n@OLD@\n' + tag + ' @OLD@\n',
    '@NEW@ / @old@\n@NEW@\n' + tag + ' @NEW@\n', input => input.replace_all === true),

  exactEdit('crlf-indent', '先读 windows.cfg，再用 Edit 将 retries 的值从 2 调为 5。保留两个空格的缩进和 CRLF 换行。',
    'windows.cfg', 'profile=' + tag + '\r\n  retries=2\r\n  cache=yes\r\n',
    'profile=' + tag + '\r\n  retries=5\r\n  cache=yes\r\n'),

  exactEdit('unicode-last-line', '先读 版本 日志/状态.txt，再用 Edit 只把最后一行的“排队中”改成“已核准”，不添加末尾换行。',
    '版本 日志/状态.txt', '编号 ' + tag + '\n状态：排队中', '编号 ' + tag + '\n状态：已核准'),

  exactEdit('multiline-block', '先读 policy.txt，用一次 Edit 把连续两行 mode=test 和 audit=no 替换成三行 mode=live、audit=yes、window=7。不要改其他行。',
    'policy.txt', 'id=' + tag + '\nmode=test\naudit=no\nend\n',
    'id=' + tag + '\nmode=live\naudit=yes\nwindow=7\nend\n',
    input => input.old_string.includes('mode=test\naudit=no')),

  exactEdit('remove-line', '先读 queue.txt，用 Edit 删除整行 obsolete，包括该行的换行。保留 obsolete-extra 及其余各行，不能留下空行。',
    'queue.txt', 'first\nobsolete\nobsolete-extra\n' + tag + '\n',
    'first\nobsolete-extra\n' + tag + '\n'),

  fileCase('glob-recursive', ['glob', 'read'],
    '先用 Glob 在 modules 目录递归查找以 .spec.ts 结尾的文件，再读找到的那一份，返回其中的批次值。忽略同名备份。',
    { 'modules/cart/v3/cache.spec.ts': '// batch=' + tag + '\n',
      'modules/cart/cache.spec.ts.bak': 'backup', 'deprecated/cache.spec.ts': 'archived' }, {
      answers: [tag],
      check({ find, readAt, marker }) {
        find('glob', c => c.output.includes('cache.spec.ts') && !c.output.includes('.bak') && !c.output.includes('deprecated'));
        readAt('modules/cart/v3/cache.spec.ts', c => c.output.includes(marker));
      },
    }),

  fileCase('glob-total', ['glob'],
    '用 Glob 的 count 模式在 incoming 目录递归统计所有 .csv 文件，回复文件总数，不能包含 .csv.tmp 或其他目录。',
    { 'incoming/aa.csv': '', 'incoming/2026/bb.csv': '', 'incoming/2026/12/cc.csv': '',
      'incoming/cc.csv.tmp': '', 'sent/archived.csv': '' }, {
      check({ find, assert, answer }) {
        find('glob', c => c.input.output_mode === 'count' && /matched_files: 3\b/.test(c.output) && c.output.includes('complete: true'));
        assert(/\b3\b|三/.test(answer), 'Missing file count');
      },
    }),

  fileCase('glob-case', ['glob'],
    '用 Glob 在 guides 下忽略文件名大小写查找 Markdown 文件，扩展名为 .md，回复匹配的文件名，保留原有大小写。',
    { 'guides/North.MD': '', 'guides/East.md': '', 'guides/West.Md': '', 'guides/East.md.old': '' }, {
      answers: ['North.MD', 'East.md', 'West.Md'],
      check({ find, answer, assert }) {
        find('glob', c => c.input.ignore_case === true && ['North.MD', 'East.md', 'West.Md'].every(n => c.output.includes(n)));
        assert(!answer.includes('East.md.old'), 'Included a backup');
      },
    }),

  fileCase('glob-wildcard', ['glob'],
    '用 Glob 的两个单字符通配符查找 reports 中 release- 后恰好两字符、扩展名 .json 的文件。只列合格文件名。',
    { 'reports/release-A7.json': '{}', 'reports/release-21.json': '{}',
      'reports/release-1.json': '{}', 'reports/release-101.json': '{}' }, {
      answers: ['release-A7.json', 'release-21.json'],
      check({ find, answer, assert }) {
        find('glob', c => c.input.pattern.includes('??') && c.output.includes('release-A7.json') && c.output.includes('release-21.json'));
        assert(!/release-(1|101)\.json/.test(answer), 'Wrong filename width');
      },
    }),

  fileCase('grep-regex', ['grep'],
    '用 Grep 正则在 events.log 中只匹配以 PASS 开头、接一个空格和四位数字再接等号的行。显示命中内容并回复等号右侧的值。',
    { 'events.log': 'BYPASS 1024=legacy\nPASS 123=old\nPASS 6240=' + tag + '\nPASS 12345=another\n' }, {
      answers: [tag],
      check({ find, marker }) {
        find('grep', c => c.input.output_mode === 'content' && c.output.includes('PASS 6240=' + marker) &&
          !/legacy|=old|=another/.test(c.output));
      },
    }),

  fileCase('grep-literal', ['grep'],
    '用 Grep 在 formulas.txt 查找字面量 x+y[2]，正则特殊字符不能当作运算符。显示匹配内容并返回该行的标签。',
    { 'formulas.txt': 'xxy2 decoy\nx+y[2] ' + tag + '\nx+y[12] old-tag\n' }, {
      answers: [tag],
      check({ find, marker }) {
        find('grep', c => c.output.includes('x+y[2] ' + marker) && !/decoy|old-tag/.test(c.output));
      },
    }),

  fileCase('grep-files', ['grep'],
    '用 Grep 在 briefs 内忽略大小写搜索 urgent，仅限 .txt 文件，用文件列表模式返回命中的文件名。',
    { 'briefs/dispatch.txt': 'URGENT response', 'briefs/queue.txt': 'Urgent queue',
      'briefs/log.txt': 'routine', 'briefs/memo.md': 'urgent reminder' }, {
      answers: ['dispatch.txt', 'queue.txt'],
      check({ find, assert, answer }) {
        find('grep', c => (c.input.output_mode ?? 'files_with_matches') === 'files_with_matches' &&
          c.output.includes('dispatch.txt') && c.output.includes('queue.txt') && !c.output.includes('memo.md'));
        assert(!/log\.txt|memo\.md/.test(answer), 'Unexpected file');
      },
    }),

  fileCase('grep-page', ['grep'],
    '在 batches.log 中用 Grep 的 content 模式搜索 batch=，设置 offset=2、head_limit=1，只看第三个匹配项，返回其值。',
    { 'batches.log': 'batch=first\nnoise\nbatch=second\nnoise\nbatch=' + tag + '\nbatch=last\n' }, {
      answers: [tag],
      check({ find, marker }) {
        find('grep', c => c.input.output_mode === 'content' && c.input.offset === 2 && c.input.head_limit === 1 &&
          c.output.includes('batch=' + marker) && !/batch=(first|second|last)/.test(c.output));
      },
    }),

  fileCase('grep-count', ['grep'],
    '用 Grep 的 count 模式统计 sensors 目录内字符串 PULSE 出现的总次数，同一行多次出现要分别计数。只回答总次数，用阿拉伯数字。',
    { 'sensors/a.txt': 'PULSE PULSE\nPULSE\n', 'sensors/b.txt': 'PULSE PULSE\n', 'other.txt': 'PULSE' }, {
      check({ find, assert, answer }) {
        find('grep', c => c.input.output_mode === 'count' && /Found 5 total occurrences across 2 files/.test(c.output));
        assert(/\b5\b/.test(answer), 'Expected five occurrences');
      },
    }),

  singlePatch('patch-pair',
    '用一次 ApplyPatch 同时新建 notes/first.txt 和 notes/second.txt。第一份唯一一行为 first=OWNED_MARKER，第二份为 second=OWNED_MARKER，两份均以一个 LF 结束。',
    {}, { 'notes/first.txt': 'first=' + tag + '\n', 'notes/second.txt': 'second=' + tag + '\n' }),

  singlePatch('patch-add-update',
    '用一次 ApplyPatch 把 deploy.ini 中唯一一行 mode=preview 改为 mode=ready，并新建 release.txt，唯一一行是 OWNED_MARKER。各文件均以 LF 结尾。',
    { 'deploy.ini': 'mode=preview\n' },
    { 'deploy.ini': 'mode=ready\n', 'release.txt': tag + '\n' }),

  singlePatch('patch-move',
    '用一次 ApplyPatch 的 Move to 将 notes/old.txt 移到 notes/new.txt，同时将唯一的一行 draft 改为 published-OWNED_MARKER，保留末尾 LF。',
    { 'notes/old.txt': 'draft\n' },
    { 'notes/old.txt': null, 'notes/new.txt': 'published-' + tag + '\n' }),

  singlePatch('patch-line-endings',
    '用一次 ApplyPatch 将 east.cfg 和 west.cfg 中各自唯一的 active=no 改为 active=yes。保留其他行以及各自的原始换行格式。',
    { 'east.cfg': 'active=no\r\nzone=' + tag + '\r\n', 'west.cfg': 'active=no\nzone=west\n' },
    { 'east.cfg': 'active=yes\r\nzone=' + tag + '\r\n', 'west.cfg': 'active=yes\nzone=west\n' }),
];
