// Each scenario owns a fresh session. Verify the returned record IDs, mutations
// and readbacks; a model's claim that it finished is never a substitute.
const named = (calls, name) => calls.filter(call => call.name === name);
const body = call => JSON.parse(call.output);

function manual(id, tools, prompt, subjects, check) {
  return {
    id: 'tasks-' + id,
    tools: ['TaskCreate', ...tools],
    prompt: '只维护本次会话中的手工任务记录，不启动实际工作。' + prompt,
    verify({ calls, assert, marker }) {
      const creations = named(calls, 'TaskCreate');
      assert.equal(creations.length, subjects.length);
      const records = subjects.map(label => {
        const expected = label + '-' + marker;
        const creation = creations.find(call => body(call).task?.subject === expected);
        assert.ok(creation, 'Missing task ' + label);
        const { task, replayed } = body(creation);
        assert.ok(!replayed && task.id && task.status === 'pending');
        return task;
      });
      const ids = records.map(record => record.id);
      assert.equal(new Set(ids).size, ids.length);
      const updates = named(calls, 'TaskUpdate');
      for (const call of updates) {
        const receipt = body(call);
        assert.ok(receipt.success && ids.includes(receipt.taskId));
        assert.equal(receipt.taskId, call.input.taskId);
        assert.ok(calls.indexOf(call) > calls.indexOf(creations.find(c => body(c).task.id === receipt.taskId)));
      }
      const lastWrite = calls.findLastIndex(call => ['TaskCreate', 'TaskUpdate'].includes(call.name));
      const readback = calls.slice(lastWrite + 1);
      const get = (index = 0) => {
        const call = readback.findLast(c => c.name === 'TaskGet' && c.input.taskId === ids[index]);
        assert.ok(call, 'Missing task readback after changes');
        const task = body(call).task;
        if (task !== null) assert.equal(task.id, ids[index]);
        return task;
      };
      const list = () => {
        const call = named(readback, 'TaskList').at(-1);
        assert.ok(call, 'Missing final session task list');
        return body(call).tasks;
      };
      check({ assert, marker, ids, get, list, updates: updates.map(body), calls });
    },
  };
}

function checklist(id, prompt, stages) {
  return {
    id: 'tasks-' + id, tools: ['TodoWrite'],
    prompt: '只操作本次会话的临时清单，按给定顺序和名称逐步保存。以下是模拟进度，无需实际执行清单内容。' + prompt,
    verify({ calls, assert, marker }) {
      const writes = named(calls, 'TodoWrite');
      assert.equal(writes.length, stages.length);
      for (const [i, stage] of stages.entries()) {
        const { input, output } = writes[i];
        const rows = input.TodoList ?? input.todos;
        assert.deepEqual(rows.map(row => [row.content, row.status]), stage);
        assert.ok(rows.every(row => row.activeForm?.trim()));
        assert.ok(output.includes('Previous todo count: ' + (stages[i - 1]?.length ?? 0)));
        if (!stage.length) {
          assert.ok(input.clear_reason?.includes(marker));
          assert.ok(output.includes('Clear reason:') && output.includes(marker));
        } else if (stage.every(([, status]) => status === 'completed')) {
          assert.ok(output.includes('all todos are completed'));
        } else {
          for (const [content, status] of stage) assert.ok(output.includes('[' + status + '] ' + content));
        }
      }
    },
  };
}

function memory(id, tools, prompt, facts, check) {
  return {
    id: 'tasks-' + id, tools: ['remember', ...tools],
    prompt: '这是隔离测试项目，允许将以下合成约定写入项目记忆。' + prompt,
    verify({ calls, assert, marker }) {
      const saved = named(calls, 'remember');
      assert.equal(saved.length, facts.length);
      const records = facts.map(label => {
        const call = saved.find(item => item.input.fact?.includes(label) && item.input.fact.includes(marker));
        assert.ok(call && call.output.includes(marker) && call.output.includes(label), 'Missing saved fact ' + label);
        const id = Number(call.output.match(/Observation ID:\s*(\d+)/)?.[1]);
        assert.ok(Number.isSafeInteger(id) && id > 0);
        return { id, label };
      });
      assert.equal(new Set(records.map(row => row.id)).size, facts.length);
      const reads = calls.slice(calls.lastIndexOf(saved.at(-1)) + 1);
      const verifyRecord = (items, index) => {
        const { id, label } = records[index];
        const row = items.find(item => item.id === id);
        assert.ok(row && JSON.stringify(row).includes(marker) && JSON.stringify(row).includes(label));
      };
      const search = (index, term) => {
        const call = named(reads, 'memory_search').findLast(item => item.input.query?.includes(term));
        assert.ok(call, 'Missing intended memory search');
        verifyRecord(body(call).results, index);
        return call;
      };
      const get = (...indices) => {
        const call = named(reads, 'memory_get').at(-1);
        assert.ok(call && body(call).found);
        const items = body(call).observations;
        assert.equal(items.length, indices.length);
        for (const index of indices) verifyRecord(items, index);
        return call;
      };
      check({ assert, marker, search, get, reads, records });
    },
  };
}

const changeAndRead = ['TaskUpdate', 'TaskGet'];
const changeAndList = ['TaskUpdate', 'TaskList'];
const active = 'in_progress', done = 'completed', pending = 'pending';

export const cases = [
  manual('inventory', ['TaskList'], '登记一项“核对库存-OWNED_MARKER”，随后列出任务确认它处于待办。', ['核对库存'],
    ({ assert, list, ids }) => assert.ok(list().some(row => row.id === ids[0] && row.status === pending))),
  manual('description', ['TaskGet'], '新建“整理运单-OWNED_MARKER”，在描述中注明分拣区为 B17。按新编号回读详情，报告分拣区。', ['整理运单'],
    ({ assert, get }) => assert.ok(get().description.includes('B17'))),
  manual('rename', changeAndRead, '先登记“预算初稿-OWNED_MARKER”，然后把它改名为“预算复核-OWNED_MARKER”。按原编号读取详情确认改名，状态保持待办。', ['预算初稿'],
    ({ assert, get, marker, updates }) => {
      assert.ok(updates.some(row => row.updatedFields.includes('subject')));
      assert.equal(get().subject, '预算复核-' + marker);
      assert.equal(get().status, pending);
    }),
  manual('owner', changeAndList, '创建“清点设备-OWNED_MARKER”，指定负责人标签为 qa-east，随即列出任务确认归属，保持待办。', ['清点设备'],
    ({ assert, list, ids }) => assert.ok(list().some(row => row.id === ids[0] && row.owner === 'qa-east' && row.status === pending))),
  manual('lifecycle', changeAndRead, '创建“封版检查-OWNED_MARKER”。模拟进度，先改成进行中，再改成已完成，最后按编号回读状态。', ['封版检查'],
    ({ assert, get, updates }) => {
      assert.deepEqual(updates.flatMap(row => row.statusChange ? [row.statusChange.to] : []), [active, done]);
      assert.equal(get().status, done);
    }),
  manual('return-to-queue', changeAndList, '登记“审查图纸-OWNED_MARKER”，先标为进行中，再因材料不足改回待办。列出任务确认回退。', ['审查图纸'],
    ({ assert, list, ids, updates }) => {
      assert.deepEqual(updates.flatMap(row => row.statusChange ? [row.statusChange.to] : []), [active, pending]);
      assert.ok(list().some(row => row.id === ids[0] && row.status === pending));
    }),
  manual('discard-draft', changeAndRead, '新建“临时排练-OWNED_MARKER”，随后取消并删除刚创建的这一项，按原编号回读，确认查不到该记录。不得删除其他任务。', ['临时排练'],
    ({ assert, get, updates }) => {
      assert.ok(updates.some(row => row.updatedFields.includes('deleted')));
      assert.equal(get(), null);
    }),
  manual('dependency', changeAndRead, '登记“收稿-OWNED_MARKER”和“排版-OWNED_MARKER”。设置排版必须等待收稿完成。按编号分别回读两项详情，确认依赖方向。', ['收稿', '排版'],
    ({ assert, get, ids }) => {
      assert.deepEqual(get(0).blocks, [ids[1]]);
      assert.deepEqual(get(1).blockedBy, [ids[0]]);
    }),
  manual('unblock', changeAndList, '先建立“设计-OWNED_MARKER”和“评审-OWNED_MARKER”，让评审等待设计。列出任务核实依赖，再模拟将设计标成已完成，再次列出确认评审已解除阻塞且仍待办。', ['设计', '评审'],
    ({ assert, list, ids, calls }) => {
      const lists = named(calls, 'TaskList');
      assert.ok(lists.length >= 2 && lists.slice(0, -1).some(call =>
        body(call).tasks.some(row => row.id === ids[1] && row.blockedBy.includes(ids[0]))));
      const rows = list();
      assert.ok(rows.some(row => row.id === ids[0] && row.status === done));
      assert.ok(rows.some(row => row.id === ids[1] && row.status === pending && !row.blockedBy.length));
    }),
  manual('split-owners', changeAndList, '登记“收货-OWNED_MARKER”和“出库-OWNED_MARKER”。将收货分配给 inbound，出库分配给 outbound，不设依赖。列出任务核实两项归属。', ['收货', '出库'],
    ({ assert, list, ids }) => {
      const rows = list();
      for (const [i, owner] of ['inbound', 'outbound'].entries())
        assert.ok(rows.some(row => row.id === ids[i] && row.owner === owner && !row.blockedBy.length));
    }),
  checklist('todo-setup', '一次写入“点收”进行中、“上架”待办，保存后停在此状态。', [
    [['点收', active], ['上架', pending]],
  ]),
  checklist('todo-handoff', '先写入“校对”进行中、“复印”待办。第二次把校对标为完成、复印标为进行中。', [
    [['校对', active], ['复印', pending]], [['校对', done], ['复印', active]],
  ]),
  checklist('todo-insert', '先写入“分类”进行中、“归档”待办。第二次在两者中间插入待办“去重”，原状态不变。', [
    [['分类', active], ['归档', pending]], [['分类', active], ['去重', pending], ['归档', pending]],
  ]),
  checklist('todo-finish', '先写入“盘点”进行中、“核验”待办。第二次把两项都标为完成，确认清单自动清空。', [
    [['盘点', active], ['核验', pending]], [['盘点', done], ['核验', done]],
  ]),
  checklist('todo-cancel', '先写入“排练”进行中、“录制”待办。第二次取消并清空未完成项，清空原因中必须包含 OWNED_MARKER，不要标为已完成。', [
    [['排练', active], ['录制', pending]], [],
  ]),
  memory('memo-search', ['memory_search'], '记住“样品色卡为孔雀蓝，代号 OWNED_MARKER”，然后按关键词“孔雀蓝”检索并核对代号。', ['孔雀蓝'],
    ({ search }) => search(0, '孔雀蓝')),
  memory('memo-read', ['memory_get'], '记住“归档库位为 R47，批次 OWNED_MARKER”。用回执中的编号直接读回这条记忆，确认库位。', ['R47'],
    ({ get }) => get(0)),
  memory('memo-lookup', ['memory_search', 'memory_get'], '记住“测试项目的装订方式为胶装，批号 OWNED_MARKER”。先按批号检索，再按命中编号读取原记录并报告装订方式。', ['胶装'],
    ({ assert, marker, reads, search, get }) => assert.ok(reads.indexOf(search(0, marker)) < reads.indexOf(get(0)))),
  memory('memo-batch', ['memory_get'], '分别写入两条记忆“燕麦的编号为 OWNED_MARKER”和“荞麦的编号为 OWNED_MARKER”。然后一次批量读取这两个记录编号，核对两种原料。', ['燕麦', '荞麦'],
    ({ get }) => get(0, 1)),
  memory('memo-filter', ['memory_search'], '分别记住“北区使用白蜡木，编号 OWNED_MARKER”和“南区使用胡桃木，编号 OWNED_MARKER”。按关键词“胡桃木”检索，确认只命中南区这条新记录。', ['白蜡木', '胡桃木'],
    ({ assert, search, records }) => assert.ok(!body(search(1, '胡桃木')).results.some(row => row.id === records[0].id))),
];
