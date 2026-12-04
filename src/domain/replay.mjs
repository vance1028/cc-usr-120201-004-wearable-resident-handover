// 加载 handover-scenario.json 并把两个分支各自独立回放到 HandoverService。
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { HandoverService } from "./engine.mjs";
import { mergeBranchEvents } from "./events.mjs";
import { CODE, DomainError } from "./errors.mjs";
import { buildReconciliation, verifyBranchRun } from "./report.mjs";

export const DEFAULT_SCENARIO_PATH = fileURLToPath(
  new URL("../../handover-scenario.json", import.meta.url),
);

export function loadHandoverScenario(path = DEFAULT_SCENARIO_PATH) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch (err) {
    throw new DomainError(CODE.SCENARIO_INVALID, `无法读取场景文件 ${path}：${err.message}`);
  }
  const errors = [];
  for (const key of ["contract", "before", "commonFollowup", "branches", "eventFormat"]) {
    if (!(key in raw)) errors.push(`缺少顶层字段：${key}`);
  }
  if (!Array.isArray(raw.before)) errors.push("before 必须是数组");
  if (!Array.isArray(raw.commonFollowup)) errors.push("commonFollowup 必须是数组");
  if (!Array.isArray(raw.branches) || raw.branches.length < 2) errors.push("branches 至少包含两个独立办理");
  if (raw.branches?.some((b) => !Array.isArray(b.operatorAndActualEvents))) {
    errors.push("每个 branch 必须包含 operatorAndActualEvents 数组");
  }
  if (errors.length) throw new DomainError(CODE.SCENARIO_INVALID, "场景结构无效：" + errors.join("；"), { errors });
  return raw;
}

// 脚本之外的自然后续：晚班 R 到柜后，第二位借用人 C 用 R 完成绑定与实领。
// 走同一个守卫，证明 A 始终没有被重复发放。
function runStandbyContinuation(service) {
  const results = [];
  const steps = [
    {
      at: 28, kind: "binding-changed", actor: "C", object: "bracelet-R",
      familyId: "family-C", residentId: "C", source: "continuation",
    },
    {
      at: 28, kind: "physical-pickup-receipt", actor: "C", object: "bracelet-R",
      source: "continuation",
    },
  ];
  for (const ev of steps) results.push(service.applyRecorded(ev));
  return results;
}

export function runBranch(scenario, branchIndex, { continueWithStandby = false } = {}) {
  const branch = scenario.branches[branchIndex];
  if (!branch) throw new DomainError(CODE.SCENARIO_INVALID, `分支不存在：${branchIndex}`);
  const events = mergeBranchEvents(scenario, branch);
  const service = new HandoverService();
  const applied = [];
  for (const event of events) {
    const result = service.applyRecorded(event);
    applied.push({ event, seq: result.seq, changes: result.changes });
  }
  let continuation = null;
  if (continueWithStandby) {
    continuation = runStandbyContinuation(service);
  }
  const run = {
    branchIndex,
    branch,
    branchLabel: branchIndex === 0 ? "分支一：家属按已签收摘要接班（接受缺末条）→ 清除 → 新家庭绑定 → B 当窗实领 A"
      : "分支二：家属保留原机读回末条 → 完整签收 → 清除 → 换绑 → B 改约后实领 A",
    events,
    applied,
    continuation,
    service,
  };
  run.report = buildReconciliation(run);
  run.checks = verifyBranchRun(run);
  return run;
}

export function runAllBranches(scenario = loadHandoverScenario(), options = {}) {
  return scenario.branches.map((_, i) => runBranch(scenario, i, options));
}
