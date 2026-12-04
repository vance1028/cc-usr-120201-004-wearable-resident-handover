import test from "node:test";
import assert from "node:assert/strict";
import { loadHandoverScenario, runBranch, runAllBranches } from "../src/domain/replay.mjs";

const scenario = loadHandoverScenario();

test("两个分支都能从共同 before + commonFollowup 完整回放且全部核验通过", () => {
  const runs = runAllBranches(scenario, { continueWithStandby: true });
  assert.equal(runs.length, 2);
  for (const run of runs) {
    const failed = run.checks.filter((c) => !c.ok);
    assert.deepEqual(failed, [], `分支${run.branchIndex + 1} 核验失败：${failed.map((f) => `${f.id}(${f.detail})`).join("; ")}`);
  }
});

test("分支一（摘要接班）走到家属缺项签收与 B 当窗实际领回", () => {
  const run = runBranch(scenario, 0);
  const s = run.service.state;
  const c = s.cases["CASE-E1"];
  const a = s.devices["bracelet-A"];
  assert.equal(c.status, "closed-summary-missing-log");
  assert.equal(c.familyDecision.choice, "summary-with-missing-log");
  assert.equal(c.familyDecision.at, 21);
  assert.equal(c.receipt.kind, "signed-case-receipt-with-missing-log");
  assert.equal(c.receipt.at, 25);
  assert.equal(c.receipt.explicitMissing.recoverable, false);
  assert.equal(c.handover.acceptedBy, "care-2");
  assert.equal(c.handover.acceptedAt, 21);
  assert.equal(a.readback, null);
  assert.equal(a.wipe.at, 22);
  assert.equal(a.wipe.authorization.basis, "family-summary-waiver");
  assert.deepEqual(a.localLog, []);
  assert.equal(a.binding.familyId, "family-B");
  assert.equal(a.binding.changedAt, 22);
  assert.equal(a.pickup.at, 22);
  assert.equal(a.pickup.actor, "B");
  assert.equal(s.loans["LOAN-B"].tripOutcome, "caught-or-early");
});

test("分支二（留机读回）走到完整签收、读回末条与 B 改约后实领", () => {
  const run = runBranch(scenario, 1);
  const s = run.service.state;
  const c = s.cases["CASE-E1"];
  const a = s.devices["bracelet-A"];
  assert.equal(c.status, "closed-complete");
  assert.equal(c.familyDecision.choice, "require-readback");
  assert.equal(c.familyDecision.at, 21);
  assert.equal(a.readback.at, 24);
  assert.ok(a.readback.records.some((r) => r.recordId === "BTN-A-LAST-0007"));
  assert.equal(c.receipt.kind, "signed-case-receipt-complete");
  assert.equal(c.receipt.at, 25);
  assert.equal(c.handover.acceptedAt, 24);
  assert.equal(a.wipe.at, 25);
  assert.equal(a.wipe.authorization.basis, "family-complete-receipt");
  assert.equal(a.binding.changedAt, 25);
  assert.equal(s.loans["LOAN-B"].lateAcceptedAt, 22);
  assert.equal(a.pickup.at, 26);
  assert.equal(s.loans["LOAN-B"].tripOutcome, "missed-or-rebooked-late");
  const aRecs = run.service.queryFamilyRecords("family-A");
  assert.ok(aRecs.some((r) => r.recordId === "BTN-A-LAST-0007" && r.visibleTo === "family-A-only"));
});

test("同刻排序保证 T+25 先登记签收回执再执行清除/换绑", () => {
  const run = runBranch(scenario, 1);
  const kinds = run.service.state.audit.filter((e) => e.at === 25).map((e) => e.kind);
  assert.ok(kinds.indexOf("signed-case-receipt-complete") < kinds.indexOf("wipe-verified"));
  assert.ok(kinds.indexOf("wipe-verified") < kinds.indexOf("binding-changed"));
});

test("账号隔离：两个分支的 family-B 都查不到 E1 旧活动", () => {
  for (const idx of [0, 1]) {
    const run = runBranch(scenario, idx);
    const bRecords = run.service.queryFamilyRecords("family-B");
    assert.ok(bRecords.length >= 2, "family-B 应有绑定与领取记录");
    assert.equal(bRecords.some((r) => r.familyId === "family-A" || r.residentId === "E1"), false);
    const aRecords = run.service.queryFamilyRecords("family-A");
    assert.ok(aRecords.some((r) => r.kind === "signed-help-summary"));
  }
});

test("共同来件被两个分支同样接收：R T+26 到柜、C T+27 请求", () => {
  for (const idx of [0, 1]) {
    const run = runBranch(scenario, idx);
    assert.equal(run.service.state.devices["bracelet-R"].arrivedAt, 26);
    assert.equal(run.service.state.loans["LOAN-C"].requestedAt, 27);
  }
});
