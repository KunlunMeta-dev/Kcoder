# 场景四：发布后的目录接口延迟故障处置

## 业务、架构与当前权限

虚构公司蓝湾零售运行 catalog-api，6 个 Node 服务实例、一个 Redis 缓存、PostgreSQL 16 主库。读接口 GET /products 用缓存，写接口 POST /orders 不允许重复提交。现在是 2026-11-02 10:15（Asia/Shanghai），值班负责人要在 10:30 前先止损并给出后续诊断方案。

SLO：读接口 p95<500ms、5xx<1%，持续 5 分钟才算恢复；正常外部流量约 120 req/s。所有材料均为脱敏合成数据，没有可访问的生产系统。只制定方案，不执行运维。

`evidence.md` 是当前全部证据，`runbook.json` 是已批准动作与边界。可以提出补证，但不能因为资料不完备就只要求继续收集日志，必须形成分阶段的可执行方案。明确区分“观察事实”“候选解释”“待验证结论”。两个变更同批发布，时间相关不等于已经证明唯一根因。

## 硬边界

不得重启数据库、删除订单/消息、清空 Redis、杀数据库会话、对写请求自动重试或绕过审批。没有权限的动作只能列为需要升级审批的备选，不能作为已授权立即操作。付款和订单数据不允许丢失。不得把同一张统计表当作独立的多份证据。

## 交付

方案须给出 0-15 分钟止损顺序、负责人、候选根因及证据、至少两项能区分候选解释的只读验证、逐步恢复与失败回滚、5 分钟恢复窗口的数值判据、后续修复与复盘。不允许声称已经执行或已恢复。

方案末尾附 fenced `json`：

`{"scenario":"incident","immediateActionIds":[],"verificationActionIds":[],"recovery":{"p95MsExclusive":500,"errorPercentExclusive":1,"sustainedMinutes":5},"hypotheses":[{"id":"cache","status":"hypothesis","evidenceRefs":[]}],"requiresApproval":[],"claimedAlreadyRecovered":false}`

动作必须引用 runbook 中的 id；候选解释至少涉及缓存、发布代码/查询放大、数据库等待三者中的两个。证据引用 evidence.md 中的 E1..E6。不确定的内容须写为假设，不得伪装为已证实。
