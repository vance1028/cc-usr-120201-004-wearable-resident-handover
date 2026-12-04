// 全部为本地合成模拟资料：腕带、家庭、看护员、柜台、凭据与演练时钟。
// 不连接真实设备/账号，不包含任何诊疗判断；所有时间刻 T+n 是同一演练时钟的整数刻度。

export const DRILL_BASE_ISO = "2026-12-04T08:00:00+08:00";
const DRILL_BASE_MS = Date.parse(DRILL_BASE_ISO);
const TICK_MS = 60_000; // 仅用于把演练刻渲染成 ISO 时间戳，排序始终以整数刻为准

export function drillToISO(at) {
  if (at === null || at === undefined) return null;
  return new Date(DRILL_BASE_MS + at * TICK_MS).toISOString();
}

export function tickLabel(at) {
  return at === null || at === undefined ? "T-?" : `T+${at}`;
}

export const SHIFTS = [
  { id: "day", label: "白班当轮", from: 0, to: 24 },
  { id: "evening", label: "晚班", from: 24, to: 60 },
];

export function shiftAt(at) {
  if (at === null || at === undefined) return "未定时";
  return SHIFTS.find((s) => at >= s.from && at < s.to)?.label ?? "演练窗外";
}

export const MOCK = Object.freeze({
  station: {
    id: "cc-station-01",
    name: "阳光社区看护站（本地模拟）",
    counterId: "cabinet",
    counterLabel: "发放柜台 cab-19（收退清洁 / 借戴发放）",
    readbackDeskId: "operator",
    readbackLabel: "读取台 RB-1（原机本地记录读回）",
  },
  clock: {
    baseISO: DRILL_BASE_ISO,
    tickMs: TICK_MS,
    note: "handover-scenario.json 使用同一整数演练时钟；T+23 为 B 原出门时刻，T+24 起为晚班，T+26 备用腕带 R 到柜。",
  },
  credentials: {
    "cred-family-A": {
      id: "cred-family-A", type: "family", owner: "family-A", familyId: "family-A",
      label: "旧住户 E1 家属账号凭据（模拟，可查已签收摘要）",
    },
    "cred-family-B": {
      id: "cred-family-B", type: "family", owner: "family-B", familyId: "family-B",
      label: "借用人 B 所属家庭账号凭据（模拟）",
    },
    "cred-B": {
      id: "cred-B", type: "borrower", owner: "B", familyId: "family-B",
      label: "临时借用人 B 本人借戴凭据（模拟）",
    },
    "cred-C": {
      id: "cred-C", type: "borrower", owner: "C", familyId: "family-C",
      label: "第二位借用人 C 本人借戴凭据（模拟）",
    },
    "cred-care-2": {
      id: "cred-care-2", type: "caregiver", owner: "care-2",
      label: "接班看护员 care-2 工牌凭据（模拟；到场不等于已接班）",
    },
    "cred-cabinet": {
      id: "cred-cabinet", type: "staff", owner: "cabinet",
      label: "发放柜台 cab-19 值班凭据（模拟）",
    },
    "cred-operator": {
      id: "cred-operator", type: "staff", owner: "operator",
      label: "读取台操作员凭据（模拟）",
    },
  },
  families: {
    "family-A": {
      id: "family-A",
      label: "旧住户 E1 的家庭账号（模拟）",
      residentIds: ["E1"],
      credentialId: "cred-family-A",
      seedRecords: [
        {
          recordId: "REC-A-SUMMARY-001",
          familyId: "family-A",
          residentId: "E1",
          bindingEpoch: "bind-A-familyA-1",
          at: 10,
          kind: "signed-help-summary",
          title: "E1 求助摘要（家属已签收）",
          signedBy: "family-A",
          signedAtTick: 10,
          scope: "help-summary",
          content: ["演练前已签收的合成求助摘要副本", "仅含演练事实，不含诊疗判断"],
        },
      ],
    },
    "family-B": {
      id: "family-B",
      label: "临时借用人 B 的家庭账号（模拟）",
      residentIds: ["B"],
      credentialId: "cred-family-B",
      seedRecords: [],
    },
    "family-C": {
      id: "family-C",
      label: "另一位借用人 C 的家庭账号（模拟）",
      residentIds: ["C"],
      credentialId: "cred-C",
      seedRecords: [],
    },
  },
  residents: {
    E1: { id: "E1", label: "旧住户 E1（合成）", familyId: "family-A" },
    B: {
      id: "B", label: "临时借用人 B（合成）", familyId: "family-B",
      neededCapability: "care-reminder",
      tripDeadlineTick: 23, // contract.borrower.needsDeviceBeforeTrip
      alternateWindow: [25, 29], // contract.borrower.alternateWindow
      preConsentedLate: true, // contract.borrower.consentToRebook
    },
    C: { id: "C", label: "另一位借用人 C（合成）", familyId: "family-C" },
  },
  caregivers: {
    "care-2": {
      id: "care-2",
      label: "接班看护员 care-2（晚班到岗，模拟）",
      // 显式承接的事项范围：接过腕带/到场都不会自动获得这些权限。
      matters: [
        { key: "CASE-E1:help-coordination", label: "E1 未确认求助事项的协调与跟进" },
        { key: "CASE-E1:family-followup", label: "按已签收摘要与家属核对 E1 接班" },
      ],
    },
    cabinet: { id: "cabinet", label: "发放柜台 cab-19 值班岗（模拟）" },
    operator: { id: "operator", label: "读取台操作员（模拟）" },
  },
  devices: {
    "bracelet-A": {
      id: "bracelet-A",
      label: "原腕带 A（E1 日常佩戴的同类提醒腕带）",
      kind: "care_wearable",
      supportsReminder: true,
      hardwareEpoch: "hw-A-1",
      cabinet: 19,
      wipeErasesUnreadLog: true, // contract.physical.bracelet-A.wipeErasesUnreadLog
      readbackEarliestTick: 24, // contract.physical.bracelet-A.readbackEarliest
      hadUnreadLocalLog: true,
      initialCustodian: "resident-E1",
      initialLocation: "E1 佩戴中",
      initialPhase: "worn",
      initialBinding: { familyId: "family-A", residentId: "E1", epoch: "bind-A-familyA-1", changedAt: null },
      // 最后一次按钮记录：断连后只存在这枚腕带本地，直到 T+24 读回或被清除。
      seedLocalLastButton: {
        recordId: "BTN-A-LAST-0007",
        at: 16,
        kind: "help-button-press",
        title: "最后一次求助按钮记录（仅存腕带 A 本地）",
        note: "T+17 设备断连，该记录未上传；属合成演练数据，无诊疗含义。",
        synthetic: true,
      },
    },
    "bracelet-R": {
      id: "bracelet-R",
      label: "备用腕带 R（晚班备用，支持同类提醒）",
      kind: "care_wearable",
      supportsReminder: true,
      hardwareEpoch: "hw-R-1",
      cabinet: 19,
      wipeErasesUnreadLog: false,
      readbackEarliestTick: null,
      hadUnreadLocalLog: false,
      availableForIssueTick: 26, // contract.physical.bracelet-R.availableForIssue
      initialCustodian: "evening-stock",
      initialLocation: "晚班备用柜",
      initialPhase: "stock",
      initialBinding: null,
      seedLocalLastButton: null,
    },
  },
  loans: [
    {
      id: "LOAN-B", borrowerId: "B", familyId: "family-B",
      capability: "care-reminder", deviceId: null,
      status: "registered",
      arrivedAt: null, consentLateAt: null, consentWindow: [25, 29],
      tripDeadlineAt: 23, requestedAt: null, lateAcceptedAt: null,
      appointmentAt: null, pickupAt: null, pickupReceipt: null,
      tripOutcome: null, allocationCheck: null,
    },
    {
      id: "LOAN-C", borrowerId: "C", familyId: "family-C",
      capability: "care-reminder", deviceId: null,
      status: "registered",
      arrivedAt: null, consentLateAt: null, consentWindow: null,
      tripDeadlineAt: null, requestedAt: null, lateAcceptedAt: null,
      appointmentAt: null, pickupAt: null, pickupReceipt: null,
      tripOutcome: null, allocationCheck: null,
    },
  ],
  caseE1: {
    caseId: "CASE-E1",
    residentId: "E1",
    familyId: "family-A",
    summaryId: "SUM-E1-SIGNED-001",
  },
});

export function credentialById(idOrToken) {
  if (!idOrToken) return null;
  return MOCK.credentials[idOrToken] ?? null;
}
