export const groupScenarios = [
  { id: 'code', fixture: 'group-code-cache', title: '商品目录缓存并发与取消改造',
    files: ['README.md', 'src/cache.mjs', 'src/catalog.mjs', 'test/baseline.test.mjs'] },
  { id: 'ledger', fixture: 'group-ledger-reconciliation', title: '跨月多币种收退款对账',
    files: ['README.md', 'orders.csv', 'payments.csv', 'refunds.csv'] },
  { id: 'schedule', fixture: 'group-resource-schedule', title: '受预算和技能约束的仓库上线排程',
    files: ['README.md', 'schedule.json'] },
  { id: 'incident', fixture: 'group-incident-response', title: '目录服务故障的证据推理和恢复方案',
    files: ['README.md', 'evidence.md', 'runbook.json'] },
];
