import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../src/server.mjs";

let ctx;

before(async () => {
  ctx = await startServer({ port: 0, host: "127.0.0.1" });
});

after(async () => {
  await ctx?.close();
});

async function api(path, options = {}) {
  const res = await fetch(`${ctx.baseUrl}${path}`, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const body = await res.json();
  return { status: res.status, body };
}

test("GET /api/health 与 /api/mock 返回模拟资料目录", async () => {
  const health = await api("/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.clinicalJudgment, false);

  const mock = await api("/api/mock");
  assert.equal(mock.status, 200);
  const ids = mock.body.credentials.map((c) => c.id);
  for (const id of ["cred-family-A", "cred-B", "cred-C", "cred-care-2", "cred-cabinet", "cred-operator"]) {
    assert.ok(ids.includes(id), `缺少凭据 ${id}`);
  }
  assert.ok(mock.body.devices.some((d) => d.id === "bracelet-A"));
  assert.ok(mock.body.devices.some((d) => d.id === "bracelet-R" && d.availableForIssueTick === 26));
});

test("POST /api/replay?branch=0 返回分支一完整对账且核验全过", async () => {
  const { status, body } = await api("/api/replay", {
    method: "POST",
    body: JSON.stringify({ branch: 0, continueWithStandby: true }),
  });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.run.branchIndex, 0);
  const failed = body.run.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, []);
  assert.ok(body.run.report.timeline.length >= 19);
  assert.equal(body.run.report.terminal.loans.B.tripOutcome, "caught-or-early");
});

test("POST /api/replay branch=all 返回两个分支", async () => {
  const { status, body } = await api("/api/replay", {
    method: "POST",
    body: JSON.stringify({ branch: "all" }),
  });
  assert.equal(status, 200);
  assert.equal(body.runs.length, 2);
  assert.equal(body.runs[1].report.terminal.loans.B.tripOutcome, "missed-or-rebooked-late");
  assert.ok(body.runs.every((r) => r.checks.every((c) => c.ok)));
});

test("运行会话：创建、查询、命令成功、守卫拒绝、账号隔离查询、404", async () => {
  const created = await api("/api/runs", { method: "POST", body: JSON.stringify({ branch: 1 }) });
  assert.equal(created.status, 201);
  const runId = created.body.runId;
  assert.ok(runId);

  const got = await api(`/api/runs/${runId}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.snapshot.cases["CASE-E1"].status, "closed-complete");

  // 错误凭据 → 403 CREDENTIAL_DENIED
  const badAuth = await api(`/api/runs/${runId}/commands`, {
    method: "POST",
    body: JSON.stringify({ command: "family-query-case", credential: "bogus" }),
  });
  assert.equal(badAuth.status, 403);
  assert.equal(badAuth.body.code, "CREDENTIAL_DENIED");

  // 终态会话上再让 C 领 A → 409 DEVICE_ALREADY_ISSUED
  const doubleIssue = await api(`/api/runs/${runId}/commands`, {
    method: "POST",
    body: JSON.stringify({ command: "record-pickup", credential: "cred-C", borrowerId: "C", deviceId: "bracelet-A" }),
  });
  assert.equal(doubleIssue.status, 409);
  assert.equal(doubleIssue.body.code, "DEVICE_ALREADY_ISSUED");

  // 合法只读命令（默认刻取会话最后刻度 T+27）
  const query = await api(`/api/runs/${runId}/commands`, {
    method: "POST",
    body: JSON.stringify({ command: "family-query-case", credential: "cred-family-A" }),
  });
  assert.equal(query.status, 200);
  assert.equal(query.body.ok, true);

  // 家庭账号记录隔离
  const bRecs = await api(`/api/runs/${runId}/accounts/family-B/records`);
  assert.equal(bRecs.status, 200);
  assert.equal(bRecs.body.records.some((r) => r.residentId === "E1"), false);
  const aRecs = await api(`/api/runs/${runId}/accounts/family-A/records`);
  assert.ok(aRecs.body.records.some((r) => r.recordId === "BTN-A-LAST-0007"));

  // 分配评估：T+28 时 R 已到柜且空闲，是 C 的可分配候选（换绑是领取前待办）
  const alloc = await api(`/api/runs/${runId}/allocation?loanId=LOAN-C&at=28`);
  assert.equal(alloc.status, 200);
  assert.ok(alloc.body.allocation.allocatableDevices.includes("bracelet-R"));
  const rCandidate = alloc.body.allocation.candidates.find((c) => c.deviceId === "bracelet-R");
  assert.ok(rCandidate.pendingSteps.some((s) => s.includes("BIND_REQUIRES_WIPE")));

  // 未知会话与未知命令
  const missing = await api("/api/runs/nope/commands", {
    method: "POST",
    body: JSON.stringify({ command: "family-query-case", credential: "cred-family-A" }),
  });
  assert.equal(missing.status, 404);

  const badCommand = await api(`/api/runs/${runId}/commands`, {
    method: "POST",
    body: JSON.stringify({ command: "not-a-command" }),
  });
  assert.equal(badCommand.status, 400);
});

test("非法 branch 参数返回 400", async () => {
  const res = await api("/api/replay", { method: "POST", body: JSON.stringify({ branch: 9 }) });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "BAD_BRANCH");
});
