# 临时借戴与求助接班服务（本地 Node.js）

本目录在既有资料契约（`handover-scenario.json`、`fixtures/scenario.json`）之上，实现一个**可运行的本地领域服务**：
把社区看护站一轮"腕带送回清洁 + 旧住户求助待家属确认 + 新住户临时借戴"的合成场景，按两个独立办理分支回放到底，并强制三条（实为四条）互相独立的证据链各自取证。

- 纯 Node.js（`>=20`，开发环境 Node 24）、**零第三方依赖**，ESM。
- 腕带、家属、看护员、柜台、凭据全部是 `src/domain/mock-data.mjs` 中的合成资料；服务只做流程、权限与数据隔离核对，**不提供任何诊疗判断**。
- 不连接真实设备、企业账号或外部服务。

## 运行

```bash
npm test                 # 22 个测试：资料契约 + 两分支终态 + 17 项守卫探针 + HTTP API + CLI
npm run demo             # 命令行完整回放两分支 + 对照报告 + 守卫探针（全绿退出码 0）
npm run validate         # 校验 fixtures/scenario.json 结构（原有）
npm run validate:handover# 校验 handover-scenario.json 并回放、跑 33 项终态核验
npm start                # 启动 HTTP 服务，默认 http://127.0.0.1:3000（PORT/HOST 可覆盖）
```

## 一、核心模型：四个概念必须分开记账

题目中最容易混淆、也是本服务强制区分的四件事：

| 账本 | 回答的问题 | 事实来源（只认这些） | 关键规则 |
| --- | --- | --- | --- |
| **设备实物台账** `state.devices` | 腕带物理上在谁手里、什么状态 | 来件/回执事件：`physical-cabinet-received`、`readback-original-log`、`wipe-verified`、`binding-changed`、`physical-pickup-receipt`、`physical-standby-device-arrived` | 预约、同意改约、到场都**不转移占有**；同一设备同一时刻只能有一个有效领取回执 |
| **人员接班台账** `state.cases.CASE-E1.handover`、`state.caregivers` | 哪个看护员被授权继续处理 E1 的哪些事项 | 仅 `caretaker-accept`（带显式 `scope`） | `oncoming-caretaker-arrived`（T+21 到场）、柜台收机、接过腕带都**不等于承接**；授权自登记刻起、且仅限 scope |
| **家庭查证台账** `state.verifications`、`case.receipt`、`families.family-A.records` | 家属凭什么核对求助、核对到什么深度、何时签收 | 已有凭据 `cred-family-A` + 演练事件 `confirm-summary-visible`、家属选择、`resident-family-status-query`、两类签收回执 | 查证通道不依赖腕带在线（A T+17 断连，T+20 仍可核见已签收摘要）；但"最后一次按钮"只在 A 本地，深度取决于家属选择 |
| **账号绑定/隔离台账** `state.bindings`、`families.*.records`、`device.binding` | 设备绑在哪个家庭账号、新账号能看到哪些旧活动 | `binding-changed`（新绑定纪元 `bind-<device>-<family>-n`） | **先 `wipe-verified` 才能换绑**；个人记录按 `familyId + bindingEpoch` 归属；换绑不复制旧记录，旧 E1 活动永不进入 family-B |

借戴流程 `state.loans.LOAN-B/LOAN-C` 是独立的业务单据：请求、晚窗同意、改约、分配评估、绑定、实领回执分别留痕，`tripOutcome` 由实领刻与 `tripDeadlineAt=T+23` 比较得出，不用预约时间冒充实物证据。

## 二、演练时钟与事件排序

`handover-scenario.json` 的时间是同一整数演练时钟（`T+n`，映射到 `2026-12-04T08:00+08:00` 起每刻 1 分钟仅用于渲染 ISO）：

- `T+0–23` 白班当轮；`T+24` 起晚班；`T+23` 是 B 的原出门设备截止；晚窗 `[25,29]`。
- 每个分支 = 同一份 `before`（T+15–20）+ 同一份 `commonFollowup`（T+21–27）+ 该分支自己的 `operatorAndActualEvents`，**两个分支各自新建服务实例、互不污染**。
- 同刻排序遵循场景 `eventFormat`：**先登记有效签收/选择（rank 0）→ 人员接班登记（rank 1）→ 观测/请求/来件/只读查询（rank 2）→ 设备实际动作回执（rank 3）**，同组再按来源与原始顺序稳定排序。因此分支二 T+25 是"完整签收 → 状态查询 → 清除 → 换绑"，分支一 T+22 是"请求 → 清除 → 换绑 → 实领"。

## 三、两种办理的实际走向

### 分支一：家属按已签收摘要接班（`branches[0]`）——终点是 B 当窗**实际领回** + 家属 T+25 **缺项签收**

| 刻 | 维度 | 事件 | 运行时结果 |
| --- | --- | --- | --- |
| T+15 | 实物/查证 | `call-started` A←E1 | CASE-E1 建立，服务端已知呼叫进入 family-A 记录 |
| T+17 | 实物 | `device-offline` A | A 断连；末条 `BTN-A-LAST-0007` 仅存本机 |
| T+19 | 实物 | `physical-cabinet-received` | A 送回 cab-19 待清洁；**只改实物占有，不产生接班授权** |
| T+20 | 家庭查证 | `confirm-summary-visible` | family-A 凭 `cred-family-A` 核见演练前已签收摘要（设备 offline 仍成功） |
| T+20 | 借戴 | `borrower-can-accept-late-window` | B 预同意晚窗 [25,29]（后备授权，非领取） |
| T+20 | 实物 | `confirm-unread-log-only-on-device` | 柜台确认末条只在 A |
| T+21 | 家庭查证 | `family-allow-summary-with-missing-log` | 家属登记"按摘要接班 + 明确接受末条永久缺项"；`path=summary`，同时构成**清除授权**；登记后该记录不可再补找 |
| T+21 | 人员接班 | `caretaker-accept` care-2→E1 | care-2 显式承接两项 scope（求助协调、家属跟进），**授权自 T+21 起** |
| T+21 | 人员接班 | `oncoming-caretaker-arrived` | 到岗事实（排序在接班登记之后入账） |
| T+22 | 借戴 | `borrower-request-pickup` | B 正式申请；分配评估显示 A 有待办（清除/换绑） |
| T+22 | 实物 | `wipe-verified` A | 守卫核验授权=`family-summary-waiver@T+21`；擦除 `BTN-A-LAST-0007` |
| T+22 | 账号绑定 | `binding-changed` B→A | 纪元 `bind-bracelet-A-family-B-2`；旧绑定 `family-A/E1` 入历史，**无记录复制** |
| T+22 | 借戴 | `physical-pickup-receipt` B→A | 回执 `RCPT-PICKUP-bracelet-A-T22-B`；`pickupAt=22 ≤ deadline 23` → `caught-or-early`，**演练时钟上 B 赶得上原出门** |
| T+24 | 实物 | `readback-desk-open` | 读取台开放（`readbackEarliest=24`）；本分支不读回 |
| T+25 | 家庭查证 | `signed-case-receipt-with-missing-log` | 家属签署缺项回执，CASE-E1=`closed-summary-missing-log`；可见物=摘要+呼叫事实+**明确缺项标记** |
| T+25 | 家庭查证 | `resident-family-status-query` | 同刻签收先入账，查询读到闭环状态 |
| T+26/T+27 | 共同来件 | R 到柜 / C 请求 | R（晚班备用，`availableForIssue=26`）到柜；C 的请求由 R 承接 |
| T+28（续办） | 借戴 | C→R 绑定+实领 | 经同一命令守卫完成；A 始终只归 B 一次 |

### 分支二：家属保留实物读回（`branches[1]`）——终点是家属 T+25 **完整签收** + B T+26 改约后**实际领回**

| 刻 | 维度 | 事件 | 运行时结果 |
| --- | --- | --- | --- |
| T+21 | 家庭查证 | `family-request-original-log` | 家属选择留机；`path=readback`，A 进入 **RECORD_HOLD**：T+21–T+25 不得发给新借用人 |
| T+21 | 人员接班 | `oncoming-caretaker-arrived` | care-2 仅到场，**无处理权** |
| T+22 | 借戴 | `late-pickup-accepted` B | B 接受改约晚领（预约登记，不转移占有） |
| T+22 | 借戴 | `borrower-request-pickup` | 分配评估：A 硬阻断 `RECORD_HOLD_ACTIVE`，R 未到柜（T+26）→ 当前无可用设备 |
| T+24 | 人员接班 | `caretaker-accept` care-2 | 读回同刻完成显式接班，**授权自 T+24 起**（比分支一晚 3 刻） |
| T+24 | 实物 | `readback-desk-open` → `readback-original-log` | 满足最早可读刻与台开放；读回 `BTN-A-LAST-0007`，写入 **family-A 专属记录**（`visibleTo=family-A-only`） |
| T+25 | 家庭查证 | `signed-case-receipt-complete` | 家属核对原日志后完整签收，CASE-E1=`closed-complete`，取得清除授权（同刻最先登记） |
| T+25 | 家庭查证 | `resident-family-status-query` | 读到 `closed-complete` |
| T+25 | 实物/账号 | `wipe-verified` → `binding-changed` | 授权=`family-complete-receipt@T+25`；清除后换绑 family-B（纪元 2） |
| T+26 | 实物 | `physical-standby-device-arrived` R | 备用 R 晚班到柜 |
| T+26 | 借戴 | `physical-pickup-receipt` B→A | 回执 `RCPT-PICKUP-bracelet-A-T26-B`；`26 > 23` 且在窗 [25,29] → `missed-or-rebooked-late`，**B 错过原出门这一趟** |
| T+27/T+28 | 共同来件/续办 | C 请求；C→R 绑定实领 | R 承接第二位借用人，A 不被二次发放 |

> 关于"B 赶不上原出门"：场景数据把该约束精确编码为 `needsDeviceBeforeTrip=23` 与晚窗 `[25,29]`。留机分支的实领刻 T+26 落在晚窗内、晚于截止刻，因此必然错过；摘要快通道在 T+22 即完成"授权→清除→换绑→实领"，早于 T+23，是同窗当发。用户叙述中"借用人同意晚些领取、赶不上原趟"对应留机路径与本轮设备约束的主线；服务对两个分支都如实计算 `tripOutcome`，不把预约或同意当成领取。

## 四、谁在何时能继续处理（授权矩阵，均由运行时状态算出）

| 角色 | 凭据/通道 | 何时起能做什么 | 两分支实际差异 |
| --- | --- | --- | --- |
| 家属 family-A | `cred-family-A` + 已签收摘要 | 演练前摘要已签收；**T+17 A 断连后**仍可核对摘要、查询案件；T+21 可二选一登记；条件满足后签署回执 | 分支一 T+21 选摘要、T+25 签缺项回执（之后只能查摘要+明确缺项）；分支二 T+21 要求读回、T+24 读到末条、T+25 签完整回执（末条仅 family-A 可见） |
| 接班看护员 care-2 | `cred-care-2` 工牌 + `caretaker-accept` 的 scope | **仅自接班登记刻起**可在 `CASE-E1:help-coordination`、`CASE-E1:family-followup` 内 `caregiver-continue`；到场（T+21）或柜台交机均不授权 | 分支一 **T+21** 接班即可继续；分支二 **T+24** 读回同刻才接班。探针 P04/P05 证明此前调用一律 `HANDOVER_NOT_ACCEPTED` |
| 柜台 cab-19 / 读取台 operator | `cred-cabinet` / `cred-operator` | T+19 收机；T+24 台开放且到 `readbackEarliest` 可读回；清除必须有家属授权；换绑必须在清除后；发放必须在换绑后且有实领回执 | 分支一 T+22 凭摘要 waiver 清除换绑发放；分支二 T+24 读回、T+25 凭完整签收清除换绑、T+26 发放 |
| 借用人 B | `cred-B`（属 family-B） | T+20 到柜并可同意晚窗；T+22 申请/改约；只有 A 完成清除+绑定到 family-B 后才能凭回执取机 | 分支一 T+22 实领（`caught-or-early`）；分支二 T+22 接受改约、T+26 实领（`missed-or-rebooked-late`） |
| 借用人 C / 备用 R | `cred-C`；R 的 T+26 实物来件 | R 在 **T+26 实物到柜**前不可分配；T+27 C 请求后可分配 R，T+28 经绑定+实领完成 | 两个分支中 A 都归 B 一次；C 由 R 满足，证明"本轮只有 A 可用、备用等晚班"的约束 |

另外，题目允许的第二种家庭侧路径——"原腕带断连时，家庭仍可从已有凭据办理求助核对，**或由另一位已实际接班的看护员继续处理已明确的事项**"——分别由 P08（断连后凭据核对成功）与 P15/P04（care-2 接班后可继续、接班前被拒）覆盖。

## 五、为什么设备实物、人员接班、家庭查证会给出不同结果

1. **三套事实的时间点不同。** 实物链的关键刻是"回执发生刻"（收机 T+19、读回 T+24、清除 T+22/T+25、换绑 T+22/T+25、实领 T+22/T+26、R 到柜 T+26）；接班权的生效刻是 `caretaker-accept`（分支一 T+21、分支二 T+24）；家庭查证深度由家属 T+21 的选择决定。同一事件流里三者可以在同一刻先后发生，但任何一个账本的状态都不能替代另一个。
2. **"拿到腕带"是实物事件，不是授权事件。** 柜台 T+19 收到 A 只改变占有；care-2 T+21 到场也只是在场。服务用独立的 `handover.acceptedBy/acceptedAt/scope` 约束看护员动作，探针证明未接班的 `caregiver-continue` 被拒。
3. **家庭查证不依赖设备链路，但记录深度受设备本地状态约束。** 摘要与签收副本在家庭凭据侧，A 断连照样可查；最后一次按钮记录按契约 `local-only-until-readback` 只在 A 内。于是：
   - 选摘要接班 = 家属在**知道且书面接受**缺项的情况下授权清除；T+21 登记后，T+22 清除使末条永久灭失，账号里只保留旧会话摘要与 `explicitMissing` 缺项。系统不会在清除后假装还能补找。
   - 选留机 = 保留实物占用直到 T+24 读回、T+25 完整签收；原文进入 family-A 且标记 `family-A-only`，随后才清除换绑。
4. **换绑是账号隔离边界，清除是换绑前置。** `binding-changed` 守卫要求 `wipe-verified`（对曾有本地未读记录的 A）；家庭记录按 `familyId` 物理分库存放，换绑只追加新纪元与新家庭自己的绑定/领取记录。两个分支的自动核验都断言 `family-B` 记录中不存在任何 `residentId=E1/familyId=family-A` 条目；`family-B` 直接查 CASE-E1 视图被 `CREDENTIAL_DENIED`（P09）。
5. **同一设备排他，且保留占用优先于发放。** 留机路径 T+21–T+25 `recordHoldActive=true`，此时对 B 的实领尝试返回 `RECORD_HOLD_ACTIVE`（P01）；已发放的 A 再给 C 返回 `DEVICE_ALREADY_ISSUED`（P14）。本轮早期 R 尚未到柜（T+26），唯一同类设备 A 的可用性被 E1 未确认记录决定——这就是 B 的出行结果在两个分支间分叉（T+22 赶得上 / T+26 错过）的根本原因，而不是"谁手快"或"预约先后"。

## 六、守卫错误码

| code | 触发条件 |
| --- | --- |
| `CREDENTIAL_DENIED` | 凭据缺失/无效，或凭据 owner 与操作角色不符，或跨家庭查案件 |
| `HANDOVER_NOT_ACCEPTED` | care-2 未完成 `caretaker-accept`，或动作刻早于接班刻 |
| `HANDOVER_ALREADY_RECORDED` | CASE-E1 已由其他看护员显式接班 |
| `DECISION_ALREADY_RECORDED` | 同一分支重复登记家属选择 |
| `RECEIPT_CONDITIONS_NOT_MET` | 回执与路径/读回状态不匹配，或重复签收 |
| `NO_LOCAL_RECORD` / `READBACK_TOO_EARLY` / `READBACK_DESK_CLOSED` | 读回前置不满足（无本地记录 / 早于 T+24 / 读取台未开） |
| `RECORD_HOLD_ACTIVE` | 设备仍承担未确认记录保留义务时试图发放 |
| `WIPE_NOT_AUTHORIZED` | 清除前既无"摘要+接受缺项"登记，也无读回后完整签收 |
| `WIPE_ALREADY_DONE` / `DEVICE_ISSUED_CANNOT_WIPE` | 重复清除 / 设备已在借用人手中 |
| `BIND_REQUIRES_WIPE` | 有旧本地记录的设备未清除就换绑，或借用登记缺失 |
| `BIND_LOAN_REQUIRED` | 换绑目标家庭没有对应借戴登记 |
| `PICKUP_REQUIRES_BINDING` / `PICKUP_LOAN_MISMATCH` | 实领前未绑定到该借用人家庭 / 绑定借据不一致 |
| `DEVICE_ALREADY_ISSUED` | 同一设备已有领取回执/在借占用，或已发放设备再做变更 |
| `NO_AVAILABLE_DEVICE` | 分配评估无候选（报告/分配接口中以候选 blockers 表达） |

`src/domain/probes.mjs` 中的 17 个探针把上述红线变成可执行用例（12 个拒绝 + 5 个放行/断言），`npm run demo` 与 `npm test` 都会运行。

## 七、HTTP API 摘要

```bash
npm start                         # 127.0.0.1:3000
curl -s localhost:3000/api/health
curl -s -X POST localhost:3000/api/replay -H 'content-type: application/json' \
  -d '{"branch":"all","continueWithStandby":true}' | jq '.runs[].checks'
curl -s -X POST localhost:3000/api/runs -H 'content-type: application/json' -d '{"branch":1}'
# → { runId, snapshot }
curl -s -X POST localhost:3000/api/runs/<runId>/commands -H 'content-type: application/json' \
  -d '{"command":"family-verify-summary","credential":"cred-family-A"}'
curl -s localhost:3000/api/runs/<runId>/accounts/family-B/records
curl -s 'localhost:3000/api/runs/<runId>/allocation?loanId=LOAN-C&at=28'
```

命令名见 `src/server.mjs` 的 `COMMAND_NAMES`（20 个）。守卫失败返回 HTTP 403（凭据）或 409（业务状态），响应体带稳定 `code` 与 `details`。`POST /api/replay` 是无状态回放；`POST /api/runs` 创建内存会话，可在回放终态上继续调用命令做交互式核验（进程重启即清空，符合"本地临时服务"边界）。

## 八、代码结构

```
src/
  domain/
    errors.mjs       # DomainError 与稳定错误码
    mock-data.mjs    # 合成资料：时钟/班次/凭据/家庭/住户/看护员/设备/借据/摘要
    events.mjs       # scenario 事件归一化、同刻排序、维度归类
    engine.mjs       # HandoverService：三/四条账本状态机、全部守卫、命令面、查询与分配评估
    replay.mjs       # 加载 handover-scenario.json、两分支独立回放、R→C 续办
    report.mjs      # 对账报告、33 项终态核验、跨分支对照、文本格式化
    probes.mjs       # 17 个红线探针（拒绝/放行）
  demo.mjs           # npm run demo 入口（导出 runDemo，CLI 测试复用）
  server.mjs         # 零依赖 HTTP 服务（createServer/startServer，测试用临时端口）
  fixture-validator.mjs / validate-fixture.mjs   # 原有资料结构校验
  validate-handover.mjs                          # 场景可回放性 + 终态核验
test/
  fixtures.test.mjs          # 原有契约测试
  engine-branches.test.mjs   # 两分支终态/排序/隔离/共同来件
  invariants.test.mjs        # 守卫与红线（含全部探针汇总）
  api.test.mjs               # HTTP 端到端（临时端口 + fetch）
  demo-cli.test.mjs          # 子进程跑 demo 与 validate:handover
```

## 九、与既有资料包的关系

`fixtures/scenario.json` 仍是"设备消息资料契约"（只校验结构、不下业务结论）；`handover-scenario.json` 是本服务的**场景规格与回放脚本**，其中两个分支的事件序列被引擎逐条执行并由守卫与 `verifyBranchRun` 核验。服务没有修改这两份资料，只新增运行时、测试与文档。所有标识、时间、数值、人物均为合成数据。
