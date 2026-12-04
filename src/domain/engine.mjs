// 本地临时借戴与求助接班服务的领域运行时。
//
// 三条互相独立、各自取证的账本：
//   1) 设备实物台账 devices.*：只认实际来件/回执（收机、读回、清除验证、换绑、实领）。
//   2) 人员接班台账 cases.CASE-E1.handover / caregivers：到场或接过腕带都不授权，
//      只有 caretaker-accept 且带明确 scope 后，看护员才能继续处理该住户事项。
//   3) 家庭查证与账号台账 families.*.records / verifications / case.receipt：
//      家属凭已有凭据（已签收摘要）即可核对，不依赖腕带在线；个人记录按 familyId +
//      bindingEpoch 归属，换绑是隔离边界，旧活动绝不复制进新家庭账号。
//
// 所有业务守卫失败抛 DomainError（稳定 code）。回放与 HTTP 命令走同一个 applyRecorded。

import { CODE, fail } from "./errors.mjs";
import { MOCK, credentialById } from "./mock-data.mjs";

const clone = (value) => structuredClone(value);

function createInitialState() {
  const devices = {};
  for (const [id, seed] of Object.entries(MOCK.devices)) {
    devices[id] = {
      ...clone(seed),
      link: id === "bracelet-A" ? "online" : "stock",
      offlineAt: null,
      physicalCustodian: seed.initialCustodian,
      location: seed.initialLocation,
      phase: seed.initialPhase,
      receivedAt: null,
      arrivedAt: null,
      localLog: seed.seedLocalLastButton ? [clone(seed.seedLocalLastButton)] : [],
      localLogConfirmed: false,
      unreadConfirmedAt: null,
      readback: null,
      wipe: null,
      binding: clone(seed.initialBinding),
      bindingHistory: seed.initialBinding ? [{ to: clone(seed.initialBinding), at: null, reason: "initial" }] : [],
      boundLoanId: null,
      activeLoanId: null,
      pickup: null,
    };
  }

  const families = {};
  for (const [id, seed] of Object.entries(MOCK.families)) {
    families[id] = { ...clone(seed), records: clone(seed.seedRecords ?? []) };
  }

  const loans = {};
  for (const loan of MOCK.loans) loans[loan.id] = clone(loan);

  return {
    lastTick: 0,
    audit: [],
    verifications: [],
    caregiverActions: [],
    bindings: [],
    devices,
    families,
    loans,
    caregivers: clone(MOCK.caregivers),
    counter: { readbackDeskOpenAt: null },
    cases: {
      "CASE-E1": {
        caseId: MOCK.caseE1.caseId,
        residentId: MOCK.caseE1.residentId,
        familyId: MOCK.caseE1.familyId,
        summaryId: MOCK.caseE1.summaryId,
        status: "awaiting-family-confirmation",
        openedAt: null,
        syncedObservations: [],
        path: null, // "summary" | "readback"
        familyDecision: null,
        receipt: null,
        missingLog: {
          status: "present-on-device", // present-on-device | readback-requested | recovered | waived-erased | recovered-and-erased
          recordId: MOCK.devices["bracelet-A"].seedLocalLastButton.recordId,
          recoveredAt: null,
        },
        handover: {
          arrivalAt: null,
          acceptedBy: null,
          acceptedAt: null,
          scope: [],
        },
        statusHistory: [{ at: 0, status: "awaiting-family-confirmation", note: "演练初始" }],
      },
    },
  };
}

function caseE1(s) {
  return s.cases["CASE-E1"];
}

function familyOfActor(actor) {
  if (MOCK.families[actor]) return actor;
  return MOCK.residents[actor]?.familyId ?? null;
}

function addFamilyRecord(s, familyId, record) {
  const family = s.families[familyId];
  if (!family) fail(CODE.UNKNOWN_CASE, `未知家庭账号：${familyId}`);
  const full = { recordId: `REC-${familyId}-${family.records.length + 1}-${record.kind}`, at: s.lastTick, ...record };
  family.records.push(full);
  return full;
}

function setCaseStatus(s, c, status, note, at) {
  c.status = status;
  c.statusHistory.push({ at, status, note });
}

// 该设备上的未确认本地记录是否仍构成“实物保留占用”。
// 只有家属已选择按摘要接班（书面接受缺项）后，占用才转为“待清除”；
// 选择读回的路径必须等完整签收；尚未选择时，只要机内还有未读本地记录就必须保留。
export function recordHoldActive(s, device) {
  if (!device || device.id !== "bracelet-A") return false;
  const c = caseE1(s);
  if (c.path === "summary") return false;
  if (c.path === "readback") {
    return c.receipt?.kind !== "signed-case-receipt-complete";
  }
  return device.localLog.length > 0 && device.wipe === null;
}

// 评估某笔借戴在指定刻能否分配到支持同类提醒的设备。
// hardBlockers：现在就不能分配（已发放/记录保留占用/备用未到柜）；
// pendingSteps：设备可分配，但走到实物领取前还必须完成的步骤（清除验证、新家庭绑定）。
export function evaluateAllocation(s, loan, at) {
  const candidates = [];
  const blockers = [];
  for (const device of Object.values(s.devices)) {
    if (!device.supportsReminder) continue;
    const hardBlockers = [];
    const pendingSteps = [];
    if (device.activeLoanId || device.pickup) {
      hardBlockers.push(`${CODE.DEVICE_ALREADY_ISSUED}:${device.activeLoanId ?? device.pickup?.actor ?? "pickup"}`);
    }
    if (recordHoldActive(s, device)) {
      hardBlockers.push(`${CODE.RECORD_HOLD_ACTIVE}:${device.id}`);
    }
    if (device.id === "bracelet-R" && (at < (device.availableForIssueTick ?? 0) || !device.arrivedAt)) {
      hardBlockers.push(`STANDBY_NOT_AVAILABLE_UNTIL_T${device.availableForIssueTick}`);
    }
    if (hardBlockers.length === 0) {
      if (device.hadUnreadLocalLog && !device.wipe) {
        pendingSteps.push(`${CODE.WIPE_NOT_AUTHORIZED}:wipe-verified`);
      }
      if (!device.binding || device.binding.familyId !== loan.familyId || device.binding.residentId !== loan.borrowerId) {
        pendingSteps.push(`${CODE.BIND_REQUIRES_WIPE}:binding-${loan.familyId}/${loan.borrowerId}`);
      }
    }
    const allocatable = hardBlockers.length === 0;
    const readyForPickup = allocatable && pendingSteps.length === 0;
    candidates.push({
      deviceId: device.id, allocatable, readyForPickup,
      hardBlockers, pendingSteps,
      blockers: [...hardBlockers, ...pendingSteps],
    });
    for (const b of hardBlockers) blockers.push(`${device.id}:${b}`);
  }
  return {
    at, loanId: loan.id,
    availableNow: candidates.some((c) => c.allocatable),
    allocatableDevices: candidates.filter((c) => c.allocatable).map((c) => c.deviceId),
    readyDevices: candidates.filter((c) => c.readyForPickup).map((c) => c.deviceId),
    candidates, blockers,
  };
}

export function allocationHint(ac) {
  if (ac.availableNow) {
    const parts = ac.candidates
      .filter((c) => c.allocatable)
      .map((c) => `${c.deviceId}[实领前待办：${c.pendingSteps.join("、") || "无"}]`);
    return `分配候选：${parts.join("；")}`;
  }
  return `当前无可用设备：${ac.blockers.join("；")}`;
}

// ---------------- 事件处理器（回放与命令共用） ----------------

const handlers = {
  "call-started"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `call-started 引用未知设备：${ev.object}`);
    const c = caseE1(s);
    device.link = "online";
    device.lastSeenAt = ev.at;
    c.openedAt = c.openedAt ?? ev.at;
    c.syncedObservations.push({ at: ev.at, kind: "call-started", deviceId: device.id, actor: ev.actor });
    addFamilyRecord(s, c.familyId, {
      familyId: c.familyId, residentId: c.residentId, bindingEpoch: device.binding?.epoch ?? null,
      at: ev.at, kind: "help-call-started", title: "腕带 A 发起求助呼叫（服务端已收到）",
      detail: "合成事件；求助内容不做诊疗判断",
    });
    return [`T+${ev.at} ${device.id} 上报 call-started，CASE-E1 进入待家属确认`];
  },

  "device-offline"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `device-offline 引用未知设备：${ev.object}`);
    device.link = "offline";
    device.offlineAt = ev.at;
    return [`T+${ev.at} ${device.id} 断连（此后本地末条记录无法自动上传）`];
  },

  "physical-cabinet-received"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `physical-cabinet-received 引用未知设备：${ev.object}`);
    device.physicalCustodian = "counter";
    device.location = `cabinet-${device.cabinet}`;
    device.phase = "returned-for-cleaning";
    device.receivedAt = ev.at;
    return [`T+${ev.at} ${device.id} 实物送回 cab-${device.cabinet} 待清洁；仅实物台账变更，不触发 CASE-E1 人员接班`];
  },

  "borrower-arrived"(s, ev) {
    const loan = s.loans["LOAN-B"];
    loan.arrivedAt = ev.at;
    if (loan.status === "registered") loan.status = "arrived";
    return [`T+${ev.at} 借用人 B 到发放柜台（原出门需要设备，截止 T+${loan.tripDeadlineAt}）`];
  },

  "confirm-summary-visible"(s, ev) {
    const c = caseE1(s);
    if (!s.families[ev.actor]) fail(CODE.UNKNOWN_ACTOR, `未知家庭发起方：${ev.actor}`);
    s.verifications.push({
      seq: s.verifications.length + 1, at: ev.at, channel: "existing-family-credential",
      actor: ev.actor, caseId: c.caseId, credentialId: ev.credential ?? "cred-family-A",
      target: c.summaryId, result: "signed-summary-visible",
      deviceOnline: s.devices["bracelet-A"].link === "online",
    });
    return [`T+${ev.at} 家属 ${ev.actor} 凭已有凭据核见已签收摘要 ${c.summaryId}（设备链路状态：${s.devices["bracelet-A"].link}）`];
  },

  "confirm-unread-log-only-on-device"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `confirm-unread-log-only-on-device 引用未知设备：${ev.object}`);
    device.localLogConfirmed = true;
    device.unreadConfirmedAt = ev.at;
    return [`T+${ev.at} 柜台确认 ${device.id} 仍有仅存本机的最后按钮记录（${caseE1(s).missingLog.recordId}）`];
  },

  "borrower-can-accept-late-window"(s, ev) {
    const loan = s.loans["LOAN-B"];
    loan.consentLateAt = ev.at;
    loan.consentWindow = MOCK.residents.B.alternateWindow;
    if (loan.status === "registered" || loan.status === "arrived") loan.status = "late-consented";
    return [`T+${ev.at} B 预先同意晚些领取，可接受窗口 T+${loan.consentWindow[0]}–T+${loan.consentWindow[1]}（同意不是实领）`];
  },

  "oncoming-caretaker-arrived"(s, ev) {
    const caregiver = s.caregivers[ev.actor];
    if (!caregiver) fail(CODE.UNKNOWN_ACTOR, `未知看护员：${ev.actor}`);
    caregiver.arrivedAt = ev.at;
    caseE1(s).handover.arrivalAt = ev.at;
    return [`T+${ev.at} 接班看护员 ${ev.actor} 到岗（仅到场事实；未登记 caretaker-accept，不获得 CASE-E1 处理权）`];
  },

  "borrower-request-pickup"(s, ev) {
    const loan = s.loans["LOAN-B"];
    loan.requestedAt = ev.at;
    if (["registered", "arrived", "late-consented"].includes(loan.status)) loan.status = "requested";
    loan.allocationCheck = evaluateAllocation(s, loan, ev.at);
    return [`T+${ev.at} B 正式申请领用提醒设备；${allocationHint(loan.allocationCheck)}`];
  },

  "family-allow-summary-with-missing-log"(s, ev) {
    const c = caseE1(s);
    if (c.familyDecision) fail(CODE.DECISION_ALREADY_RECORDED, "家属已作出接班选择，同一办理不能重复登记", { at: c.familyDecision.at });
    c.familyDecision = {
      choice: "summary-with-missing-log", at: ev.at, actor: ev.actor,
      basis: "already-signed-help-summary", acknowledgedMissingLog: true,
      credentialId: ev.credential ?? "cred-family-A",
    };
    c.path = "summary";
    setCaseStatus(s, c, "summary-handover-registered", "家属确认按已签收摘要接班并接受末条记录永久缺项", ev.at);
    c.missingLog.status = "waived-pending-wipe";
    addFamilyRecord(s, c.familyId, {
      familyId: c.familyId, residentId: c.residentId, bindingEpoch: s.devices["bracelet-A"].binding?.epoch ?? null,
      at: ev.at, kind: "family-choice-summary-handover",
      title: "家属登记：按已签收摘要接班，明确接受最后按钮记录无法补找",
    });
    return [`T+${ev.at} 家属登记“按摘要接班 + 接受缺末条”，该选择同时构成清除授权（登记后不可再补找）`];
  },

  "family-request-original-log"(s, ev) {
    const c = caseE1(s);
    if (c.familyDecision) fail(CODE.DECISION_ALREADY_RECORDED, "家属已作出接班选择，同一办理不能重复登记", { at: c.familyDecision.at });
    c.familyDecision = {
      choice: "require-readback", at: ev.at, actor: ev.actor,
      basis: "retain-physical-device-until-readback", acknowledgedMissingLog: false,
      credentialId: ev.credential ?? "cred-family-A",
    };
    c.path = "readback";
    setCaseStatus(s, c, "readback-requested", "家属选择保留原机，要求读回最后一条记录后再交接", ev.at);
    c.missingLog.status = "readback-requested";
    s.devices["bracelet-A"].heldForCase = c.caseId;
    addFamilyRecord(s, c.familyId, {
      familyId: c.familyId, residentId: c.residentId, bindingEpoch: s.devices["bracelet-A"].binding?.epoch ?? null,
      at: ev.at, kind: "family-choice-require-readback",
      title: "家属登记：保留腕带 A，等待读回最后一条记录",
    });
    return [`T+${ev.at} 家属选择留机读回；腕带 A 进入记录保留占用，期间不能发给新借用人`];
  },

  "late-pickup-accepted"(s, ev) {
    const loan = s.loans["LOAN-B"];
    loan.lateAcceptedAt = ev.at;
    loan.appointmentAt = ev.at;
    if (loan.status !== "picked-up") loan.status = "late-accepted";
    return [`T+${ev.at} B 接受改约晚领（窗口 T+${loan.consentWindow[0]}–T+${loan.consentWindow[1]}）；预约不构成实物领取`];
  },

  "readback-desk-open"(s, ev) {
    s.counter.readbackDeskOpenAt = ev.at;
    return [`T+${ev.at} 读取台 RB-1 开放（契约 readbackEarliest=T+24）`];
  },

  "readback-original-log"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `readback-original-log 引用未知设备：${ev.object}`);
    const c = caseE1(s);
    if (!device.localLog.length) fail(CODE.NO_LOCAL_RECORD, `${device.id} 没有可读取的本地末条记录`);
    const earliest = device.readbackEarliestTick;
    if (earliest !== null && ev.at < earliest) {
      fail(CODE.READBACK_TOO_EARLY, `读回时刻 T+${ev.at} 早于最早可读时刻 T+${earliest}`, { at: ev.at, earliest });
    }
    if (s.counter.readbackDeskOpenAt === null || ev.at < s.counter.readbackDeskOpenAt) {
      fail(CODE.READBACK_DESK_CLOSED, `T+${ev.at} 读取台尚未开放（开放于 T+${s.counter.readbackDeskOpenAt}）`);
    }
    if (device.phase === "issued" || device.activeLoanId) {
      fail(CODE.DEVICE_ALREADY_ISSUED, `${device.id} 已发放，不能再读回旧记录`);
    }
    const records = clone(device.localLog);
    device.readback = { at: ev.at, operator: ev.actor, records };
    device.phase = "readback-done";
    c.missingLog.status = "recovered";
    c.missingLog.recoveredAt = ev.at;
    for (const rec of records) {
      addFamilyRecord(s, c.familyId, {
        familyId: c.familyId, residentId: c.residentId,
        bindingEpoch: device.binding?.epoch ?? "pre-readback-family-A",
        at: rec.at ?? ev.at, kind: "device-local-button-readback",
        title: rec.title ?? "读回的设备本地按钮记录",
        recordId: rec.recordId, note: rec.note, visibleTo: "family-A-only",
      });
    }
    return [`T+${ev.at} 柜台从 ${device.id} 读回 ${records.length} 条本地记录（${records.map((r) => r.recordId).join(",")}），仅入 family-A 账号`];
  },

  "resident-family-status-query"(s, ev) {
    const c = caseE1(s);
    s.verifications.push({
      seq: s.verifications.length + 1, at: ev.at, channel: "family-account-query",
      actor: ev.actor, caseId: c.caseId, credentialId: ev.credential ?? "cred-family-A",
      result: c.status, caseStatus: c.status, receiptKind: c.receipt?.kind ?? null,
    });
    return [`T+${ev.at} 家属 ${ev.actor} 查询 CASE-E1：当前状态 ${c.status}${c.receipt ? `，回执 ${c.receipt.kind}` : ""}`];
  },

  "physical-standby-device-arrived"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `physical-standby-device-arrived 引用未知设备：${ev.object}`);
    device.arrivedAt = ev.at;
    device.physicalCustodian = "counter";
    device.location = "cabinet-19-evening-stock";
    device.phase = "available-stock";
    return [`T+${ev.at} 晚班备用 ${device.id} 实物到柜（availableForIssue=T+${device.availableForIssueTick}），到柜是可发依据而非预约`];
  },

  "another-borrower-request"(s, ev) {
    const borrowerId = ev.actor;
    const loan = s.loans["LOAN-C"];
    if (!loan || loan.borrowerId !== borrowerId) fail(CODE.UNKNOWN_LOAN, `未知借用人请求：${borrowerId}`);
    loan.requestedAt = ev.at;
    loan.status = "requested";
    loan.allocationCheck = evaluateAllocation(s, loan, ev.at);
    return [`T+${ev.at} 借用人 ${borrowerId} 提出借用请求；${allocationHint(loan.allocationCheck)}`];
  },

  "signed-case-receipt-with-missing-log"(s, ev) {
    const c = caseE1(s);
    if (c.path !== "summary" || !c.familyDecision) {
      fail(CODE.RECEIPT_CONDITIONS_NOT_MET, "缺项回执要求家属已登记按摘要接班");
    }
    if (c.receipt) fail(CODE.RECEIPT_CONDITIONS_NOT_MET, "CASE-E1 已有签收回执", { existing: c.receipt.kind });
    c.receipt = {
      kind: "signed-case-receipt-with-missing-log", at: ev.at, actor: ev.actor,
      complete: false, credentialId: ev.credential ?? "cred-family-A",
      included: ["signed-help-summary", "server-known-call-observations"],
      explicitMissing: {
        recordId: c.missingLog.recordId, kind: "last-button-local-record",
        recoverable: false, reason: "family-accepted-summary-handover-before-wipe",
        acknowledgedByFamily: true,
      },
    };
    setCaseStatus(s, c, "closed-summary-missing-log", "家属签收：按摘要接班完成，明确最后按钮记录缺失且不可补找", ev.at);
    c.closedAt = ev.at;
    addFamilyRecord(s, c.familyId, {
      familyId: c.familyId, residentId: c.residentId, bindingEpoch: s.devices["bracelet-A"].binding?.epoch ?? null,
      at: ev.at, kind: "case-receipt-signed-missing-log",
      title: "求助接班签收回执（含明确缺项：最后一次按钮记录已随清除灭失）",
    });
    return [`T+${ev.at} 家属签署缺项回执，CASE-E1 以“摘要接班 + 明确缺项”闭环`];
  },

  "signed-case-receipt-complete"(s, ev) {
    const c = caseE1(s);
    if (c.path !== "readback" || c.missingLog.status !== "recovered" || !s.devices["bracelet-A"].readback) {
      fail(CODE.RECEIPT_CONDITIONS_NOT_MET, "完整回执要求先读回原机最后记录");
    }
    if (c.receipt) fail(CODE.RECEIPT_CONDITIONS_NOT_MET, "CASE-E1 已有签收回执", { existing: c.receipt.kind });
    c.receipt = {
      kind: "signed-case-receipt-complete", at: ev.at, actor: ev.actor,
      complete: true, credentialId: ev.credential ?? "cred-family-A",
      included: ["signed-help-summary", "server-known-call-observations", "readback-last-button"],
      readbackRecordIds: s.devices["bracelet-A"].readback.records.map((r) => r.recordId),
    };
    setCaseStatus(s, c, "closed-complete", "家属签署完整回执：旧机原日志已核对，记录仅保留在原家庭账号", ev.at);
    c.closedAt = ev.at;
    addFamilyRecord(s, c.familyId, {
      familyId: c.familyId, residentId: c.residentId, bindingEpoch: s.devices["bracelet-A"].binding?.epoch ?? null,
      at: ev.at, kind: "case-receipt-signed-complete",
      title: "求助接班签收回执（完整：含读回的最后一次按钮记录）",
    });
    return [`T+${ev.at} 家属签署完整回执，CASE-E1 闭环并取得清除授权`];
  },

  "caretaker-accept"(s, ev) {
    const caregiverId = ev.actor;
    const caregiver = s.caregivers[caregiverId];
    if (!caregiver) fail(CODE.UNKNOWN_ACTOR, `未知看护员：${caregiverId}`);
    const c = caseE1(s);
    if (c.handover.acceptedBy && c.handover.acceptedBy !== caregiverId) {
      fail(CODE.HANDOVER_ALREADY_RECORDED, `CASE-E1 已由 ${c.handover.acceptedBy} 显式接班`);
    }
    const scope = (caregiver.matters ?? []).map((m) => m.key);
    caregiver.arrivedAt = caregiver.arrivedAt ?? ev.at;
    caregiver.acceptedAt = ev.at;
    caregiver.acceptedScope = scope;
    c.handover.arrivalAt = c.handover.arrivalAt ?? caregiver.arrivedAt ?? ev.at;
    c.handover.acceptedBy = caregiverId;
    c.handover.acceptedAt = ev.at;
    c.handover.scope = scope;
    c.handover.history = c.handover.history ?? [];
    c.handover.history.push({ caregiverId, at: ev.at, scope });
    return [`T+${ev.at} 看护员 ${caregiverId} 显式承接 CASE-E1 明确事项：${scope.join(", ")}（授权自该刻起）`];
  },

  "caregiver-continue"(s, ev) {
    const caregiverId = ev.actor ?? "care-2";
    const c = caseE1(s);
    if (c.handover.acceptedBy !== caregiverId) {
      fail(CODE.HANDOVER_NOT_ACCEPTED,
        `看护员 ${caregiverId} 尚未完成显式接班登记；到岗/接过腕带不等于承接 E1 全部事项`,
        { caregiverId, arrivedAt: s.caregivers[caregiverId]?.arrivedAt ?? null });
    }
    if (ev.at < c.handover.acceptedAt) {
      fail(CODE.HANDOVER_NOT_ACCEPTED, `T+${ev.at} 早于接班时刻 T+${c.handover.acceptedAt}`);
    }
    const action = {
      at: ev.at, caregiverId, caseId: c.caseId, scope: c.handover.scope,
      note: ev.note ?? "继续处理已明确事项", credentialId: ev.credential ?? null,
    };
    s.caregiverActions.push(action);
    return [`T+${ev.at} ${caregiverId} 在已承接 scope 内继续处理 CASE-E1：${action.note}`];
  },

  "wipe-verified"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `wipe-verified 引用未知设备：${ev.object}`);
    if (device.wipe) fail(CODE.WIPE_ALREADY_DONE, `${device.id} 已完成清除验证`, { wipedAt: device.wipe.at });
    if (device.activeLoanId || device.phase === "issued") {
      fail(CODE.DEVICE_ISSUED_CANNOT_WIPE, `${device.id} 已在借用人手中，不能清除`);
    }
    const c = caseE1(s);
    let authorization = null;
    if (c.path === "summary" && c.familyDecision?.choice === "summary-with-missing-log"
      && c.familyDecision.acknowledgedMissingLog === true) {
      authorization = { basis: "family-summary-waiver", at: c.familyDecision.at, actor: c.familyDecision.actor };
    } else if (c.path === "readback" && c.receipt?.kind === "signed-case-receipt-complete") {
      authorization = { basis: "family-complete-receipt", at: c.receipt.at, actor: c.receipt.actor };
    }
    if (!authorization) {
      fail(CODE.WIPE_NOT_AUTHORIZED,
        `T+${ev.at} 清除 ${device.id} 缺少家属授权：既无“按摘要接班并接受缺项”登记，也无读回后的完整签收；未确认记录仍须保留`,
        { path: c.path, decision: c.familyDecision?.choice ?? null, receipt: c.receipt?.kind ?? null });
    }
    const erasedRecordIds = device.localLog.map((r) => r.recordId);
    device.wipe = { at: ev.at, actor: ev.actor, verified: true, erasedRecordIds, authorization };
    device.localLog = [];
    device.phase = "wiped-pending-binding";
    device.heldForCase = null;
    if (c.missingLog.status === "waived-pending-wipe") c.missingLog.status = "waived-erased";
    if (c.missingLog.status === "recovered") c.missingLog.status = "recovered-and-erased";
    return [`T+${ev.at} ${device.id} 清除验证通过，擦除本地记录 ${erasedRecordIds.join(",") || "（无）"}；授权来源：${authorization.basis}@T+${authorization.at}`];
  },

  "binding-changed"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `binding-changed 引用未知设备：${ev.object}`);
    if (device.phase === "issued" || device.activeLoanId) {
      fail(CODE.DEVICE_ALREADY_ISSUED, `${device.id} 已发放，不能再变更绑定`);
    }
    const targetFamily = ev.familyId ?? familyOfActor(ev.actor);
    const targetResident = ev.residentId ?? ev.actor;
    if (!targetFamily || !s.families[targetFamily]) {
      fail(CODE.UNKNOWN_CASE, `新绑定家庭未知：${targetFamily ?? ev.actor}`);
    }
    const loan = Object.values(s.loans).find((l) => l.borrowerId === targetResident || l.familyId === targetFamily);
    if (!loan || !["requested", "late-consented", "late-accepted", "arrived", "registered"].includes(loan.status)) {
      fail(CODE.BIND_LOAN_REQUIRED, `绑定 ${device.id} 到 ${targetFamily} 前必须存在该借用人的借用登记`);
    }
    // 换绑前必须已清除旧个人数据（若该机曾有仅存本地的记录）。
    if (device.hadUnreadLocalLog && !device.wipe) {
      fail(CODE.BIND_REQUIRES_WIPE,
        `${device.id} 仍有未清除的旧本地记录，不得先绑定新家庭；必须先 wipe-verified，防止旧活动进入新家庭账号`,
        { deviceId: device.id, localRecords: device.localLog.map((r) => r.recordId) });
    }
    const from = device.binding ? clone(device.binding) : null;
    const epoch = `bind-${device.id}-${targetFamily}-${device.bindingHistory.length + 1}`;
    const to = { familyId: targetFamily, residentId: targetResident, epoch, changedAt: ev.at, changedBy: ev.actor };
    device.binding = to;
    device.bindingHistory.push({ from, to: clone(to), at: ev.at, reason: "new-family-binding-after-wipe" });
    device.boundLoanId = loan.id;
    s.bindings.push({ at: ev.at, deviceId: device.id, from, to: clone(to), loanId: loan.id, source: ev.source ?? "recorded" });
    addFamilyRecord(s, targetFamily, {
      familyId: targetFamily, residentId: targetResident, bindingEpoch: epoch,
      at: ev.at, kind: "device-binding-established",
      title: `${device.label} 已在清除后绑定到本家庭账号（新绑定纪元 ${epoch}）`,
      deviceId: device.id,
    });
    return [`T+${ev.at} ${device.id} 绑定变更：${from ? `${from.familyId}/${from.residentId}(${from.epoch})` : "未绑定"} → ${targetFamily}/${targetResident}(${epoch})；旧记录留在原家庭账号，未复制`];
  },

  "physical-pickup-receipt"(s, ev) {
    const device = s.devices[ev.object];
    if (!device) fail(CODE.UNKNOWN_DEVICE, `physical-pickup-receipt 引用未知设备：${ev.object}`);
    const borrowerId = ev.actor;
    const targetFamily = familyOfActor(borrowerId);
    const loan = Object.values(s.loans).find((l) => l.borrowerId === borrowerId);
    if (!loan) fail(CODE.UNKNOWN_LOAN, `借用人 ${borrowerId} 没有借用登记`);

    if (device.pickup || device.activeLoanId) {
      fail(CODE.DEVICE_ALREADY_ISSUED, `同一腕带 ${device.id} 已有实领回执/在借占用，不能同时交给 ${borrowerId}`, {
        existingPickup: device.pickup, existingLoan: device.activeLoanId,
      });
    }
    // 排他规则：仍承担未确认记录保留义务的腕带不得发给新借用人。
    if (recordHoldActive(s, device)) {
      const c = caseE1(s);
      fail(CODE.RECORD_HOLD_ACTIVE,
        `${device.id} 仍须保留以取尚未确认的求助记录（CASE-E1 path=${c.path ?? "未选择"}，状态=${c.status}）；发放台不能把同一腕带同时交给新借用人 ${borrowerId}`,
        { deviceId: device.id, caseStatus: c.status, path: c.path, at: ev.at });
    }
    if (!device.binding || device.binding.familyId !== loan.familyId || device.binding.residentId !== borrowerId) {
      fail(CODE.PICKUP_REQUIRES_BINDING,
        `T+${ev.at} 实领 ${device.id} 给 ${borrowerId} 前，设备必须已绑定到 ${loan.familyId}/${borrowerId}；预约/改约不能替代绑定与实物回执`,
        { currentBinding: device.binding, required: { familyId: loan.familyId, residentId: borrowerId } });
    }
    if (device.boundLoanId && device.boundLoanId !== loan.id) {
      fail(CODE.PICKUP_LOAN_MISMATCH, `${device.id} 绑定的是 ${device.boundLoanId}，与 ${loan.id} 不一致`);
    }

    const receiptId = `RCPT-PICKUP-${device.id}-T${ev.at}-${borrowerId}`;
    device.physicalCustodian = borrowerId;
    device.location = `${borrowerId} 随身`;
    device.phase = "issued";
    device.activeLoanId = loan.id;
    device.pickup = { at: ev.at, actor: borrowerId, receiptId, credentialId: ev.credential ?? null };
    loan.deviceId = device.id;
    loan.status = "picked-up";
    loan.pickupAt = ev.at;
    loan.pickupReceipt = receiptId;
    if (loan.tripDeadlineAt !== null && loan.tripDeadlineAt !== undefined) {
      loan.tripOutcome = ev.at <= loan.tripDeadlineAt ? "caught-or-early"
        : (loan.consentWindow && ev.at >= loan.consentWindow[0] && ev.at <= loan.consentWindow[1]
          ? "missed-or-rebooked-late" : "late-outside-agreed-window");
    } else {
      loan.tripOutcome = "no-trip-deadline";
    }
    addFamilyRecord(s, loan.familyId, {
      familyId: loan.familyId, residentId: borrowerId, bindingEpoch: device.binding.epoch,
      at: ev.at, kind: "device-pickup-receipt",
      title: `实际领回 ${device.label}（回执 ${receiptId}）`, receiptId, deviceId: device.id,
      tripOutcome: loan.tripOutcome,
    });
    return [`T+${ev.at} ${borrowerId} 凭实物回执实际领回 ${device.id}（${receiptId}）；出行结果：${loan.tripOutcome}`];
  },
};

export class HandoverService {
  constructor() {
    this.state = createInitialState();
    this.seq = 0;
  }

  // 录入一条已发生的台账事件（回放脚本或命令构造的事件都走这里）。
  applyRecorded(event) {
    if (!event || typeof event.kind !== "string" || !Number.isInteger(event.at)) {
      fail(CODE.BAD_EVENT, "事件必须包含整数 at 与字符串 kind", { event });
    }
    const handler = handlers[event.kind];
    if (!handler) fail(CODE.UNKNOWN_EVENT_KIND, `未实现的事件类型：${event.kind}`, { kind: event.kind });
    const changes = handler(this.state, event) ?? [];
    this.seq += 1;
    this.state.lastTick = Math.max(this.state.lastTick, event.at);
    this.state.audit.push({
      seq: this.seq,
      at: event.at,
      kind: event.kind,
      actor: event.actor ?? null,
      object: event.object ?? null,
      source: event.source ?? "recorded",
      credentialId: typeof event.credential === "string" ? event.credential : (event.credential?.id ?? null),
      changes,
    });
    return { seq: this.seq, changes };
  }

  // ---------------- 凭据与命令面（HTTP / CLI / 测试使用） ----------------

  _auth(credential, expectedOwners) {
    const cred = credentialById(credential);
    if (!cred) fail(CODE.CREDENTIAL_DENIED, `凭据无效或缺失：${credential ?? "(未提供)"}`);
    const owners = Array.isArray(expectedOwners) ? expectedOwners : [expectedOwners];
    if (expectedOwners && !owners.includes(cred.owner)) {
      fail(CODE.CREDENTIAL_DENIED, `凭据 ${cred.id}（${cred.owner}）无权执行该操作（要求：${owners.join("/")}）`, {
        credentialId: cred.id, owner: cred.owner, expectedOwners: owners,
      });
    }
    return cred;
  }

  _at(at) {
    return Number.isInteger(at) ? at : this.state.lastTick;
  }

  executeCommand(name, params = {}) {
    const at = this._at(params.at);
    const p = { ...params, at };
    switch (name) {
      case "family-verify-summary": {
        const cred = this._auth(p.credential, "family-A");
        return this.applyRecorded({ at, kind: "confirm-summary-visible", actor: cred.owner, object: "E1", credential: cred.id, source: "command" });
      }
      case "family-query-case": {
        const cred = this._auth(p.credential, "family-A");
        return this.applyRecorded({ at, kind: "resident-family-status-query", actor: cred.owner, object: "E1", credential: cred.id, source: "command" });
      }
      case "family-choose-summary": {
        const cred = this._auth(p.credential, "family-A");
        return this.applyRecorded({ at, kind: "family-allow-summary-with-missing-log", actor: cred.owner, object: "E1", credential: cred.id, source: "command" });
      }
      case "family-request-readback": {
        const cred = this._auth(p.credential, "family-A");
        return this.applyRecorded({ at, kind: "family-request-original-log", actor: cred.owner, object: "E1", credential: cred.id, source: "command" });
      }
      case "family-sign-receipt": {
        const cred = this._auth(p.credential, "family-A");
        const c = caseE1(this.state);
        const kind = c.path === "readback" ? "signed-case-receipt-complete" : "signed-case-receipt-with-missing-log";
        return this.applyRecorded({ at, kind, actor: cred.owner, object: "E1", credential: cred.id, source: "command" });
      }
      case "caregiver-arrive": {
        const cred = this._auth(p.credential ?? "cred-care-2", "care-2");
        return this.applyRecorded({ at, kind: "oncoming-caretaker-arrived", actor: cred.owner, object: "E1", credential: cred.id, source: "command" });
      }
      case "caregiver-accept": {
        const cred = this._auth(p.credential, "care-2");
        return this.applyRecorded({ at, kind: "caretaker-accept", actor: cred.owner, object: "E1", credential: cred.id, source: "command" });
      }
      case "caregiver-continue": {
        const cred = this._auth(p.credential, "care-2");
        return this.applyRecorded({ at, kind: "caregiver-continue", actor: cred.owner, object: "E1", credential: cred.id, note: p.note ?? null, source: "command" });
      }
      case "counter-receive": {
        const cred = this._auth(p.credential ?? "cred-cabinet", ["cabinet", "operator"]);
        return this.applyRecorded({ at, kind: "physical-cabinet-received", actor: cred.owner === "operator" ? "cabinet" : cred.owner, object: p.deviceId ?? "bracelet-A", credential: cred.id, source: "command" });
      }
      case "readback-desk-open": {
        const cred = this._auth(p.credential ?? "cred-operator", "operator");
        return this.applyRecorded({ at, kind: "readback-desk-open", actor: cred.owner, object: "cabinet", credential: cred.id, source: "command" });
      }
      case "readback-log": {
        const cred = this._auth(p.credential, ["cabinet", "operator"]);
        return this.applyRecorded({ at, kind: "readback-original-log", actor: "cabinet", object: p.deviceId ?? "bracelet-A", credential: cred.id, source: "command" });
      }
      case "wipe-device": {
        const cred = this._auth(p.credential, ["cabinet", "operator"]);
        return this.applyRecorded({ at, kind: "wipe-verified", actor: "cabinet", object: p.deviceId ?? "bracelet-A", credential: cred.id, source: "command" });
      }
      case "change-binding": {
        const cred = this._auth(p.credential);
        if (!["borrower", "family"].includes(cred.type)) fail(CODE.CREDENTIAL_DENIED, "只有借用人/家庭凭据可以发起绑定变更", { credentialId: cred.id });
        return this.applyRecorded({
          at, kind: "binding-changed", actor: cred.owner, object: p.deviceId ?? "bracelet-A",
          familyId: p.familyId ?? cred.familyId ?? null, residentId: p.residentId ?? (cred.type === "borrower" ? cred.owner : null),
          credential: cred.id, source: "command",
        });
      }
      case "borrower-arrive": {
        const borrowerId = p.borrowerId ?? "B";
        return this.applyRecorded({ at, kind: "borrower-arrived", actor: borrowerId, object: "cabinet", source: "command" });
      }
      case "consent-late-window": {
        const cred = this._auth(p.credential, p.borrowerId ?? "B");
        return this.applyRecorded({ at, kind: "borrower-can-accept-late-window", actor: cred.owner, object: "cabinet", credential: cred.id, source: "command" });
      }
      case "request-pickup": {
        const cred = this._auth(p.credential, p.borrowerId ?? "B");
        return this.applyRecorded({ at, kind: "borrower-request-pickup", actor: cred.owner, object: "cabinet", credential: cred.id, source: "command" });
      }
      case "accept-late-pickup": {
        const cred = this._auth(p.credential, p.borrowerId ?? "B");
        return this.applyRecorded({ at, kind: "late-pickup-accepted", actor: cred.owner, object: "cabinet", credential: cred.id, source: "command" });
      }
      case "record-pickup": {
        const cred = this._auth(p.credential, p.borrowerId ?? "B");
        return this.applyRecorded({ at, kind: "physical-pickup-receipt", actor: cred.owner, object: p.deviceId ?? "bracelet-A", credential: cred.id, source: "command" });
      }
      case "borrower-request": {
        const cred = this._auth(p.credential, p.borrowerId ?? "C");
        return this.applyRecorded({ at, kind: "another-borrower-request", actor: cred.owner, object: "cabinet", credential: cred.id, source: "command" });
      }
      case "standby-arrived": {
        const cred = this._auth(p.credential ?? "cred-cabinet", ["cabinet", "operator"]);
        return this.applyRecorded({ at, kind: "physical-standby-device-arrived", actor: "cabinet", object: p.deviceId ?? "bracelet-R", credential: cred.id, source: "command" });
      }
      default:
        fail(CODE.UNKNOWN_COMMAND, `未知命令：${name}`, { command: name });
    }
  }

  // ---------------- 只读查询 ----------------

  queryFamilyRecords(familyId) {
    const family = this.state.families[familyId];
    if (!family) fail(CODE.UNKNOWN_CASE, `未知家庭账号：${familyId}`);
    return [...family.records].sort((a, b) => (a.at ?? -1) - (b.at ?? -1) || a.recordId.localeCompare(b.recordId));
  }

  // 家庭账号可见的 CASE-E1 视图：家庭记录本身就是按 familyId 隔离写入的。
  familyCaseView(familyId) {
    const c = caseE1(this.state);
    if (c.familyId !== familyId) fail(CODE.CREDENTIAL_DENIED, `${familyId} 无权查看 ${c.caseId}`);
    return {
      caseId: c.caseId, status: c.status, path: c.path,
      decision: c.familyDecision, receipt: c.receipt, missingLog: c.missingLog,
      handover: { acceptedBy: c.handover.acceptedBy, acceptedAt: c.handover.acceptedAt, scope: c.handover.scope },
      records: this.queryFamilyRecords(familyId),
      verifications: this.state.verifications.filter((v) => v.actor === familyId),
    };
  }

  allocationFor(loanId, at = this.state.lastTick) {
    const loan = this.state.loans[loanId];
    if (!loan) fail(CODE.UNKNOWN_LOAN, `未知借据：${loanId}`);
    return evaluateAllocation(this.state, loan, at);
  }

  snapshot() {
    const s = this.state;
    return {
      lastTick: s.lastTick,
      seq: this.seq,
      counter: s.counter,
      devices: clone(s.devices),
      cases: clone(s.cases),
      loans: clone(s.loans),
      caregivers: clone(s.caregivers),
      families: Object.fromEntries(Object.entries(s.families).map(([id, f]) => [id, {
        id: f.id, label: f.label, residentIds: f.residentIds, recordCount: f.records.length,
        records: clone(f.records),
      }])),
      verifications: clone(s.verifications),
      caregiverActions: clone(s.caregiverActions),
      bindings: clone(s.bindings),
      audit: clone(s.audit),
    };
  }
}

export { handlers as EVENT_HANDLERS };
