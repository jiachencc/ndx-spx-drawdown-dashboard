#!/usr/bin/env node
/* 每日收尾一条命令（2026-10-23 建）—— 把三个 AUTO 脚本按**依赖顺序**串起来。

   为什么需要它：这三个块都得在「当天的流水已经写进 data.js」之后跑，而且各有各的前提：
     · fetch-trade-range   —— 要腾讯**当日K**（收盘后就有）→ 缺则页面少几个刻度、门禁会红
     · fetch-hold-history  —— 同上（逐日收盘价）
     · fetch-trade-premium —— 要东财**当日单位净值**（QDII T+1 才有）→ 缺则跳过（脚本已内建守卫 ✓）
   分开跑的时候，顺序错 / 漏跑 / 在净值没出来时跑了（会静默用前一天的净值算出假溢价 ✗），
   都是"看起来成功、数据悄悄错"的那一类 ✗ —— 这正是本仓库最忌讳的失效模式。

   用法：
     node scripts/daily.mjs              # 三个都跑
     node scripts/daily.mjs --only=rng   # 只跑某一个（rng / hold / prem，逗号分隔）

   退出码：任意一个失败 → 1（失败的那个会把原因打出来；**已成功的不会回滚**——
   它们各自都是「校验后才原子写」，互不依赖）。

   ⚠ 顺序不能反：range / hold 只读 POSITIONS.log，premium 读 log ＋ 联网取净值；
   三者写的是 data.js 的**三个不同块**（RANGE_LOG / HOLD_HIST / PREM_LOG），互不覆盖 ✓。 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = new URL("../", import.meta.url);
const argv = process.argv.slice(2);
const onlyArg = (argv.find((a) => a.startsWith("--only=")) || "").slice(7);
const only = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;

const STEPS = [
  /* 场外定投补记（2026-10-29 加）：把「App 成本 − 流水净额」按整笔补进 OTC_LOG。
     放在**最前** —— 它改的是流水（positions-data.js），而 rng / hold / prem 都读流水算数与溢价，
     顺序反了那三个块会拿旧流水算一遍 ✗（虽然它们只用到成交笔，但没必要留这个隐患）。
     ⚠ 幂等：账已平时打印「已齐，跳过写盘」，不影响其它步骤 ✓ */
  { key: "dca", label: "场外定投补记（OTC_LOG）", file: "scripts/sync-otc-dca.mjs" },
  /* 场内技术面读数（2026-11-02 加）：给持仓卡「趋势」一行 ＋「已清仓标的后市」卡提供
     日线读数（均线 / RSI / 52 周位置 / MACD，每只 1 个请求，约 0.5s） */
  { key: "trend", label: "场内技术面读数（TREND）", file: "scripts/build-trend.mjs" },
  { key: "rng", label: "当日区间（RANGE_LOG）", file: "scripts/fetch-trade-range.mjs" },
  { key: "hold", label: "各标的浮盈曲线（HOLD_HIST）", file: "scripts/fetch-hold-history.mjs" },
  { key: "prem", label: "逐笔溢价（PREM_LOG）", file: "scripts/fetch-trade-premium.mjs" },
  /* 回撤历史对照（2026-10-24 加）：纯本地计算（RECENT + 十年代理序列），不请求网络，几十毫秒。
     放在最后：它读 RECENT，而 RECENT 由 CI 的行情更新负责 —— 这里只重算「峰谷/排名/条件统计」✓ */
  { key: "dd", label: "回撤历史对照（DDHIST）", file: "scripts/build-ddhist.mjs" },
  { key: "ddhist", label: "三指数回撤事件表（DD_HIST · 修复时间预估）", file: "scripts/build-dd-hist.mjs" },
  /* 2026-12-05 加：588170 的**跟踪指数口径**（52 周/5 年区间、买入加权点位）——
     ETF 做过 1:3 拆分，价格跨拆分不可比，位置类指标只能靠指数 ✓ */
  { key: "idx", label: "跟踪指数口径（INDEX_POS）", file: "scripts/build-index-pos.mjs" },
  /* 溢价扫描（2026-10-28 加）：10 只纳指 ETF 的日K ＋ 净值（约 25 秒、20 多个请求）。
     放在最后：它**只写自己的块**，失败不影响前面那些；页面缺这块时会整卡隐藏 ✓ */
  { key: "scan", label: "溢价扫描（PREM_SCAN）", file: "scripts/fetch-premium-scan.mjs" },
  /* 2026-12-17 加：三只持有 QDII 的月均 / 年均溢价（PREM_HIST）。
     与 scan 同源但**独立块**（scan 的 MUST_HAVE 是 4 只纳指，标普/日经不在其中 ✗），
     只写自己的块，失败保留上一版 ✓ */
  { key: "premhist", label: "持有 QDII 月均/年均溢价（PREM_HIST）", file: "scripts/build-prem-hist.mjs" },
  /* ⚠ 2026-11-26 加：年度表现（YEARLY_YTD / yearly.js）——
     平时走增量（只拉上年 12 月起，约 250 行、1 秒）；历史完整时不碰 yearly.js ✓ */
  { key: "yearly", label: "年度表现（YEARLY_YTD）", file: "scripts/build-yearly.mjs" },
  /* ⚠ 2026-11-26 加：场外 6 只的当日净值/市值（OTC.funds）——
     在这之前全靠用户每晚截图、我手抄，慢且易错（11-25 就把 021000 的 closeDate 抄错一天）✗
     ⚠ 它会改 positions-data.js（不只是 data.js）→ workflow 的 Commit 步必须同时 add 那个文件 */
  /* ⚠ 2026-12-03 默认**不跑**（skip）——
     它按净值 × 份额重算 OTC.funds 的 value/day，却不推进 OTC.updated → 每天触发
     「场外读数早于快照」硬失败；且与「App 读数是地面真值」的 SOP 冲突（在途 400 会被算成 404.85）✗
     保留定义只为 `--only otcnav` 时仍能手工跑（排查用）；恢复默认跑之前必须先补 OTC.updated ✓ */
  { key: "otcnav", label: "场外净值（OTC.funds）", file: "scripts/refresh-otc-nav.mjs", args: ["--write"], skip: true },
];

/* 前置检查（只提示、不拦）：① 今天的流水录了没 ② 溢价块会不会因净值未公布而跳过 */
function preflight() {
  const dataSrc = readFileSync(fileURLToPath(new URL("data.js", ROOT)), "utf8");
  const posSrc = readFileSync(fileURLToPath(new URL("positions-data.js", ROOT)), "utf8");
  const pick = (src, name) => {
    const m = src.match(new RegExp("^const " + name + " = [\\[{][\\s\\S]*?^[\\]}];", "m"));
    if (!m) return null;
    const c = { }; vm.createContext(c);
    vm.runInContext(m[0] + "\nthis.o = " + name + ";", c, { timeout: 5000 });
    return c.o;
  };
  const POS = pick(dataSrc, "POSITIONS");
  const SNAPS = pick(posSrc, "SNAPSHOTS") || [];
  const lastTrade = ((POS && POS.log) || []).map((e) => e.d).filter(Boolean).sort().at(-1) || null;
  const lastSnap = (SNAPS.at(-1) || {}).d || null;
  if (lastTrade && lastSnap && lastTrade > lastSnap) {
    console.log("  ⚠ 流水里最新成交日 " + lastTrade + " 还没有对应的快照（末日 " + lastSnap + "）——"
      + " 若今天确实有成交，先跑 apply-screenshot 录期，否则这几个块会按旧流水算 ✓");
  } else {
    console.log("  · 流水与快照都到 " + (lastSnap || "—") + " ✓");
  }
  return lastTrade;
}

const t0 = Date.now();
console.log("═══ 每日收尾（scripts/daily.mjs）═══");
preflight();
const bad = [];
for (const s of STEPS) {
  if (only && !only.has(s.key)) continue;
  /* skip: true 的步骤**只有被 --only 点名才跑**（2026-12-03 加，otcnav 用）：
     否则「全量 daily」会把它一起跑掉，又回到「场外读数早于快照」的硬失败 ✓ */
  if (s.skip && !(only && only.has(s.key))) { console.log("  · " + s.label + " —— 已停用（skip），需要时用 --only=" + s.key + " 手工跑"); continue; }
  const t = Date.now();
  process.stdout.write("  " + s.label + " … ");
  try {
    /* ⚠ 支持 step 自带参数（2026-11-26 加）——
       `refresh-otc-nav.mjs` 默认是 dry-run，不加 `--write` 等于白跑一遍 ✗ */
    const out = execFileSync(process.execPath, [s.file, ...(s.args || [])], { cwd: fileURLToPath(ROOT), encoding: "utf8" });
    const lines = out.trim().split("\n").filter(Boolean);
    const hints = lines.filter((l) => /净值还没公布|未公布/.test(l));
    /* 「结论行」= 最后一条**不是**提示的行（否则 ⏳ 那句会被印两遍 ✗） */
    const tail = lines.filter((l) => !/净值还没公布|未公布/.test(l)).at(-1) || "";
    console.log("✓ " + ((Date.now() - t) / 1000).toFixed(1) + "s  " + tail.slice(0, 120));
    /* 把「⏳ 净值未公布」这类**成功但有缺口**的提示带出来（别让人以为全齐了 ✓） */
    hints.forEach((l) => console.log("      " + l.trim()));
  } catch (e) {
    console.log("✗ 失败");
    bad.push(s.label + "：\n" + String(e.stdout || "") + String(e.stderr || "") + String(e.message || ""));
  }
}
console.log("");
if (bad.length) {
  console.error("✗ 有 " + bad.length + " 项失败（其余已成功写入、不会回滚）：\n" + bad.join("\n"));
  process.exit(1);
}
console.log("✓ 全部完成（" + ((Date.now() - t0) / 1000).toFixed(1) + "s）。建议随后跑 node scripts/verify-all.mjs 确认门禁 ✓");
