#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────────────
   场内标的的「技术面读数」（scripts/build-trend.mjs）
   对**每一只场内标的**（在持 ＋ 已清仓）抓日线，写进 data.js 的 TREND：

     px / pxDate        最新收盘与日期（东财日线，fqt=1）
     ma50 / ma200       均线；aboveMa50 / aboveMa200  现价在均线上下
     rsi14              RSI（简单窗口，与页面 SOURCE_META 里写的口径一致）
     pos52 / hi52 / lo52 / distHi   52 周区间位置、高点、低点、距高点
     dif / dea / bull / aboveZero / crossType / crossDate / crossAgo   MACD(12,26,9)

   两处消费者：
     · 持仓卡「趋势」一行 —— 长期 MA200 / 中期 MA50 / RSI / 位置
     · 「已清仓标的后市」卡 —— 现价 ＋ MACD 状态
   （原来只服务后者，块名叫 SELL_AFTER；2026-11-02 起两份用途合并成 TREND，
     避免同一份日线算两遍、两块数据各说各话 ✗）

   ⚠ MACD **只作观察**：实测三只持仓 ETF 的金叉 20 日胜率 63~65%，
     与「随便哪天买」的基线（64%/70%/58%）持平甚至更低 → 卡面不画箭头、不写「要涨」✗
   ⚠ 卖出价与份数**不进这个块** —— 那是 POSITIONS.log 的事实，页面直接读，避免两份来源 ✗
   ⚠ 幂等：内容相同则跳过写盘。
   ───────────────────────────────────────────────────────────────────────────── */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data.js");
const UA = { "User-Agent": "Mozilla/5.0" };
const secid = (code) => (/^(15|16|00|30)/.test(code) ? "0." : "1.") + code;

const src = readFileSync(DATA, "utf8");
const ctx = vm.createContext({});
/* ⚠ 场内标的（含已清仓）在 HOLD_HIST.items（带 code / closed），
   不在 CLOSED.items —— 后者是**场外**已清仓的基金（债基那批）✗ 两个块容易混 */
vm.runInContext(src + "\nthis.H=HOLD_HIST;this.D=DEFAULT;", ctx, { timeout: 9000 });
const items = ((ctx.H && ctx.H.items) || []).filter((x) => x && x.code);
if (!items.length) { console.log("没有场内标的，跳过"); process.exit(0); }

const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; return a.map((v, i) => (i ? (e = v * k + e * (1 - k)) : (e = v))); };
const sma = (a, n) => { if (a.length < n) return null; return a.slice(-n).reduce((x, y) => x + y, 0) / n; };
/* RSI14：简单窗口（与页面 SOURCE_META 里「simple-window RSI14」同一口径 ✓） */
const rsiLast = (cl, n = 14) => {
  if (cl.length <= n) return null;
  let g = 0, l = 0;
  for (let i = cl.length - n; i < cl.length; i++) {
    const d = cl[i] - cl[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  return (g + l) ? (g / (g + l)) * 100 : 50;
};

const out = {};
let asOf = "";

for (const it of items) {
  /* ⚠ 按日期取最近 500 天，不再 `beg=0` 拉全部历史（2026-11-27）——
     本脚本只用到 MA200（200 个交易日）、52 周区间（约 250 天）、MACD(26)、RSI(14) →
     260 根就够；原来拉全史（159941 有 3000+ 根，是需求的 10 倍以上）✗
     而下面的腾讯兜底一直是 `,,400,`（400 根）—— 两边口径本来就不一致 ✗
     500 天（约 340 个交易日）留足缓冲，且与腾讯的 400 根同量级 ✓ */
  const fromDay = new Date(Date.now() - 500 * 86400000).toISOString().slice(0, 10).replace(/-/g, "");
  const url = "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=" + secid(it.code)
    + "&fields1=f1,f2&fields2=f51,f53&klt=101&fqt=1&beg=" + fromDay + "&end=20500101";
  /* ⚠ 2026-11-25 加腾讯兜底（GitHub Actions 的 runner 在海外，东财 K 线接口经常
     `fetch failed` / `SocketError: other side closed` 整批抓不到 —— 实测 6 只全失败，
     于是 TREND 永远停在旧值、而 CI 又因后续步骤崩掉一直红 ✗）
     腾讯的 fqkline 在同一条流水线里是通的（fetch_and_update 的 premium 就走它）→ 东财失败就切它 ✓
     ⚠ 两者字段顺序不同：东财 `日期,收盘,成交量…`（取 [0]/[1]）、
       腾讯 `[日期, 开, 收, 高, 低, 量]`（收盘在**索引 2**）—— 取错一位会全盘错 ✗ */
  const tencentSym = (code) => (/^(15|16|00|30)/.test(code) ? "sz" : "sh") + code;
  const fetchTencent = async (code) => {
    const u = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=" + tencentSym(code) + ",day,,,400,qfq";
    const res = await fetch(u, { headers: UA, signal: AbortSignal.timeout(20000) });
    const j = await res.json();
    const d = (j.data || {})[tencentSym(code)] || {};
    const arr = d.qfqday || d.day || [];
    return arr.map((r) => ({ d: r[0], c: +r[2] }))
      .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.d) && Number.isFinite(x.c) && x.c > 0);
  };
  let rows;
  try {
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20000) });
    const j = await res.json();
    rows = ((j.data && j.data.klines) || [])
      .map((s) => { const [d, c] = s.split(","); return { d, c: +c }; })
      .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.d) && Number.isFinite(x.c) && x.c > 0);
    if (rows.length < 60) throw new Error("东财只给 " + rows.length + " 根");
  } catch (e) {
    try {
      rows = await fetchTencent(it.code);
      if (rows.length < 60) throw new Error("腾讯只给 " + rows.length + " 根");
      console.warn("  " + it.code + " 东财不可用（" + e.message + "）→ 改用腾讯 " + rows.length + " 根 ✓");
    } catch (e2) {
      console.warn("  " + it.code + " 取价失败：" + e2.message + "（保留旧值）");
      continue;
    }
  }
  if (rows.length < 60) { console.warn("  " + it.code + " 日线不足，跳过"); continue; }

  const cl = rows.map((r) => r.c), n = cl.length, last = cl[n - 1];
  const e12 = ema(cl, 12), e26 = ema(cl, 26);
  const dif = cl.map((_, i) => e12[i] - e26[i]);
  const dea = ema(dif, 9);
  let crossType = null, crossIdx = -1;
  for (let i = n - 1; i >= 1; i--) {
    if (dif[i] > dea[i] && dif[i - 1] <= dea[i - 1]) { crossType = "gold"; crossIdx = i; break; }
    if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) { crossType = "death"; crossIdx = i; break; }
  }
  /* ── 月末收盘（2026-11-02 加）───────────────────────────────────────────
     用途：「场内账户统计」里点开某个月，要看「**我的纳指 ETF** 那个月涨多少」——
     这个数只有 ETF 自己的月末收盘能算；HOLD_HIST 的 val 是**成本**（26,200 × 2.1229 = 55,619），
     拿 val ÷ qty 当价格会得出「10 月 +1.49%」而真实是 −4.96% ✗
     只存近 **12 个月末**（12 × 标的数 个值，几百字节）—— 再多也没人看 ✓ */
  const mo = {};
  rows.forEach((r) => {
    const ym = r.d.slice(0, 7);
    if (!mo[ym] || r.d > mo[ym].d) mo[ym] = { d: r.d, c: r.c };
  });
  const moOut = {};
  Object.keys(mo).sort().slice(-12).forEach((ym) => { moOut[ym] = +mo[ym].c.toFixed(3); });

  const w = cl.slice(-252);
  const hi = Math.max(...w), lo = Math.min(...w);
  const ma50 = sma(cl, 50), ma200 = sma(cl, 200);
  /* ── 52 周分位用**哪把尺**（2026-11-02 定）────────────────────────────────
     持仓卡上方那条水位梯用的是 DEFAULT[报价键] 的 low52 / ath（**盘中**最高最低），
     胶囊里的「成本位」也是在**这把尺**上量的。
     本块原先自己按收盘价取 252 根算区间（1.251~1.769），与卡面那把（1.244~1.795）不是同一把 ✗
     → 同一张卡上出现「成本 67% / 现价 76%」，读者一算 (1.643−1.244)/(1.795−1.244)=72% 对不上 ✗
     现在统一到**卡面那把尺**（pos52），收盘口径留作 pos52c 备查。 */
  const QK = { ndx: "etfNdx", spx: "etfSpx" };
  const dq = (ctx.D && ctx.D[QK[it.idx] || it.idx]) || null;
  const useCard = !!(dq && Number.isFinite(dq.low52) && Number.isFinite(dq.ath) && dq.ath > dq.low52);

  /* ⚠ 先把 px / 均线都归到 3 位小数，再用**归约后的值**比大小（2026-11-27 修）——
     原来 `aboveMa200` 用全精度 `last > ma200`，而 `px` / `ma200` 都做了 toFixed(3)：
       实测反例：last = 1.5206、ma200 = 1.5205
         → 全精度：last > ma200 = **true**
         → 展示值：px = 1.521、ma200 = 1.521 → `px > ma200` = **false**
       两个字段自相矛盾 ✗ `check-data` 报「TREND.159941 aboveMa200 与 px/ma200 不一致」，
       CI 直接判候选无效、整条流水线回滚（2026-11-27 03:38 实测）
     这类「浮点边界」只在两个数极接近时触发，平时不会出现 —— 所以一直没被发现 ✗ */
  const pxR = +last.toFixed(3);
  const ma50R = ma50 === null ? null : +ma50.toFixed(3);
  const ma200R = ma200 === null ? null : +ma200.toFixed(3);
  out[it.code] = {
    name: it.name,
    closed: !!it.closed,
    px: pxR,
    pxDate: rows[n - 1].d,
    ma50: ma50R,
    ma200: ma200R,
    aboveMa50: ma50R === null ? null : pxR > ma50R,
    aboveMa200: ma200R === null ? null : pxR > ma200R,
    rsi14: rsiLast(cl) === null ? null : +rsiLast(cl).toFixed(0),
    /* ⚠ 必须 clamp 到 [0,100]（2026-11-07 踩到）：收盘价跌破 52 周低点时算出来是 **−2** ✗
       （160644 港美互联网LOF：现价 1.509 而它自己的 52 周低点 1.43 是「卡片尺」的、不是收盘口径的）
       pos52 是「区间位置」，小于 0 或大于 100 都没有意义 ✓ */
    pos52: Math.max(0, Math.min(100, +((((last - (useCard ? dq.low52 : lo)) / (hi - (useCard ? dq.low52 : lo))) * 100).toFixed(0)))),
    pos52c: Math.max(0, Math.min(100, +(((last - lo) / (hi - lo)) * 100).toFixed(0))),   // 收盘口径（备查，不在卡面出现）
    pos52Lo: +(useCard ? dq.low52 : lo).toFixed(3),
    pos52Hi: +hi.toFixed(3),   // 2026-12-02：上界统一为收盘口径 52 周高（原来是 dq.ath）
    hi52: +hi.toFixed(3),
    lo52: +lo.toFixed(3),
    mo: moOut,                       // 月末收盘（近 12 个月），给「逐月对照」用 ✓
    distHi: +((last / hi - 1) * 100).toFixed(1),
    dif: +dif[n - 1].toFixed(4),
    dea: +dea[n - 1].toFixed(4),
    bull: dif[n - 1] > dea[n - 1],
    aboveZero: dif[n - 1] > 0,
    crossType,
    crossDate: crossIdx >= 0 ? rows[crossIdx].d : null,
    crossAgo: crossIdx >= 0 ? n - 1 - crossIdx : null,
  };
  if (rows[n - 1].d > asOf) asOf = rows[n - 1].d;
  const o = out[it.code];
  console.log("  " + it.code + " " + String(it.name).padEnd(14) + " 收 " + o.px + "（" + o.pxDate + "）"
    + " · MA200 " + (o.aboveMa200 ? "上" : "下") + " MA50 " + (o.aboveMa50 ? "上" : "下")
    + " · RSI " + o.rsi14 + " · 现价位置 " + o.pos52 + "%（尺 " + o.pos52Lo + "~" + o.pos52Hi + "）"
    + " · MACD " + (o.bull ? "多头" : "空头"));
}

if (!Object.keys(out).length) { console.warn("一只都没拿到，放弃写盘"); process.exit(0); }

const block = "const TREND = " + JSON.stringify({
  asOf,
  note: "场内标的的技术面读数（东财日线 fqt=1）：均线 / RSI14（简单窗口）/ 52 周位置 / MACD(12,26,9)。"
    + "MACD 与 RSI 只作观察、不进任何决策。由 scripts/build-trend.mjs 生成。",
  items: out,
}, null, 2) + ";";

const re = /^const TREND = \{[\s\S]*?^\};/m;
const prev = src.match(re);
if (prev) {
  if (prev[0] === block) { console.log("\nTREND 无变化，跳过写盘"); process.exit(0); }
  writeFileSync(DATA, src.replace(prev[0], () => block));
} else {
  /* 首次：放在 SELL_AFTER 原来的位置（若还有），否则放 CLOSED 之前 */
  const oldSA = src.match(/^const SELL_AFTER = \{[\s\S]*?^\};\n\n/m);
  const anchor = src.match(/^const CLOSED = \{/m);
  if (oldSA) writeFileSync(DATA, src.replace(oldSA[0], block + "\n\n"));
  else if (anchor) writeFileSync(DATA, src.slice(0, anchor.index) + block + "\n\n" + src.slice(anchor.index));
  else throw new Error("找不到插入锚点");
}
console.log("\n✓ TREND 已写入：" + Object.keys(out).length + " 只，asOf " + asOf);
