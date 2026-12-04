# 居家看护腕带资料包

本仓库保存一组可离线复现的设备消息契约与合成场景，用于在 Node.js 20 环境中开发和验证相关设备管理能力。资料不连接真实设备、企业账号或外部服务，也不含个人真实信息。

`fixtures/scenario.json` 包含设备、策略和按设备观察时间记录的消息；`docs/message-contract.md` 说明字段语义；`src/fixture-validator.mjs` 与测试只检查资料结构，不替业务系统作状态判断。合成事件只描述观测事实，不预先给出业务处理结论。

运行 `npm test` 可验证资料完整性，运行 `npm run validate` 可查看指定场景的结构校验结果。项目不需要下载第三方依赖。

## 补充合成办理示例

handover-scenario.json 提供两个共享 before 的合成回放，branches 每次单独使用。kind 对应值班岗或设备实际来件，时间以同一演练时钟记录。家属确认事项可转交和值班腕带真正交出分别取证。新住户已接受借用时，仍不能提前拿到旧人的设置；保留旧机用于求助核对会占掉这一份可用设备。

同一组合成来件在 handover-scenario.json 的 before 与 commonFollowup 中，时间为同一本地时钟，branches 分别记录两次独立办理。改约、实际领用或启动与后来收到的补报分别有来源，不能用预约状态替代实物证据。

## 本地交接/借戴服务（Node.js，零依赖）

在资料包之上新增了可运行的领域服务，把 `handover-scenario.json` 的两个分支回放到底，并强制区分四条独立证据链：**设备实物占有、看护员显式接班（scope 授权）、家属凭据查证、家庭账号绑定隔离**。完整设计、时间线、授权矩阵与"为何结果不同"的对账见 [`docs/handover-service.md`](docs/handover-service.md)。

```bash
npm test                  # 22 个测试：契约 + 两分支终态 + 17 项守卫探针 + HTTP API + CLI
npm run demo              # 终端回放两分支，打印时间线/终态/谁在何时能处理/跨分支对照/探针（全绿退出 0）
npm run validate:handover# 校验场景并回放，33 项终态核验
npm start                 # 启动本地 HTTP 服务（默认 127.0.0.1:3000，PORT 可覆盖）
```

关键不变量均由运行时守卫与测试保证：

- 看护员 `care-2` 到场（T+21）或柜台接过腕带都不等于承接旧住户 E1 的事项；只有 `caretaker-accept` 带明确 scope 后才能继续处理（分支一 T+21 起、分支二 T+24 起）。
- 家属凭已有签收凭据即可核对求助，腕带 T+17 断连不影响该通道；但最后一次按钮记录只在原腕带本地：选"按摘要接班"即书面接受永久缺项，清除后不可补找；选"保留实物读回"则 T+24 读回、T+25 完整签收，原文只入原家庭账号。
- 必须先 `wipe-verified` 才能把腕带绑定到新家庭；旧 E1 活动按 `familyId + bindingEpoch` 隔离，不会出现在 `family-B` 账号中。
- 记录保留期内同一腕带不能同时发给新借用人（`RECORD_HOLD_ACTIVE`）；同一设备不能二次实领（`DEVICE_ALREADY_ISSUED`）；备用腕带 R  T+26 才到柜，本轮早期唯一同类设备 A 的可用性由 E1 事项决定——因此摘要快通道下 B 于 T+22 当窗领回（早于 T+23 出门截止），留机通道下 B 按 T+20 的晚窗同意改约、T+26 实际领回并错过原出门；第二位借用人 C 由晚班 R 承接。

HTTP 面提供 `POST /api/replay`（无状态回放对账）、`POST /api/runs` + `POST /api/runs/:id/commands`（带运行态的命令面，20 个命令）、家庭记录隔离查询与分配评估；错误返回稳定 code（如 `RECORD_HOLD_ACTIVE`、`HANDOVER_NOT_ACCEPTED`、`BIND_REQUIRES_WIPE`、`CREDENTIAL_DENIED`）。全部资料为合成模拟，不提供诊疗判断。
