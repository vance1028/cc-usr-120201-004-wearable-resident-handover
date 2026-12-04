#!/usr/bin/env node
// 本地端到端演练：回放 handover-scenario.json 的两个独立分支，
// 打印时间线、三条账本终态、“谁在何时能继续处理”、跨分支对照与守卫探针。
// 退出码：所有核验与探针通过为 0，否则为 1（可接 CI / npm run demo）。
import { pathToFileURL } from "node:url";
import { loadHandoverScenario, runAllBranches } from "./domain/replay.mjs";
import { formatRunReport, formatCrossComparison } from "./domain/report.mjs";
import { runGuardProbes, probesSummary } from "./domain/probes.mjs";

export function runDemo({ stdout = process.stdout } = {}) {
  const log = (text = "") => stdout.write(text + "\n");
  const scenario = loadHandoverScenario();

  log("");
  log("社区看护站 · 本地临时借戴与求助接班服务（Node.js 零依赖 · 全合成模拟资料）");
  log("边界：腕带/家属/柜台均为模拟资料；服务只做流程与权限核对，不提供诊疗判断。");
  log(`场景文件：handover-scenario.json（${scenario.branches.length} 个独立分支，共享 before + commonFollowup）`);

  const runs = runAllBranches(scenario, { continueWithStandby: true });
  let allOk = true;

  for (const run of runs) {
    log("");
    log(formatRunReport(run));
    const failed = run.checks.filter((c) => !c.ok);
    if (failed.length) {
      allOk = false;
      for (const f of failed) log(`  !! 核验失败 [${f.id}] ${f.desc} :: ${f.detail}`);
    }
  }

  log("");
  log(formatCrossComparison(runs));

  const probes = runGuardProbes(scenario);
  const summary = probesSummary(probes);
  log("");
  log("【守卫探针结果】（红线在运行时强制）");
  for (const p of probes) {
    const tag = p.passed ? "PASS" : "FAIL";
    const code = p.outcome === "reject"
      ? `预期拒绝 ${p.expectedCode}，实际 ${p.actualCode ?? "未抛错"}`
      : `放行${p.actualCode ? `（但报错 ${p.actualCode}）` : ""}`;
    log(` ${p.passed ? "✓" : "✗"} [${tag}] ${p.id} ${p.desc}`);
    log(`        ${code}${p.message ? ` — ${p.message}` : ""}`);
  }
  log("");
  log(`探针合计：${summary.passed}/${summary.total} 通过。`);

  const checksTotal = runs.reduce((n, r) => n + r.checks.length, 0);
  const checksPassed = runs.reduce((n, r) => n + r.checks.filter((c) => c.ok).length, 0);
  log(`分支终态核验：${checksPassed}/${checksTotal} 通过。`);

  if (allOk && summary.failed === 0 && checksPassed === checksTotal) {
    log("");
    log("结论：两种办理均已走到各自终态——分支一走到 B 的实际领回（T+22，赶得上 T+23 出门）");
    log("与家属 T+25 缺项签收；分支二走到家属 T+25 完整签收与 B T+26 改约后实际领回（错过原出门）。");
    log("设备实物占有、看护员显式接班、家属凭据查证与家庭账号绑定是四条独立证据链，");
    log("同一腕带在记录保留期内不会同时发给新借用人，旧住户活动不会进入新家庭账号。");
    log("");
    return 0;
  }
  log("");
  log("存在未通过的核验或探针，请检查上面的 FAIL / !! 条目。");
  return 1;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = runDemo();
}
