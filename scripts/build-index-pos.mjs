#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────────────
   持仓标的的「跟踪指数口径」读数（scripts/build-index-pos.mjs）

   为什么需要这一块（2026-12-05 加，用户点单）：
     · 588170 科创半导体ETF华夏 做过**份额拆分**（累计净值 2.42 vs 单位 0.81，约 1:3），
       ETF 价格序列跨拆分**不可比** —— 拿它算「我的成本落在历史什么位置」会得出 −47% 这种假象 ✗
     · 指数没有拆分、没有溢价折价 → 用它回答「我买的时候市场在什么位置」才干净 ✓

   输出（写进 data.js 的 INDEX_POS）：
     px / pxDate                指数最新收盘与日期
     lo52 / hi52                **52 周**区间（收盘口径，与 TREND 同尺）
     lo5y / hi5y                **有史以来**（本脚本取 2021-01 起）区间
     pos52 / pos5y              现价在区间中的分位（0~100 整数）
     costIdxSeg / costIdxAll    按买入金额加权的指数点位：
                                  Seg = **本段**（最近一次清仓之后，与持仓卡同一口径）
                                  All = 全部买入（含已清仓那一段，回答"历史上买在哪"）
     costPos52 / costPos5y      上面 All 的分位
     nBuySeg / nBuyAll          参与加权的买入笔数

   ⚠ 分位一律 (v − lo) / (hi − lo) × 100，四舍五入到整数，与页面上「成本位」同一套算法 ✓
   ⚠ 幂等：内容相同则跳过写盘（与 build-trend 同一条规矩）
   ───────────────────────────────────────────────────────────────────────────── */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data.js");
const UA = { "User-Agent": "Mozilla/5.0" };

/* 标的 → 跟踪指数（东财 secid 前缀：1=上证 0=深证 2=中证系）。
   ⚠ 950125 属「中证系」编号但托管在上证，东财用 **2.** 前缀；腾讯那条线（sh950125）查不到 ✗ */
const LINK = {
  "588170": { secid: "2.950125", code: "950125", name: "上证科创板半导体材料设备", since: "2021-01-01" },
};

const src = readFileSync(DATA, "utf8");
const ctx = vm.createContext({});
vm.runInContext(src + "\nthis.P=POSITIONS;", ctx, { timeout: 9000 });
const LOG = (ctx.P && ctx.P.log) || [];

const isSell = (e) => /卖出|减仓|清仓/.test(String(e.act || ""));

/* 本段起点：回放该标的流水，取最后一次份数归零之后的首次买入日
   （与页面 segmentsOf() 同一逻辑 —— 那边在 positions.html，这里只能各自实现一遍） */
function segStart(sym) {
  const es = LOG.filter((e) => e.sym === sym).slice().sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  let q = 0, from = null, closed = false;
  es.forEach((e) => {
    const n = +e.qty || 0;
    if (isSell(e)) { q = Math.max(0, q - n); if (q <= 1e-6) { from = null; q = 0; closed = true; } }
    else { if (!from) from = e.d; q += n; }
  });
  return closed ? from : null;
}

async function bars(secid, beg) {
  const url = "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=" + secid
    + "&fields1=f1,f2,f3&fields2=f51,f53&klt=101&fqt=1&beg=" + beg.replace(/-/g, "") + "&end=20500101";
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  const ks = j && j.data && j.data.klines;
  if (!Array.isArray(ks) || ks.length < 30) throw new Error("日线不足（" + (ks ? ks.length : 0) + " 根）");
  /* ["2026-12-04","3408.13", …] → { d, c } */
  return ks.map((s) => { const a = String(s).split(","); return { d: a[0], c: +a[1] }; })
    .filter((x) => Number.isFinite(x.c) && x.d);
}

/* ── A 股当日 bar 是否还没收盘（2026-12-08 加，与 fetch_and_update.mjs 同一套判定）──
   起因：12-08 14:31（北京，A 股还在盘中）的一次手动触发，把 950125 的**盘中**点位 3,476.66
   当成「12-08 收盘」写进 INDEX_POS —— pxDate / 52 周位置 / 历史分位 / 成本位全部跟着变，
   而收盘后又得再变一次 ✗
   → 最后一根若是**今天**且现在还没到收盘（15:00 ＋5 分钟缓冲），就把它丢掉，
     用上一交易日真正的收盘算（写出来的结果与旧值一致，脚本自己会「无变化，跳过写盘」✓）
   ⚠ 只有中国交易时段内触发才会命中；17:06 / 20:13 / 次日 05:47 三条定时跑都在收盘后 ✓ */
const A_CLOSE_MIN = 15 * 60 + 5;
function dropLiveAshareBar(bs, now = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const g = (t) => (p.find((x) => x.type === t) || {}).value;
  const today = g("year") + "-" + g("month") + "-" + g("day");
  const min = (+g("hour")) * 60 + (+g("minute"));
  if (!bs.length || bs.at(-1).d !== today || min >= A_CLOSE_MIN) return bs;
  return bs.slice(0, -1);
}

/* ── 回撤事件与分档（与 build-dd-hist.mjs **同一套算法**，字段名必须一致 ——
      页面的 ddRepairCard 直接吃这个结构 ✓ 2026-12-05 加，用户点单第 1 件）────────── */
const THRESH = 5;
function findEvents(S) {
  const ev = [];
  let peak = S[0].c, peakD = S[0].d, peakIdx = 0;
  let inDD = false, trough = Infinity, troughD = "", troughIdx = 0, maxDD = 0;
  for (let i = 1; i < S.length; i++) {
    const x = S[i];
    if (!inDD) {
      if (x.c > peak) { peak = x.c; peakD = x.d; peakIdx = i; continue; }
      if (x.c / peak - 1 <= -THRESH / 100) { inDD = true; maxDD = x.c / peak - 1; trough = x.c; troughD = x.d; troughIdx = i; }
    } else {
      if (x.c < trough) { trough = x.c; troughD = x.d; troughIdx = i; maxDD = x.c / peak - 1; }
      if (x.c >= peak) {
        ev.push({ peak: peakD, trough: troughD, recover: x.d, dd: +(maxDD * 100).toFixed(2),
          toTrough: troughIdx - peakIdx, toRecover: i - troughIdx, total: i - peakIdx, ongoing: false });
        inDD = false; peak = x.c; peakD = x.d; peakIdx = i;
      }
    }
  }
  if (inDD) {
    ev.push({ peak: peakD, trough: troughD, recover: null, dd: +(maxDD * 100).toFixed(2),
      toTrough: troughIdx - peakIdx, toRecover: null, total: null, ongoing: true,
      age: S.length - 1 - peakIdx,
      at: +((S.at(-1).c / peak - 1) * 100).toFixed(2),
      rebound: +((S.at(-1).c / trough - 1) * 100).toFixed(2) });
  }
  return ev;
}
const q2 = (a, p) => { const s2 = a.slice().sort((x, y) => x - y); return s2[Math.min(s2.length - 1, Math.floor(s2.length * p))]; };
const med = (a) => { const s2 = a.slice().sort((x, y) => x - y); return s2.length % 2 ? s2[(s2.length - 1) / 2] : Math.round((s2[s2.length / 2 - 1] + s2[s2.length / 2]) / 2); };
const BUCKETS = [
  { k: "d10", label: "−10 ~ −15%", lo: -15, hi: -10 },
  { k: "d15", label: "−15 ~ −20%", lo: -20, hi: -15 },
  { k: "d20", label: "−20 ~ −30%", lo: -30, hi: -20 },
  { k: "d30", label: "≤ −30%", lo: -Infinity, hi: -30 },
];
function statsOf(ev) {
  return BUCKETS.map((b) => {
    const g = ev.filter((e) => !e.ongoing && e.dd <= b.hi && e.dd > b.lo);
    const tot = g.map((e) => e.total);
    return {
      k: b.k, label: b.label, n: g.length,
      medianTotal: tot.length ? med(tot) : null,
      medianToTrough: g.length ? med(g.map((e) => e.toTrough)) : null,
      medianToRecover: g.length ? med(g.map((e) => e.toRecover)) : null,
      p25: tot.length ? q2(tot, 0.25) : null,
      p75: tot.length ? q2(tot, 0.75) : null,
      within: [21, 42, 63, 126].map((n) => ({ days: n, k: tot.filter((x) => x <= n).length, n: tot.length })),
    };
  });
}

const pxDateOf = (bs) => bs[bs.length - 1].d;
const pctOf = (v, lo, hi) => (hi > lo ? Math.round(((v - lo) / (hi - lo)) * 100) : null);
const lastOn = (bs, d) => { let hit = null; for (const b of bs) { if (b.d <= d) hit = b; else break; } return hit; };

const out = {};
for (const code of Object.keys(LINK)) {
  const cfg = LINK[code];
  let bs;
  try { bs = await bars(cfg.secid, cfg.since); }
  catch (e) { console.log("  ⚠ " + code + " 指数 " + cfg.code + " 抓取失败：" + e.message + "（保留旧值）"); continue; }

  /* 交易时段内触发时，日K 最后一根是当日盘中点位 —— 丢掉（见文件上方 dropLiveAshareBar 的注释）*/
  const closed = dropLiveAshareBar(bs);
  if (closed !== bs) console.log("  ⚠ " + code + " " + cfg.code + " 的 " + bs.at(-1).d + " 这根还没收盘，改用上一交易日 " + closed.at(-1).d + " 的收盘");
  bs = closed;

  const last = bs.at(-1);
  const oneYearAgo = new Date(Date.parse(last.d) - 365 * 864e5).toISOString().slice(0, 10);
  const w52 = bs.filter((b) => b.d >= oneYearAgo);
  const pick = (arr) => arr.reduce((a, b) => ({ lo: Math.min(a.lo, b.c), hi: Math.max(a.hi, b.c) }), { lo: Infinity, hi: -Infinity });
  const r52 = pick(w52), rAll = pick(bs);
  const lo52Date = (w52.find((b) => b.c === r52.lo) || {}).d || null;
  const hi52Date = (w52.find((b) => b.c === r52.hi) || {}).d || null;

  /* 买入 → 指数点位（用「买入日之前最后一个收盘」，与卡片里「指数点位」口径一致） */
  const buys = LOG.filter((e) => e.sym === (POSITIONS_NAME(code)) && !isSell(e) && (+e.qty || 0) > 0);
  const seg = segStart(POSITIONS_NAME(code));
  const weigh = (list) => {
    let amt = 0, pt = 0, n = 0;
    list.forEach((e) => {
      const b = lastOn(bs, e.d);
      if (!b) return;
      const a = (+e.qty || 0) * (+e.cost || 0);
      amt += a; pt += a * b.c; n++;
    });
    return n ? { idx: +(pt / amt).toFixed(2), n } : { idx: null, n: 0 };
  };
  const wSeg = weigh(seg ? buys.filter((e) => e.d >= seg) : buys);
  const wAll = weigh(buys);

  /* 回撤事件表（本指数自 2021 起）＋ 本段每笔买入对应的指数点位（页面横轴要用） */
  const ev = findEvents(bs);
  const st = statsOf(ev);
  const buyPts = (seg ? buys.filter((e) => e.d >= seg) : buys).map((e) => {
    const b = lastOn(bs, e.d);
    return b ? { d: e.d, pts: +b.c.toFixed(2), px: +(+e.cost).toFixed(4), qty: +e.qty || 0, amt: +((+e.qty || 0) * (+e.cost || 0)).toFixed(2) } : null;
  }).filter(Boolean);

  out[code] = {
    code: cfg.code, name: cfg.name,
    px: +last.c.toFixed(2), pxDate: last.d,
    lo52: +r52.lo.toFixed(2), hi52: +r52.hi.toFixed(2), lo52Date, hi52Date,
    lo5y: +rAll.lo.toFixed(2), hi5y: +rAll.hi.toFixed(2),
    pos52: pctOf(last.c, r52.lo, r52.hi), pos5y: pctOf(last.c, rAll.lo, rAll.hi),
    costIdxSeg: wSeg.idx, nBuySeg: wSeg.n,
    costIdxAll: wAll.idx, nBuyAll: wAll.n,
    costPos52: wAll.idx === null ? null : pctOf(wAll.idx, r52.lo, r52.hi),
    costPos5y: wAll.idx === null ? null : pctOf(wAll.idx, rAll.lo, rAll.hi),
    costIdxSegPts: wSeg.idx,          // 本段加权的指数点位（页面「成本」标记用）
    buyPts,                            // 本段每笔买入 → 指数点位（横轴山峰）
    dd: { since: bs[0].d, events: ev, stats: st },
    /* 样本年数 ＋ 是否「太短」——2026-12-05：950125 只有 2024-07 起的历史（2.4 年），
       在这上面算「全期分位 / 同档修复中位数」统计意义很弱 →
       页面据此把分位类数字**标灰**并注明样本年数（绝对点位照常显示）✓ */
    spanYears: +(((Date.parse(pxDateOf(bs)) - Date.parse(bs[0].d)) / 864e5) / 365.25).toFixed(1),
    thin: ((Date.parse(pxDateOf(bs)) - Date.parse(bs[0].d)) / 864e5) < 5 * 365.25,
    bars: bs.length,
  };
  const o = out[code];
  console.log("  " + code + " " + cfg.code + " " + cfg.name + "  " + o.px + "（" + o.pxDate + "）"
    + "  52周 " + o.lo52 + "~" + o.hi52 + "（" + o.pos52 + "%）"
    + "  全程 " + o.lo5y + "~" + o.hi5y + "（" + o.pos5y + "%）"
    + "  加权成本 " + (o.costIdxAll === null ? "—" : o.costIdxAll + "（" + o.costPos5y + "%）"));
}

function POSITIONS_NAME(code) {
  const h = ((ctx.P && ctx.P.hold) || []).find((x) => x.code === code);
  if (h) return h.sym;
  const it = LOG.find((e) => String(e.note || "").includes(code));
  return it ? it.sym : null;
}

if (!Object.keys(out).length) { console.log("没有可写的指数口径"); process.exit(0); }

const asOf = Object.values(out).map((x) => x.pxDate).sort().at(-1);
const block = "const INDEX_POS = " + JSON.stringify({ asOf, items: out }, null, 2).replace(/\n/g, "\n") + ";";
const re = /^const INDEX_POS = \{[\s\S]*?^\};/m;
const prev = src.match(re);
if (prev && prev[0] === block) { console.log("\nINDEX_POS 无变化，跳过写盘"); process.exit(0); }
const next = prev
  ? src.replace(re, block)
  : src.replace(/^const TREND = /m, "/* 指数口径（scripts/build-index-pos.mjs 生成）：ETF 的跟踪指数读数 ——\n"
      + "   588170 做过份额拆分，ETF 价格跨拆分不可比；指数无拆分、无溢价，用它算「买在历史什么位置」才干净 ✓ */\n"
      + block + "\n\nconst TREND = ");
writeFileSync(DATA, next);
console.log("\ndata.js: INDEX_POS 已写入（" + Object.keys(out).length + " 只 · asOf " + asOf + "）");
