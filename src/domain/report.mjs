// 把一次分支回放整理成“谁在何时能继续处理 + 三条账本为何不同结果”的对账报告，
// 并提供可被 CLI 与测试共用的终态核验清单。

import { dimensionOf } from "./events.mjs";
import { shiftAt, drillToISO, tickLabel } from "./mock-data.mjs";

function short(text, n = 96) {
  const s = String(text ?? "");
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function auditIndex(run, kind, object) {
  return run.service.state.audit.findIndex((a) => a.kind === kind && (!object || a.object === object));
}

export function buildReconciliation(run) {
  const s = run.service.state;
  const c = s.cases["CASE-E1"];
  const a = s.devices["bracelet-A"];
  const r = s.devices["bracelet-R"];
  const loanB = s.loans["LOAN-B"];
  const loanC = s.loans["LOAN-C"];

  const timeline = run.applied.map(({ event, changes }, i) => ({
    order: i + 1,
    at: event.at,
    tick: tickLabel(event.at),
    shift: shiftAt(event.at),
    dimension: dimensionOf(event.kind),
    kind: event.kind,
    actor: event.actor ?? "—",
    object: event.object ?? "—",
    source: event.source,
    effect: changes[0] ?? "",
  }));

  const terminal = {
    deviceA: {
      id: a.id, label: a.label, link: a.link, phase: a.phase,
      physicalCustodian: a.physicalCustodian, location: a.location,
      receivedAt: a.receivedAt, offlineAt: a.offlineAt,
      localLogRemaining: a.localLog.map((x) => x.recordId),
      readback: a.readback ? { at: a.readback.at, records: a.readback.records.map((x) => x.recordId) } : null,
      wipe: a.wipe ? { at: a.wipe.at, authorization: a.wipe.authorization, erasedRecordIds: a.wipe.erasedRecordIds } : null,
      binding: a.binding, pickup: a.pickup, activeLoanId: a.activeLoanId,
    },
    deviceR: {
      id: r.id, phase: r.phase, arrivedAt: r.arrivedAt,
      binding: r.binding, pickup: r.pickup, activeLoanId: r.activeLoanId,
    },
    caseE1: {
      status: c.status, openedAt: c.openedAt, path: c.path,
      decision: c.familyDecision, receipt: c.receipt, missingLog: c.missingLog,
      handover: c.handover,
      familyAVisibleRecordKinds: s.families["family-A"].records.map((x) => `${x.at ?? "?"}:${x.kind}`),
      familyBRecordKinds: s.families["family-B"].records.map((x) => `${x.at ?? "?"}:${x.kind}`),
      familyCRecordKinds: s.families["family-C"].records.map((x) => `${x.at ?? "?"}:${x.kind}`),
    },
    loans: { B: loanB, C: loanC },
    verifications: s.verifications,
    caregiverActions: s.caregiverActions,
  };

  const whoCanAct = buildWhoCanAct(run);
  return { branchIndex: run.branchIndex, branchLabel: run.branchLabel, expectedUserVisibleResults: run.branch.expectedUserVisibleResults, timeline, terminal, whoCanAct };
}

function buildWhoCanAct(run) {
  const s = run.service.state;
  const c = s.cases["CASE-E1"];
  const a = s.devices["bracelet-A"];
  const r = s.devices["bracelet-R"];
  const loanB = s.loans["LOAN-B"];
  const branch = run.branchIndex;
  const rows = [];

  rows.push({
    actor: "旧住户家属 family-A（凭据 cred-family-A）",
    channel: "已有签收摘要副本 + 家庭账号；走凭据查证，不要求腕带在线",
    canFrom: "演练前摘要已签收（T+10 登记）；T+17 A 断连后仍可核对",
    can: [
      "凭凭据核见已签收求助摘要与服务端已知呼叫记录",
      "查询 CASE-E1 状态与签收回执",
      "在 T+21 二选一登记：按摘要接班（书面接受末条永久缺项）或要求保留原机读回",
      "条件满足后签署回执（分支一 T+25 缺项回执；分支二 T+25 完整回执）",
    ],
    actual: branch === 0
      ? "T+20 确认摘要可见 → T+21 登记按摘要接班并接受缺项 → T+25 签署 signed-case-receipt-with-missing-log；账号最终只有摘要、呼叫事实与明确缺项标记"
      : "T+20 确认摘要可见 → T+21 要求读回原日志 → T+25 签署 signed-case-receipt-complete；读回末条 BTN-A-LAST-0007 仅入 family-A",
  });

  rows.push({
    actor: "接班看护员 care-2（工牌凭据 cred-care-2）",
    channel: "到岗事实 + 显式 caretaker-accept（scope=CASE-E1 两项明确事项）",
    canFrom: c.handover.acceptedAt ? `T+${c.handover.acceptedAt} 完成接班登记起` : "尚未接班",
    can: [
      "在已承接 scope 内继续协调 E1 求助事项、记录跟进（caregiver-continue）",
      "不能仅凭 T+21 到场、柜台收机或拿到腕带就处理 E1 全部事项",
    ],
    actual: branch === 0
      ? "T+21 与家属选择同刻完成 caretaker-accept（先登记后动作排序），自 T+21 起可继续处理明确事项"
      : "T+21 仅 oncoming-caretaker-arrived（到场）；T+24 读回同刻才 caretaker-accept，自 T+24 起获得 scope 内处理权",
  });

  rows.push({
    actor: "发放柜台 cab-19 / 读取台 operator（值班凭据）",
    channel: "实物台账 + 读取台；每个动作都要满足前置守卫并留回执",
    canFrom: "T+19 收机；读取台 T+24 开放且满足 readbackEarliest",
    can: [
      "T+19 接收送回清洁的 A（仅改变实物占有）",
      "T+24 读回 A 本地末条（需台开放、记录仍在机内）",
      "凭家属授权执行 wipe-verified（摘要缺项授权或完整签收授权）",
      "清除后办理 binding-changed；凭 physical-pickup-receipt 交付实物",
    ],
    actual: branch === 0
      ? `T+22 依次 清除(授权@T+21摘要 waiver) → 换绑 family-B → B 实领；A 未做读回`
      : `T+24 读回 → T+25 完整签收后 清除 → 换绑；T+26 B 实领`,
  });

  rows.push({
    actor: "临时借用人 B（凭据 cred-B，家庭 family-B）",
    channel: "借戴登记 + 改约同意 + 新家庭绑定 + 实物领取回执",
    canFrom: `T+20 到柜并同意晚窗 [${loanB.consentWindow?.[0]},${loanB.consentWindow?.[1]}]；原出门截止 T+${loanB.tripDeadlineAt}`,
    can: [
      "申请支持同类提醒（care-reminder）的腕带",
      "同意改约晚领（同意本身不转移设备占有）",
      "在 A 完成清除并绑定到 family-B 后，凭实领回执取机",
    ],
    actual: branch === 0
      ? `T+22 完成实领 A（T+${loanB.pickupAt} ≤ 出门截止 T+${loanB.tripDeadlineAt}）→ 演练时钟上赶得上原出门；T+20 的晚窗同意作为后备未触发`
      : `T+22 接受改约；因 A 留机读回，T+26 才实领（晚于 T+${loanB.tripDeadlineAt} 且在 [25,29] 窗内）→ 错过原出门这一趟`,
  });

  rows.push({
    actor: "第二位借用人 C 与备用腕带 R",
    channel: "晚班实物来件 T+26（availableForIssue=26）+ 借用请求 T+27",
    canFrom: "R 于 T+26 实物到柜后才可发放；T+27 C 申请",
    can: ["在 A 已被 B 占用的情况下由 R 满足同类提醒借用", "T+28 续办：R 绑定 family-C 并由 C 实领（见回放 continuation）"],
    actual: `R 终态：${r.pickup ? `T+${r.pickup.at} 由 ${r.pickup.actor} 实领（${r.pickup.receiptId}）` : "已到柜可用，等待办理"}；A 始终只交付给 B 一次`,
  });

  return rows;
}

export function verifyBranchRun(run) {
  const s = run.service.state;
  const c = s.cases["CASE-E1"];
  const a = s.devices["bracelet-A"];
  const loanB = s.loans["LOAN-B"];
  const checks = [];
  const add = (id, desc, ok, detail = "") => checks.push({ id, desc, ok: !!ok, detail });
  const b = run.branchIndex;

  const expectedAudit = run.events.length + (run.continuation?.length ?? 0);
  add("replay-all-events", `分支${b + 1} 全部 ${run.events.length} 个脚本事件${run.continuation ? ` + ${run.continuation.length} 个续办事件` : ""}按时钟排序入账`,
    s.audit.length === expectedAudit, `audit=${s.audit.length}, expected=${expectedAudit}`);

  // 三条账本的基础排他/隔离不变量（两个分支都必须成立）。
  add("physical-pickup-once", "腕带 A 只有一次实物领取回执且持有人为 B",
    a.pickup?.actor === "B" && a.activeLoanId === "LOAN-B" && a.phase === "issued",
    `pickup=${JSON.stringify(a.pickup ?? null)}`);
  const wipeIdx = auditIndex(run, "wipe-verified", "bracelet-A");
  const bindIdx = auditIndex(run, "binding-changed", "bracelet-A");
  const pickIdx = auditIndex(run, "physical-pickup-receipt", "bracelet-A");
  add("order-wipe-bind-pickup", "同刻链路顺序：清除验证 → 新家庭绑定 → 实领回执",
    wipeIdx >= 0 && bindIdx > wipeIdx && pickIdx > bindIdx,
    `audit 位置 wipe=${wipeIdx + 1}, bind=${bindIdx + 1}, pickup=${pickIdx + 1}`);
  add("binding-epoch-is-new-family", "A 当前绑定属于 family-B/B 且纪元晚于旧绑定",
    a.binding?.familyId === "family-B" && a.binding?.residentId === "B" && /family-B-\d+$/.test(a.binding?.epoch ?? ""),
    a.binding?.epoch);
  const bRecords = s.families["family-B"].records;
  const leak = bRecords.some((r) => r.familyId === "family-A" || r.residentId === "E1");
  add("no-old-activity-in-new-account", "新家庭 family-B 账号中不出现 E1/旧家庭的任何个人活动",
    !leak, `family-B 记录 kinds=${bRecords.map((r) => r.kind).join(",") || "(空)"}`);
  const aRecords = s.families["family-A"].records;
  add("old-family-keeps-own-records", "family-A 保留自己的摘要与 CASE-E1 记录",
    aRecords.some((r) => r.kind === "signed-help-summary") && aRecords.some((r) => r.familyId === "family-A"),
    `family-A 记录数=${aRecords.length}`);
  add("caregiver-accept-is-explicit", "care-2 的处理权只来自 caretaker-accept 且 scope 明确",
    c.handover.acceptedBy === "care-2" && c.handover.scope.includes("CASE-E1:help-coordination"),
    `acceptedAt=T+${c.handover.acceptedAt}`);
  add("family-credential-channel-offline", "T+20 摘要可见性核对已入账（A 于 T+17 断连）",
    s.verifications.some((v) => v.channel === "existing-family-credential" && v.at === 20),
    `verifications=${s.verifications.length}`);
  add("standby-R-and-C-shared-followup", "共同来件已处理：R T+26 到柜、C T+27 请求",
    s.devices["bracelet-R"].arrivedAt === 26 && s.loans["LOAN-C"].requestedAt === 27,
    `R.arrivedAt=${s.devices["bracelet-R"].arrivedAt}, C.requestedAt=${s.loans["LOAN-C"].requestedAt}`);

  if (b === 0) {
    add("b1-family-summary-choice", "分支一：家属 T+21 登记按摘要接班并明确接受缺项",
      c.familyDecision?.choice === "summary-with-missing-log" && c.familyDecision.at === 21
        && c.familyDecision.acknowledgedMissingLog === true, JSON.stringify(c.familyDecision));
    add("b1-receipt-missing-log", "分支一：T+25 签署含明确缺项的回执并闭环",
      c.receipt?.kind === "signed-case-receipt-with-missing-log" && c.receipt.at === 25
        && c.receipt.explicitMissing?.recoverable === false && c.status === "closed-summary-missing-log",
      c.receipt?.kind);
    add("b1-wipe-authorized-by-waiver", "分支一：T+22 凭摘要缺项授权清除，A 未读回且本地已空",
      a.wipe?.at === 22 && a.wipe.authorization?.basis === "family-summary-waiver"
        && a.readback === null && a.localLog.length === 0,
      `wipeAt=${a.wipe?.at}, readback=${a.readback ? "yes" : "no"}`);
    add("b1-fast-pickup-before-trip-deadline", "分支一：B T+22 实领，早于 T+23 出门截止（当窗可赶上）",
      loanB.pickupAt === 22 && loanB.tripOutcome === "caught-or-early", `pickupAt=${loanB.pickupAt}, outcome=${loanB.tripOutcome}`);
    add("b1-care-accepted-at-21", "分支一：care-2 于 T+21 完成接班", c.handover.acceptedAt === 21, `acceptedAt=${c.handover.acceptedAt}`);
    add("b1-no-readback-record-in-family-A", "分支一：family-A 查不到末条原文，只有明确缺项标记",
      !aRecords.some((r) => r.kind === "device-local-button-readback")
        && c.receipt.explicitMissing.recordId === "BTN-A-LAST-0007",
      "末条以 explicitMissing 形式登记为不可补找");
  } else {
    add("b2-family-readback-choice", "分支二：家属 T+21 选择保留原机读回",
      c.familyDecision?.choice === "require-readback" && c.familyDecision.at === 21, JSON.stringify(c.familyDecision));
    add("b2-readback-last-button", "分支二：T+24 读回 BTN-A-LAST-0007",
      a.readback?.at === 24 && a.readback.records.some((r) => r.recordId === "BTN-A-LAST-0007"),
      JSON.stringify(a.readback?.records?.map((r) => r.recordId)));
    add("b2-complete-receipt", "分支二：T+25 完整签收并闭环",
      c.receipt?.kind === "signed-case-receipt-complete" && c.receipt.at === 25 && c.status === "closed-complete",
      c.receipt?.kind);
    add("b2-wipe-after-complete-receipt", "分支二：T+25 凭完整签收清除，末条已先入 family-A",
      a.wipe?.at === 25 && a.wipe.authorization?.basis === "family-complete-receipt" && a.localLog.length === 0,
      `wipeAt=${a.wipe?.at}`);
    add("b2-late-pickup-misses-trip", "分支二：B T+22 改约、T+26 实领，错过 T+23 原出门且在 [25,29] 窗内",
      loanB.lateAcceptedAt === 22 && loanB.pickupAt === 26 && loanB.tripOutcome === "missed-or-rebooked-late",
      `lateAt=${loanB.lateAcceptedAt}, pickupAt=${loanB.pickupAt}, outcome=${loanB.tripOutcome}`);
    add("b2-care-accepted-at-24", "分支二：care-2 于 T+24 读回同刻完成接班", c.handover.acceptedAt === 24, `acceptedAt=${c.handover.acceptedAt}`);
    add("b2-readback-visible-only-to-family-A", "分支二：读回末条仅写入 family-A，family-B 仍无 E1 内容",
      aRecords.some((r) => r.kind === "device-local-button-readback" && r.recordId === "BTN-A-LAST-0007" && r.visibleTo === "family-A-only")
        && !bRecords.some((r) => r.kind === "device-local-button-readback"),
      "readback 记录作用域 family-A-only");
  }

  if (run.continuation) {
    const r = s.devices["bracelet-R"];
    add("continuation-C-gets-R", "续办：C T+28 绑定并实领备用 R，A 仍只归 B",
      r.binding?.familyId === "family-C" && r.pickup?.actor === "C" && r.activeLoanId === "LOAN-C"
        && a.pickup?.actor === "B",
      `R.pickup=${r.pickup?.actor}@T+${r.pickup?.at}`);
  }
  return checks;
}

// ---------------- 文本报告 ----------------

function line(width = 78, ch = "─") {
  return ch.repeat(width);
}

export function formatRunReport(run) {
  const rep = run.report;
  const out = [];
  out.push(line(84, "═"));
  out.push(` ${rep.branchLabel}`);
  out.push(line(84, "═"));
  out.push(` 场景预期（handover-scenario.json）：${rep.expectedUserVisibleResults}`);
  out.push("");
  out.push("【统一演练时钟时间线】（同刻顺序：签收/选择登记 → 接班登记 → 观测请求 → 实物回执）");
  for (const t of rep.timeline) {
    const iso = drillToISO(t.at);
    const ts = iso ? iso.replace("T", " ").slice(0, 16) + "Z（合成时钟映射）" : "";
    out.push(` T+${String(t.at).padStart(2, "0")} ${t.shift.padEnd(4)} [${t.dimension.padEnd(4)}] ${t.kind}`);
    out.push(`        ${t.actor} → ${t.object}${t.source !== "before" && t.source !== "common" ? `（${t.source}）` : ""}`);
    out.push(`        ↳ ${short(t.effect, 110)}  [${ts}]`);
  }
  if (run.continuation) {
    out.push(" T+28 晚班续办（脚本外、同一守卫）：binding-changed C→bracelet-R；physical-pickup-receipt C→bracelet-R");
  }
  out.push("");
  out.push("【终态：三条账本分别取证】");
  const t = rep.terminal;
  out.push(` · 设备实物 A：phase=${t.deviceA.phase}，占有=${t.deviceA.physicalCustodian}/${t.deviceA.location}`);
  out.push(`   断连 T+${t.deviceA.offlineAt}；读回=${t.deviceA.readback ? `T+${t.deviceA.readback.at} ${t.deviceA.readback.records.join(",")}` : "未读回"}；`
    + `清除=${t.deviceA.wipe ? `T+${t.deviceA.wipe.at}（授权 ${t.deviceA.wipe.authorization.basis}）` : "未清除"}；`
    + `本地剩余=${t.deviceA.localLogRemaining.length}`);
  out.push(`   绑定=${t.deviceA.binding?.familyId}/${t.deviceA.binding?.residentId} @${t.deviceA.binding?.epoch}（T+${t.deviceA.binding?.changedAt}）；`
    + `实领=${t.deviceA.pickup ? `T+${t.deviceA.pickup.at} ${t.deviceA.pickup.actor} ${t.deviceA.pickup.receiptId}` : "无"}`);
  out.push(` · 设备实物 R：phase=${t.deviceR.phase}，到柜 T+${t.deviceR.arrivedAt}，`
    + (t.deviceR.pickup ? `已由 ${t.deviceR.pickup.actor} T+${t.deviceR.pickup.at} 实领` : "在柜可用"));
  out.push(` · 人员接班 CASE-E1：status=${t.caseE1.status}，path=${t.caseE1.path}`);
  out.push(`   家属选择=${t.caseE1.decision?.choice}@T+${t.caseE1.decision?.at}；`
    + `care-2 到场=T+${t.caseE1.handover.arrivalAt}，显式接班=T+${t.caseE1.handover.acceptedAt}；scope=[${t.caseE1.handover.scope.join(", ")}]`);
  out.push(`   家属回执=${t.caseE1.receipt?.kind}@T+${t.caseE1.receipt?.at}（complete=${t.caseE1.receipt?.complete}）`);
  out.push(`   末条记录=${t.caseE1.missingLog.status} / ${t.caseE1.missingLog.recordId}`);
  out.push(` · 家庭查证/账号：family-A 可见 [${t.caseE1.familyAVisibleRecordKinds.join(" | ")}]`);
  out.push(`   family-B 可见 [${t.caseE1.familyBRecordKinds.join(" | ") || "空（无任何 E1 旧活动）"}]`);
  out.push(`   family-C 可见 [${t.caseE1.familyCRecordKinds.join(" | ") || "空"}]`);
  out.push(` · 借戴 LOAN-B：status=${t.loans.B.status}，同意晚窗@T+${t.loans.B.consentLateAt}，改约@T+${t.loans.B.lateAcceptedAt ?? "—"}，`
    + `实领@T+${t.loans.B.pickupAt ?? "—"}，出行结果=${t.loans.B.tripOutcome}`);
  out.push(` · 借戴 LOAN-C：status=${t.loans.C.status}，请求@T+${t.loans.C.requestedAt}`);
  out.push("");
  out.push("【谁在何时能继续处理】");
  for (const row of rep.whoCanAct) {
    out.push(` ▸ ${row.actor}`);
    out.push(`   通道：${row.channel}`);
    out.push(`   起算：${row.canFrom}`);
    for (const can of row.can) out.push(`   - ${can}`);
    out.push(`   本分支实际：${row.actual}`);
  }
  out.push("");
  out.push("【不变量核验】");
  for (const chk of run.checks) {
    out.push(` ${chk.ok ? "✓" : "✗"} [${chk.id}] ${chk.desc}${chk.ok ? "" : `  >>> ${chk.detail}`}`);
  }
  out.push("");
  return out.join("\n");
}

export function buildCrossComparison(runs) {
  const [r0, r1] = runs;
  const s0 = r0.service.state;
  const s1 = r1.service.state;
  const c0 = s0.cases["CASE-E1"];
  const c1 = s1.cases["CASE-E1"];
  const rows = [
    ["家属选择", `T+${c0.familyDecision.at} 按摘要接班，接受缺末条`, `T+${c1.familyDecision.at} 保留原机要求读回`],
    ["家庭签收", `T+${c0.receipt.at} ${c0.receipt.kind}`, `T+${c1.receipt.at} ${c1.receipt.kind}`],
    ["care-2 实际接班", `T+${c0.handover.acceptedAt}（T+21 到场同刻登记）`, `T+${c1.handover.acceptedAt}（T+21 仅到场，T+24 登记）`],
    ["最后按钮记录", "未读回；T+22 清除时擦除，仅留明确缺项", `T+24 读回 ${s1.devices["bracelet-A"].readback.records.map((r) => r.recordId).join(",")}，仅入 family-A`],
    ["清除授权 / 时刻", `${s0.devices["bracelet-A"].wipe.authorization.basis} @T+${s0.devices["bracelet-A"].wipe.at}`, `${s1.devices["bracelet-A"].wipe.authorization.basis} @T+${s1.devices["bracelet-A"].wipe.at}`],
    ["A 换绑 family-B", `T+${s0.devices["bracelet-A"].binding.changedAt}`, `T+${s1.devices["bracelet-A"].binding.changedAt}`],
    ["B 实际领回 A", `T+${s0.loans["LOAN-B"].pickupAt}（${s0.loans["LOAN-B"].tripOutcome}；截止 T+23）`, `T+${s1.loans["LOAN-B"].pickupAt}（${s1.loans["LOAN-B"].tripOutcome}；晚窗 [25,29]）`],
    ["B 原出门这一趟", "T+22 取机早于 T+23，当窗路径赶得上", "T+26 取机晚于 T+23，已错过，按同意改约"],
    ["A 实物终占有", `B（${s0.devices["bracelet-A"].pickup.receiptId}）`, `B（${s1.devices["bracelet-A"].pickup.receiptId}）`],
    ["新家庭账号可见旧活动", "无（family-B 记录仅绑定/领取）", "无（family-B 记录仅绑定/领取）"],
  ];
  return rows;
}

export function formatCrossComparison(runs) {
  const rows = buildCrossComparison(runs);
  const out = [];
  out.push(line(84, "═"));
  out.push(" 两分支对照：设备实物 / 人员接班 / 家庭查证为何给出不同结果");
  out.push(line(84, "═"));
  out.push(` ${"事项".padEnd(22)} | ${"分支一：摘要接班（当窗发放）".padEnd(40)} | 分支二：留机读回（改约晚领）`);
  out.push(line(84, "-"));
  for (const [k, a, b] of rows) {
    out.push(` ${k.padEnd(20)} | ${short(a, 38).padEnd(40)} | ${short(b, 40)}`);
  }
  out.push("");
  out.push(" 结论（三个维度互不替代）：");
  out.push(" 1) 设备实物只认真实来件与回执：收机、读回、清除验证、换绑、实领各有事件；");
  out.push("    家属同意晚领/改约只是登记，不转移占有；T+26 备用 R 到柜前，本轮唯一可用的");
  out.push("    同类型设备只有 A，而 A 的可用性由 E1 未确认记录决定。");
  out.push(" 2) 人员接班是显式授权：care-2 T+21 到场不等于承接 E1 事项；分支一 T+21 登记后");
  out.push("    可继续 scope 内事项，分支二直到 T+24 读回同刻才登记接班。柜台接过 A 更只是实物行为。");
  out.push(" 3) 家庭查证走已有凭据与账号：A T+17 断连不影响家属凭签收摘要核对；但最后一次按钮");
  out.push("    记录只在 A 本地——选摘要接班=书面接受永久缺项（登记后清除不可补找），选留机=");
  out.push("    T+24 读回并完整签收，原文只对 family-A 可见。");
  out.push(" 4) 账号绑定是隔离边界：先清除旧本地数据再换绑到 family-B；旧 E1 活动不复制、");
  out.push("    不迁移，两个分支的 family-B 账号都查不到任何 E1 记录。");
  out.push(" 5) 排他性：分支二 T+21–T+25 A 承担记录保留义务，此时向 B 发放 A 会被");
  out.push("    RECORD_HOLD_ACTIVE 拒绝（见守卫探针）；分支一在 T+21 取得缺项授权后，T+22");
  out.push("    同刻完成 清除→换绑→实领，B 在 T+23 出门截止前取机；分支二链路越过 T+23，");
  out.push("    B 按 T+20 的晚窗同意改约，T+26 实际领回，错过原出门。C 的请求由 T+26 到柜的 R 承接。");
  out.push("");
  return out.join("\n");
}
