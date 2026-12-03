#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { auditFiles, readModel, autoBlockIssues } from "./data-quality.mjs";
import { crossIssues } from "./cross-check.mjs";
try {
  const root = new URL("../", import.meta.url);
  /* ── `--allow-stale=<块名,块名>`（2026-12-02 加）──────────────────────────────
     起因：2026-12-01 那次 CI 在**终审**才失败 —— `alt-etf-backtest` 在 runner 上偶发失败
     （那步是 continue-on-error，失败被吞），于是 `ALT_BACKTEST.asOf` 停在 11-27，
     终审判「AUTO 块陈旧」→ **整份候选被拒 → 当天行情一行都没提交** ✗
     也就是说：一个**纯分析用**的板块挂了，把主行情一起拖死。
     → 允许调用方声明「这些块陈旧只警告、不阻断」；默认（不带参数）行为不变 ✓
     ⚠ 只该放 ALT_BACKTEST / FEES 这类不参与任何决策数字的块；
       BENCH（走势图基准线）、TREND、DDHIST 等在页面上直接可见的，**不许**放进白名单 ✗
     ⚠ 被放行的块仍会打 ⚠ 警告行，CI 里另会被写成 annotation —— 它是"不阻断"，不是"看不见" ✓ */
  const allowArg = process.argv.find((a) => a.startsWith("--allow-stale="));
  const allowStale = allowArg ? allowArg.slice("--allow-stale=".length).split(",").map((x) => x.trim()).filter(Boolean) : [];
  const isStaleOf = (msg) => allowStale.some((k) => msg.startsWith("AUTO 块陈旧：" + k + ".") || msg.startsWith("AUTO 块陈旧：" + k + " "));
  const issues = auditFiles(root);
  /* ── 顶层常量存在性（2026-12-03 加）──────────────────────────────
     起因：CI 的 `data(auto)` 整份重写 data.js 时，**把 `const CLOSED`（支付宝清仓分析，52 行）丢了**
     → 页面 `closedOtcRows()` 抛 `ReferenceError: CLOSED is not defined` → 整页只渲染 0~1 张卡 ✗
     而 `check-data` 全绿（它只读 schema 与数值关系，不执行页面）—— 连续两天都是这样静默坏掉的 ✓
     → 这里断言这几个页面直接依赖的顶层常量必须存在；缺了就是 CI 红，而不是等 dom-check 才发现 */
  {
    const src = readFileSync(new URL("data.js", root), "utf8");
    ["DEFAULT", "POSITIONS", "TREND", "CLOSED", "CLOSED_GF", "CLOSED_ETF", "BENCH", "YEARLY_YTD"]
      .forEach((k) => { if (!new RegExp("^const " + k + " = ", "m").test(src)) issues.push("顶层常量缺失：" + k + "（data.js 被整份重写时丢块了 —— 页面会直接渲染中断 ✗）"); });
  }
  /* 交叉门禁（2026-09-23 加，见 cross-check.mjs）：审计「同一份数据写在几处」的一致性。
     为什么需要：这类错只错一处时 schema 全对、页面照常渲染、肉眼也未必看出来 ——
     2026-09-23 当天是靠临时脚本人工对账「快照场外 Σ ↔ OTC.funds Σ」才敢提交的，现固化为门禁。 */
  const model = readModel(readFileSync(new URL("data.js", root), "utf8"));
  /* ⚠ 2026-09-27 起 SNAPSHOTS / OTC 在 positions-data.js（原先内联在 positions.html） */
  const html = readFileSync(new URL("positions-data.js", root), "utf8");
  issues.push(...crossIssues(model, html).issues);
  /* AUTO 块新鲜度（2026-09-30 加）：FEES / ALT_BACKTEST / BENCH 由 CI 的分步脚本写、且都是
     continue-on-error —— 某步静默坏掉时既有的 schema 与交叉校验全绿，只有页面日期悄悄停住。
     09-27 重构漏改 fetch-fees / sync-bench 就是这么坏了 8 天没人发现。 */
  issues.push(...autoBlockIssues(model, readFileSync(new URL("data.js", root), "utf8"), html));
  const soft = allowStale.length ? issues.filter(isStaleOf) : [];
  const hard = issues.filter((m) => !soft.includes(m));
  if (soft.length) {
    console.warn("⚠ 下列块已陈旧，但按 --allow-stale 放行（不阻断本次提交）：\n" + soft.map((s) => "  ! " + s).join("\n"));
  }
  if (hard.length) {
    console.error("Data audit failed; do not auto-correct historical records:\n" + hard.map(s => "- " + s).join("\n"));
    process.exitCode = 1;
  } else console.log("Schema, inline JavaScript, quantities and all historical snapshot items passed."
    + (soft.length ? "（" + soft.length + " 条陈旧块已放行）" : ""));
} catch (e) { console.error(e.message); process.exitCode = 1; }
