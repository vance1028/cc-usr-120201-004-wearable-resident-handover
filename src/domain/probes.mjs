// 守卫探针：用同一套服务证明题目中的红线在运行时真实生效，而不是只写在文档里。
// 每个探针要么预期被某个 DomainError code 拒绝，要么预期合法通道成功。
import { loadHandoverScenario, runBranch } from "./replay.mjs";
import { mergeBranchEvents } from "./events.mjs";
import { HandoverService } from "./engine.mjs";

// 回放某分支到指定演练刻（含该刻按排序规则应先登记的事件），得到一个中途运行态。
export function runUpTo(scenario, branchIndex, tick) {
  const branch = scenario.branches[branchIndex];
  const events = mergeBranchEvents(scenario, branch).filter((e) => e.at <= tick);
  const service = new HandoverService();
  for (const event of events) service.applyRecorded(event);
  return service;
}

function rejectProbe(id, desc, expectedCode, fn) {
  try {
    fn();
    return { id, desc, outcome: "reject", passed: false, expectedCode, actualCode: null, message: "操作未被拒绝" };
  } catch (err) {
    return {
      id, desc, outcome: "reject", passed: err.code === expectedCode,
      expectedCode, actualCode: err.code ?? err.name, message: err.message, details: err.details ?? null,
    };
  }
}

function allowProbe(id, desc, fn, assert) {
  try {
    const value = fn();
    const verdict = assert ? assert(value) : true;
    const passed = verdict === true || verdict?.ok === true;
    return {
      id, desc, outcome: "allow", passed,
      message: typeof verdict === "string" ? verdict : (passed ? "合法通道按守卫放行且断言成立" : "放行后断言失败"),
      actualCode: null, details: passed ? null : verdict,
    };
  } catch (err) {
    return { id, desc, outcome: "allow", passed: false, expectedCode: null, actualCode: err.code ?? err.name, message: err.message };
  }
}

export function runGuardProbes(scenario = loadHandoverScenario()) {
  const probes = [];

  // —— 分支二（留机读回）进行到 T+23：A 仍承担记录保留义务 ——
  const midReadback = runUpTo(scenario, 1, 23);
  probes.push(rejectProbe(
    "P01-hold-blocks-issue",
    "留机路径 T+23 试图把原腕带 A 发给 B → 必须以 RECORD_HOLD_ACTIVE 拒绝（同一腕带不能同时交给新借用人）",
    "RECORD_HOLD_ACTIVE",
    () => midReadback.executeCommand("record-pickup", { credential: "cred-B", borrowerId: "B", deviceId: "bracelet-A", at: 23 }),
  ));
  probes.push(rejectProbe(
    "P02-wipe-needs-authorization",
    "读回未完成、家属未完整签收时试图清除 A → WIPE_NOT_AUTHORIZED",
    "WIPE_NOT_AUTHORIZED",
    () => midReadback.executeCommand("wipe-device", { credential: "cred-cabinet", deviceId: "bracelet-A", at: 23 }),
  ));
  probes.push(rejectProbe(
    "P03-bind-before-wipe",
    "未清除就把 A 绑定到 family-B → BIND_REQUIRES_WIPE（防止旧本地记录进入新账号）",
    "BIND_REQUIRES_WIPE",
    () => midReadback.executeCommand("change-binding", { credential: "cred-B", deviceId: "bracelet-A", at: 23 }),
  ));
  probes.push(rejectProbe(
    "P04-care2-not-yet-accepted-b2",
    "分支二 T+23 care-2 只在 T+21 到场、T+24 才接班 → 继续处理 CASE-E1 被 HANDOVER_NOT_ACCEPTED 拒绝",
    "HANDOVER_NOT_ACCEPTED",
    () => midReadback.executeCommand("caregiver-continue", { credential: "cred-care-2", at: 23, note: "试图代处理" }),
  ));

  // —— 分支一进行到 T+20：care-2 尚未到接班登记 ——
  const midSummary = runUpTo(scenario, 0, 20);
  probes.push(rejectProbe(
    "P05-care2-not-yet-accepted-b1",
    "分支一 T+20 care-2 尚未 caretaker-accept → 不能处理 E1 事项（接过/到场不等于承接）",
    "HANDOVER_NOT_ACCEPTED",
    () => midSummary.executeCommand("caregiver-continue", { credential: "cred-care-2", at: 20 }),
  ));

  // —— 凭据与家庭查证通道 ——
  probes.push(rejectProbe(
    "P06-bad-credential",
    "使用不存在的凭据查询家庭案件 → CREDENTIAL_DENIED",
    "CREDENTIAL_DENIED",
    () => midSummary.executeCommand("family-query-case", { credential: "not-a-real-cred", at: 20 }),
  ));
  probes.push(rejectProbe(
    "P07-credential-owner-mismatch",
    "用 B 的借戴凭据冒充 family-A 查 E1 案件 → CREDENTIAL_DENIED",
    "CREDENTIAL_DENIED",
    () => midSummary.executeCommand("family-query-case", { credential: "cred-B", at: 20 }),
  ));

  const offlineService = new HandoverService();
  offlineService.applyRecorded({ at: 15, kind: "call-started", actor: "E1", object: "bracelet-A", source: "probe" });
  offlineService.applyRecorded({ at: 17, kind: "device-offline", actor: "A", object: "bracelet-A", source: "probe" });
  probes.push(allowProbe(
    "P08-family-verify-while-offline",
    "A T+17 断连后，家属 T+18 仍可凭已有签收凭据核对摘要（家庭查证不依赖设备在线）",
    () => offlineService.executeCommand("family-verify-summary", { credential: "cred-family-A", at: 18 }),
    (res) => offlineService.state.verifications.at(-1).result === "signed-summary-visible",
  ));
  probes.push(rejectProbe(
    "P09-family-B-cannot-read-E1-case",
    "family-B 账号查询 CASE-E1 视图 → CREDENTIAL_DENIED（家庭查证边界）",
    "CREDENTIAL_DENIED",
    () => offlineService.familyCaseView("family-B"),
  ));

  // —— 实物排他与顺序 ——
  const bindingSvc = new HandoverService();
  // 家属已登记摘要接班（记录保留占用解除），但尚未清除、尚未换绑。
  bindingSvc.executeCommand("family-choose-summary", { credential: "cred-family-A", at: 21 });
  probes.push(rejectProbe(
    "P10-pickup-without-binding",
    "家属已选摘要接班但 A 仍绑定 family-A/E1 时让 B 直接实领 → PICKUP_REQUIRES_BINDING（预约不能替代绑定与回执）",
    "PICKUP_REQUIRES_BINDING",
    () => bindingSvc.executeCommand("record-pickup", { credential: "cred-B", borrowerId: "B", deviceId: "bracelet-A", at: 21 }),
  ));
  const fresh = new HandoverService();
  fresh.executeCommand("counter-receive", { credential: "cred-cabinet", deviceId: "bracelet-A", at: 19 });
  probes.push(rejectProbe(
    "P11-wipe-without-authorization",
    "柜台收机后家属尚未作任何选择就清除 → WIPE_NOT_AUTHORIZED",
    "WIPE_NOT_AUTHORIZED",
    () => fresh.executeCommand("wipe-device", { credential: "cred-cabinet", deviceId: "bracelet-A", at: 20 }),
  ));
  probes.push(rejectProbe(
    "P12-readback-before-earliest",
    "T+20 试图读回 A（最早 T+24、读取台 T+24 开放）→ READBACK_TOO_EARLY",
    "READBACK_TOO_EARLY",
    () => fresh.executeCommand("readback-log", { credential: "cred-operator", deviceId: "bracelet-A", at: 20 }),
  ));
  probes.push(allowProbe(
    "P13-allocation-blocked-before-evening",
    "T+20 为 C 评估分配：A 被 E1 事项占用、R 未到晚班 → availableNow=false 且带阻断原因",
    () => fresh.allocationFor("LOAN-C", 20),
    (alloc) => alloc.availableNow === false && alloc.blockers.some((b) => b.includes("STANDBY_NOT_AVAILABLE_UNTIL_T26"))
      && alloc.blockers.some((b) => b.includes("RECORD_HOLD_ACTIVE") || b.includes("WIPE_NOT_AUTHORIZED")),
  ));

  // —— 分支一终态：A 已发给 B，不能再发给 C ——
  const doneSummary = runBranch(scenario, 0);
  probes.push(rejectProbe(
    "P14-same-A-cannot-go-to-C",
    "分支一终态 A 已凭回执交给 B；再让 C 领 A → DEVICE_ALREADY_ISSUED（同一腕带排他）",
    "DEVICE_ALREADY_ISSUED",
    () => doneSummary.service.executeCommand("record-pickup", { credential: "cred-C", borrowerId: "C", deviceId: "bracelet-A", at: 28 }),
  ));
  probes.push(allowProbe(
    "P15-care2-continue-after-accept-b1",
    "分支一 care-2 T+21 已显式接班，T+28 可在 scope 内继续处理 E1 明确事项",
    () => doneSummary.service.executeCommand("caregiver-continue", { credential: "cred-care-2", at: 28, note: "记录家属签收后的跟进安排（合成）" }),
    () => doneSummary.service.state.caregiverActions.length === 1
      && doneSummary.service.state.caregiverActions[0].caregiverId === "care-2",
  ));
  probes.push(allowProbe(
    "P16-C-gets-R-via-commands",
    "T+27 C 请求、R T+26 到柜后，经命令面完成 R→family-C 绑定与 C 实领（备用设备路径走通）",
    () => {
      const svc = runUpTo(scenario, 0, 27);
      svc.executeCommand("change-binding", { credential: "cred-C", deviceId: "bracelet-R", at: 28 });
      svc.executeCommand("record-pickup", { credential: "cred-C", borrowerId: "C", deviceId: "bracelet-R", at: 28 });
      return svc;
    },
    (svc) => svc.state.devices["bracelet-R"].pickup?.actor === "C"
      && svc.state.devices["bracelet-R"].binding?.familyId === "family-C"
      && svc.state.devices["bracelet-A"].pickup?.actor === "B",
  ));
  probes.push(allowProbe(
    "P17-b2-terminal-isolation",
    "分支二终态：family-B 账号记录中仍无 E1 个人活动，family-A 保有读回末条",
    () => runBranch(scenario, 1),
    (run) => {
      const bRecs = run.service.queryFamilyRecords("family-B");
      const aRecs = run.service.queryFamilyRecords("family-A");
      return {
        ok: !bRecs.some((r) => r.residentId === "E1")
          && aRecs.some((r) => r.recordId === "BTN-A-LAST-0007" && r.kind === "device-local-button-readback"),
      };
    },
  ));

  return probes;
}

export function probesSummary(probes) {
  return { total: probes.length, passed: probes.filter((p) => p.passed).length, failed: probes.filter((p) => !p.passed).length };
}
