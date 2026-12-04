// 本地 HTTP 服务（Node 内置 http，无第三方依赖）。
//
// 核心用法：
//   GET  /api/health                         健康检查
//   GET  /api/mock                           模拟资料目录（凭据 id / 设备 / 人员 / 班次）
//   POST /api/replay        {branch?:0|1|"all", continueWithStandby?:boolean}
//                                            无状态回放两个分支并返回对账报告与核验
//   POST /api/runs          {branch:0|1}     创建带运行态的回放会话（内存）
//   GET  /api/runs/:id                       读取会话快照
//   POST /api/runs/:id/commands              执行命令（见 COMMANDS 列表），守卫失败返回 4xx + code
//   GET  /api/runs/:id/accounts/:familyId/records   按家庭账号隔离查询记录
//   GET  /api/runs/:id/allocation?loanId=LOAN-B&at=22
//
// 所有数据都是本地合成资料；服务不连接真实设备/账号，不提供诊疗判断。

import http from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { loadHandoverScenario, runBranch, runAllBranches } from "./domain/replay.mjs";
import { MOCK, SHIFTS } from "./domain/mock-data.mjs";
import { DomainError, CODE } from "./domain/errors.mjs";

export const COMMAND_NAMES = [
  "family-verify-summary", "family-query-case", "family-choose-summary",
  "family-request-readback", "family-sign-receipt",
  "caregiver-arrive", "caregiver-accept", "caregiver-continue",
  "counter-receive", "readback-desk-open", "readback-log", "wipe-device",
  "change-binding", "borrower-arrive", "consent-late-window",
  "request-pickup", "accept-late-pickup", "record-pickup",
  "borrower-request", "standby-arrived",
];

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}

function publicReplay(run) {
  return {
    branchIndex: run.branchIndex,
    branchLabel: run.branchLabel,
    expectedUserVisibleResults: run.branch.expectedUserVisibleResults,
    report: run.report,
    checks: run.checks,
    continuationApplied: !!run.continuation,
  };
}

export function createServer(scenario = loadHandoverScenario()) {
  const runs = new Map();

  const handler = async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
          ok: true, service: "cc-wearable-resident-handover",
          kind: "local-synthetic", clinicalJudgment: false,
          time: new Date().toISOString(), branches: scenario.branches.length,
          commands: COMMAND_NAMES.length,
        });
      }

      if (req.method === "GET" && pathname === "/api/mock") {
        return sendJson(res, 200, {
          note: "全部为合成模拟资料；命令通过 credential 传下列凭据 id 即可（本地演练）。",
          clock: MOCK.clock, shifts: SHIFTS,
          credentials: Object.values(MOCK.credentials).map((c) => ({ id: c.id, type: c.type, owner: c.owner, familyId: c.familyId ?? null, label: c.label })),
          families: Object.values(MOCK.families).map((f) => ({ id: f.id, label: f.label, residentIds: f.residentIds })),
          residents: Object.values(MOCK.residents),
          caregivers: Object.values(MOCK.caregivers).map((c) => ({ id: c.id, label: c.label, matters: c.matters ?? null })),
          devices: Object.values(MOCK.devices).map((d) => ({
            id: d.id, label: d.label, kind: d.kind, supportsReminder: d.supportsReminder,
            readbackEarliestTick: d.readbackEarliestTick, availableForIssueTick: d.availableForIssueTick,
            wipeErasesUnreadLog: d.wipeErasesUnreadLog,
          })),
          loans: MOCK.loans.map((l) => ({ id: l.id, borrowerId: l.borrowerId, familyId: l.familyId, tripDeadlineAt: l.tripDeadlineAt, consentWindow: l.consentWindow })),
          commands: COMMAND_NAMES,
        });
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/api")) {
        return sendJson(res, 200, {
          service: "社区看护站 · 临时借戴与求助接班本地服务",
          usage: [
            "npm run demo                命令行完整回放两分支 + 守卫探针",
            "npm start                   启动本 HTTP 服务（默认 127.0.0.1:3000，PORT 可覆盖）",
            "npm test                    运行资料契约与领域不变量测试",
          ],
          endpoints: [
            "GET /api/health", "GET /api/mock",
            "POST /api/replay", "POST /api/runs",
            "GET /api/runs/:id", "POST /api/runs/:id/commands",
            "GET /api/runs/:id/accounts/:familyId/records",
            "GET /api/runs/:id/allocation?loanId=LOAN-B&at=22",
          ],
        });
      }

      if (req.method === "POST" && pathname === "/api/replay") {
        const body = await readBody(req);
        const want = body.branch ?? "all";
        const continueWithStandby = body.continueWithStandby !== false;
        if (want === "all" || want === undefined || want === null) {
          const all = runAllBranches(scenario, { continueWithStandby });
          return sendJson(res, 200, { ok: true, runs: all.map(publicReplay), probesHint: "运行 npm run demo 查看守卫探针" });
        }
        const idx = Number(want);
        if (!Number.isInteger(idx) || idx < 0 || idx >= scenario.branches.length) {
          return sendJson(res, 400, { ok: false, code: "BAD_BRANCH", message: `branch 必须是 0..${scenario.branches.length - 1} 或 "all"` });
        }
        const run = runBranch(scenario, idx, { continueWithStandby });
        return sendJson(res, 200, { ok: true, run: publicReplay(run) });
      }

      if (req.method === "POST" && pathname === "/api/runs") {
        const body = await readBody(req);
        const idx = Number(body.branch ?? 0);
        if (!Number.isInteger(idx) || idx < 0 || idx >= scenario.branches.length) {
          return sendJson(res, 400, { ok: false, code: "BAD_BRANCH", message: `branch 必须是 0..${scenario.branches.length - 1}` });
        }
        const run = runBranch(scenario, idx, { continueWithStandby: body.continueWithStandby === true });
        const runId = `run_${randomUUID().slice(0, 8)}`;
        runs.set(runId, { id: runId, branchIndex: idx, run });
        return sendJson(res, 201, { ok: true, runId, branchIndex: idx, snapshot: run.service.snapshot() });
      }

      const runMatch = pathname.match(/^\/api\/runs\/([^/]+)(?:\/(.*))?$/);
      if (runMatch) {
        const runId = decodeURIComponent(runMatch[1]);
        const sub = runMatch[2] ?? "";
        const entry = runs.get(runId);
        if (!entry) return sendJson(res, 404, { ok: false, code: "RUN_NOT_FOUND", message: `未知运行会话：${runId}（先 POST /api/runs）` });
        const service = entry.run.service;

        if (req.method === "GET" && sub === "") {
          return sendJson(res, 200, { ok: true, runId, branchIndex: entry.branchIndex, snapshot: service.snapshot(), report: entry.run.report });
        }

        const recordsMatch = sub.match(/^accounts\/([^/]+)\/records$/);
        if (req.method === "GET" && recordsMatch) {
          const familyId = decodeURIComponent(recordsMatch[1]);
          return sendJson(res, 200, { ok: true, runId, familyId, records: service.queryFamilyRecords(familyId) });
        }

        if (req.method === "GET" && sub === "allocation") {
          const loanId = url.searchParams.get("loanId") ?? "LOAN-B";
          const at = url.searchParams.get("at") ? Number(url.searchParams.get("at")) : undefined;
          return sendJson(res, 200, { ok: true, runId, allocation: service.allocationFor(loanId, at) });
        }

        if (req.method === "POST" && sub === "commands") {
          const body = await readBody(req);
          if (!body.command || !COMMAND_NAMES.includes(body.command)) {
            return sendJson(res, 400, { ok: false, code: CODE.UNKNOWN_COMMAND, message: `command 必须是：${COMMAND_NAMES.join(", ")}` });
          }
          try {
            const result = service.executeCommand(body.command, body);
            return sendJson(res, 200, { ok: true, command: body.command, result, snapshot: service.snapshot() });
          } catch (err) {
            const status = err.code === CODE.CREDENTIAL_DENIED ? 403 : 409;
            return sendJson(res, status, { ok: false, code: err.code ?? "DOMAIN_ERROR", message: err.message, details: err.details ?? null });
          }
        }
      }

      return sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: `没有这个路由：${req.method} ${pathname}` });
    } catch (err) {
      if (err instanceof DomainError) {
        const status = err.code === CODE.CREDENTIAL_DENIED ? 403 : 409;
        return sendJson(res, status, { ok: false, code: err.code, message: err.message, details: err.details ?? null });
      }
      return sendJson(res, 400, { ok: false, code: "BAD_REQUEST", message: err.message });
    }
  };

  return http.createServer(handler);
}

export function startServer({ port = 0, host = "127.0.0.1", scenario } = {}) {
  const server = createServer(scenario);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const baseUrl = `http://${host}:${address.port}`;
      resolve({ server, baseUrl, port: address.port, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const port = Number(process.env.PORT ?? 3000);
  startServer({ port, host: process.env.HOST ?? "127.0.0.1" }).then(({ baseUrl }) => {
    console.log(`社区看护站交接/借戴本地服务已启动：${baseUrl}`);
    console.log("  POST /api/replay  {\"branch\":\"all\"}  回放两个分支并返回对账报告");
    console.log("  POST /api/runs    {\"branch\":0}        创建可执行命令的运行态会话");
    console.log(`  GET  ${baseUrl}/api/health`);
  });
}
