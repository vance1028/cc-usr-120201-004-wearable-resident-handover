#!/usr/bin/env node
// 结构/可回放性校验 handover-scenario.json（业务结论由 demo 与测试产生）。
import { loadHandoverScenario, runAllBranches } from "./domain/replay.mjs";

const scenario = loadHandoverScenario();
const runs = runAllBranches(scenario, { continueWithStandby: true });
const failed = runs.flatMap((r) => r.checks.filter((c) => !c.ok).map((c) => `分支${r.branchIndex + 1} [${c.id}] ${c.desc}`));
if (failed.length) {
  for (const f of failed) console.error("核验失败：" + f);
  process.exit(1);
}
console.log(`handover-scenario.json 有效：${scenario.branches.length} 个分支均可完整回放，${runs.reduce((n, r) => n + r.checks.length, 0)} 项终态核验全部通过。`);
