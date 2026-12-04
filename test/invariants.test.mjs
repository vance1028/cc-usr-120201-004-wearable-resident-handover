import test from "node:test";
import assert from "node:assert/strict";
import { runGuardProbes } from "../src/domain/probes.mjs";
import { loadHandoverScenario } from "../src/domain/replay.mjs";
import { HandoverService } from "../src/domain/engine.mjs";
import { DomainError } from "../src/domain/errors.mjs";

const scenario = loadHandoverScenario();

test("全部守卫探针按预期拒绝非法办理或放行合法通道（17 项）", () => {
  const probes = runGuardProbes(scenario);
  const failed = probes.filter((p) => !p.passed);
  assert.equal(probes.length, 17);
  assert.deepEqual(failed.map((f) => `${f.id}:${f.actualCode ?? f.message}`), []);
});

test("红线：记录保留期内同一腕带不能同时交给新借用人", () => {
  const probes = runGuardProbes(scenario);
  const p = probes.find((x) => x.id === "P01-hold-blocks-issue");
  assert.equal(p.passed, true);
  assert.equal(p.actualCode, "RECORD_HOLD_ACTIVE");
});

test("红线：看护员到场/接过腕带不等于承接住户事项", () => {
  const probes = runGuardProbes(scenario);
  for (const id of ["P04-care2-not-yet-accepted-b2", "P05-care2-not-yet-accepted-b1"]) {
    const p = probes.find((x) => x.id === id);
    assert.equal(p.passed, true, `${id} 应被拒绝`);
    assert.equal(p.actualCode, "HANDOVER_NOT_ACCEPTED");
  }
});

test("红线：断连后家属仍可凭已有凭据核对摘要", () => {
  const svc = new HandoverService();
  svc.applyRecorded({ at: 15, kind: "call-started", actor: "E1", object: "bracelet-A" });
  svc.applyRecorded({ at: 17, kind: "device-offline", actor: "A", object: "bracelet-A" });
  assert.equal(svc.state.devices["bracelet-A"].link, "offline");
  const res = svc.executeCommand("family-verify-summary", { credential: "cred-family-A", at: 18 });
  assert.ok(res.seq >= 1);
  assert.equal(svc.state.verifications.at(-1).result, "signed-summary-visible");
});

test("红线：先清除才能换绑，换绑后旧活动不进入新家庭账号", () => {
  const svc = new HandoverService();
  svc.executeCommand("counter-receive", { credential: "cred-cabinet", at: 19 });
  assert.throws(
    () => svc.executeCommand("change-binding", { credential: "cred-B", deviceId: "bracelet-A", at: 20 }),
    (err) => err instanceof DomainError && err.code === "BIND_REQUIRES_WIPE",
  );
  // 家属作出缺项选择 → 清除 → 换绑，链路才合法
  svc.executeCommand("family-choose-summary", { credential: "cred-family-A", at: 21 });
  svc.executeCommand("wipe-device", { credential: "cred-cabinet", deviceId: "bracelet-A", at: 22 });
  svc.executeCommand("change-binding", { credential: "cred-B", deviceId: "bracelet-A", at: 22 });
  const bRecords = svc.queryFamilyRecords("family-B");
  assert.equal(bRecords.some((r) => r.residentId === "E1"), false);
  assert.ok(bRecords.some((r) => r.kind === "device-binding-established"));
});

test("分配评估：T+20 本轮只有 A 且被 E1 事项占用，R 要 T+26 才可用", () => {
  const svc = new HandoverService();
  const allocB = svc.allocationFor("LOAN-B", 20);
  assert.equal(allocB.availableNow, false);
  assert.ok(allocB.blockers.some((b) => b.startsWith("bracelet-A:RECORD_HOLD_ACTIVE")));
  assert.ok(allocB.blockers.some((b) => b.includes("STANDBY_NOT_AVAILABLE_UNTIL_T26")));
});

test("同一设备二次实领被 DEVICE_ALREADY_ISSUED 拒绝", () => {
  const svc = new HandoverService();
  // 构造一条完整合法的 B 领取链（摘要路径压缩到独立服务）
  svc.applyRecorded({ at: 19, kind: "physical-cabinet-received", actor: "cab", object: "bracelet-A" });
  svc.executeCommand("family-choose-summary", { credential: "cred-family-A", at: 21 });
  svc.executeCommand("caregiver-accept", { credential: "cred-care-2", at: 21 });
  svc.executeCommand("request-pickup", { credential: "cred-B", at: 22 });
  svc.executeCommand("wipe-device", { credential: "cred-cabinet", at: 22 });
  svc.executeCommand("change-binding", { credential: "cred-B", deviceId: "bracelet-A", at: 22 });
  svc.executeCommand("record-pickup", { credential: "cred-B", borrowerId: "B", deviceId: "bracelet-A", at: 22 });
  assert.throws(
    () => svc.executeCommand("record-pickup", { credential: "cred-C", borrowerId: "C", deviceId: "bracelet-A", at: 23 }),
    (err) => err.code === "DEVICE_ALREADY_ISSUED",
  );
});
