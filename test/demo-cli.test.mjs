import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const demoPath = fileURLToPath(new URL("../src/demo.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

test("npm run demo 端到端退出 0 并打印两分支终态、对照与全绿探针", () => {
  const out = execFileSync(process.execPath, [demoPath], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.match(out, /分支一：家属按已签收摘要接班/);
  assert.match(out, /分支二：家属保留原机读回末条/);
  assert.match(out, /分支终态核验：33\/33 通过/);
  assert.match(out, /探针合计：17\/17 通过/);
  assert.match(out, /两种办理均已走到各自终态/);
  assert.ok(!out.includes("✗ [FAIL]"), "不应有失败探针");
  assert.ok(!out.includes("!! 核验失败"), "不应有核验失败");
});

test("npm run validate:handover 可独立校验并回放场景", () => {
  const scriptPath = fileURLToPath(new URL("../src/validate-handover.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [scriptPath], { cwd: repoRoot, encoding: "utf8", timeout: 60_000 });
  assert.match(out, /2 个分支均可完整回放/);
});
