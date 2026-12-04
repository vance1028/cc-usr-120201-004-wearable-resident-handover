// handover-scenario.json 的事件归一化与同一演练时钟排序。
// 数组事件格式：[当地时间刻, 业务动作, 发起方, 对象, 可选凭据]
// 对象式事件：{ at, kind, object, subject }（观测事实）。
// 排序规则（来自 scenario.eventFormat）：同一时刻先登记有效签收/选择，
// 再做人员接班登记，再处理观测与请求，最后才是设备实际动作回执。

export const SOURCE_ORDER = Object.freeze({ before: 0, common: 1, branch: 2, continuation: 3, command: 4 });

// 同刻排序组：数字越小越先处理。
export const KIND_RANK = Object.freeze({
  // 0 有效签收 / 家属选择 / 凭据可见性 / 同意登记
  "confirm-summary-visible": 0,
  "family-allow-summary-with-missing-log": 0,
  "family-request-original-log": 0,
  "signed-case-receipt-with-missing-log": 0,
  "signed-case-receipt-complete": 0,
  "borrower-can-accept-late-window": 0,
  "late-pickup-accepted": 0,

  // 1 人员接班登记（到场只是观测，不在这一组）
  "caretaker-accept": 1,

  // 2 观测事实、来件、请求、只读查询
  "call-started": 2,
  "device-offline": 2,
  "physical-cabinet-received": 2,
  "borrower-arrived": 2,
  "oncoming-caretaker-arrived": 2,
  "borrower-request-pickup": 2,
  "readback-desk-open": 2,
  "resident-family-status-query": 2,
  "physical-standby-device-arrived": 2,
  "another-borrower-request": 2,
  "caregiver-arrive": 2,
  "borrower-request": 2,
  "standby-arrived": 2,
  "counter-receive": 2,
  "family-verify-summary": 0,
  "family-query-case": 2,

  // 3 设备实物实际动作回执（占用更新）
  "confirm-unread-log-only-on-device": 1,
  "readback-original-log": 3,
  "wipe-verified": 3,
  "binding-changed": 3,
  "physical-pickup-receipt": 3,
  "caregiver-continue": 4,
});

export function rankOf(kind) {
  return KIND_RANK[kind] ?? 2;
}

export function normalizeOne(raw, source, order) {
  if (Array.isArray(raw)) {
    const [at, kind, actor, object, credential] = raw;
    return {
      at, kind,
      actor: actor ?? null,
      object: object ?? null,
      credential: credential ?? null,
      source,
      order,
      raw,
    };
  }
  // 对象式观测事件：subject 是发起/相关方，object 是设备或柜台。
  return {
    at: raw.at,
    kind: raw.kind,
    actor: raw.subject ?? null,
    object: raw.object ?? null,
    credential: raw.credential ?? null,
    source,
    order,
    observation: true,
    raw,
  };
}

export function flattenList(list, source, startOrder = 0) {
  const out = [];
  let order = startOrder;
  for (const item of list ?? []) {
    out.push(normalizeOne(item, source, order++));
  }
  return { events: out, nextOrder: order };
}

// 一组办理 = 共同 before + commonFollowup + 该 branch 的独立实际事件。
// 两个 branch 各自调用一次，互不共享运行态。
export function mergeBranchEvents(scenario, branch) {
  const all = [];
  let order = 0;
  for (const [list, source] of [
    [scenario.before, "before"],
    [scenario.commonFollowup, "common"],
    [branch.operatorAndActualEvents, "branch"],
  ]) {
    const flat = flattenList(list, source, order);
    all.push(...flat.events);
    order = flat.nextOrder;
  }
  return all.sort(compareEvents);
}

export function compareEvents(a, b) {
  if (a.at !== b.at) return a.at - b.at;
  const ra = rankOf(a.kind);
  const rb = rankOf(b.kind);
  if (ra !== rb) return ra - rb;
  const sa = SOURCE_ORDER[a.source] ?? 9;
  const sb = SOURCE_ORDER[b.source] ?? 9;
  if (sa !== sb) return sa - sb;
  return a.order - b.order;
}

export function dimensionOf(kind) {
  if (kind.startsWith("family") || kind === "confirm-summary-visible"
    || kind === "resident-family-status-query" || kind === "family-verify-summary"
    || kind === "family-query-case" || kind === "signed-case-receipt-with-missing-log"
    || kind === "signed-case-receipt-complete") {
    return "家庭查证";
  }
  if (kind.startsWith("caretaker") || kind === "oncoming-caretaker-arrived") {
    return "人员接班";
  }
  if (kind === "binding-changed") return "账号绑定";
  if (kind.startsWith("borrower") || kind === "another-borrower-request"
    || kind === "physical-pickup-receipt") {
    return "临时借戴";
  }
  return "设备实物";
}
