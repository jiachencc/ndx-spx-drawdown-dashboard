#!/usr/bin/env node
/**
 * build-a-share.mjs —— A 股 ETF 回撤数据（ASHARE，供 a-share.html）
 *
 * 用户 2026-11-28：「这 6 只我其他关注的基金，也想做一个历史数据的 review，做成回撤决策看板」
 *
 * ── 为什么单开一页而不是塞进美股看板 ──────────────────────────────────
 *   两套标的的**决策变量根本不同**：美股那页看的是 NDX/SPX 回撤档位 + 估值分位 + VIX/美债；
 *   A 股这批是「宽基 / 行业主题 / 红利」，要的是**按各自波动率标定的档位** + 相对强度 + 拥挤度。
 *   塞在一起会让同一套阈值同时服务两类资产 → 必然有一边是错的 ✗
 *   → 共用 tokens.css / font.css / 门禁，但页面与数据分开；方法论（峰→收复、样本量警告）复用 ✓
 *
 * ── 数据源（2026-11-28 实测后定的顺序）──────────────────────────────
 *   ① **东财** `push2his`：一次给全史（`beg=0&lmt=10000`，前复权），实测 588170 400 根 / 159915 3,633 根，
 *      且收盘价与腾讯逐位一致（0.739 / 2.471）✓ —— 首选
 *   ② 腾讯 `fqkline` 兜底：单次上限 **640 根**（传 3000 报 param error），需按 2 年一段拼；
 *      ⚠ 实测**连续高频请求会返回 HTTP 501 + 反爬挑战页**（`var i=location.href;var v=window.btoa…`），
 *      所以放第二位、且窗口之间 sleep；空窗口（标的不存在的年份）直接跳过 ✓
 *
 * ── 口径（页面必须写出来）────────────────────────────────────────────
 *   ① 全部用**日收盘**（前复权）；回撤＝收盘 ÷ 历史最高收盘 − 1
 *   ② 档位**按各自年化波动率标定**，不是统一 −10/−20/−30 ——
 *      红利跌 −20% 是 2008 级别，半导体跌 −20% 只是噪音（67% 波动，一年来回两次）✓
 *   ③ 「同档修复」＝从**历史最高点**回撤首次触及该档 → 收盘收复前高的交易日数（与美股页同一套算法）；
 *      样本 < 3 次就明写「样本不足」，不给中位（短历史 ETF 的硬约束，别硬凑）✗
 *   ④ 曲线只存**近 3 年**（日收盘）：全史几万点没必要，档位判断看的是「现在离前高多远」✓
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "a-share-data.js");
const UA = { "User-Agent": "Mozilla/5.0", Referer: "https://finance.qq.com/" };

/* 关注/持仓清单（MANUAL）。名称用中文全名 —— 只给代码读者还要去查 ✗ */
const FUNDS = [
  { code: "sh588170", name: "科创半导体ETF华夏", idx: "半导体" },
  { code: "sh510300", name: "沪深300ETF华泰柏瑞", idx: "宽基" },
  { code: "sz159915", name: "创业板ETF易方达", idx: "成长" },
  { code: "sh588000", name: "科创50ETF华夏", idx: "成长" },
  { code: "sh513310", name: "中韩半导体ETF华泰", idx: "半导体" },
  { code: "sh515180", name: "红利ETF易方达", idx: "红利" },
];

/* 档位按年化波动率分档（2026-11-28 初值，用户可改）：波动越大，档位越深才叫「异常」 */
const tierOf = (vol) => (vol < 16 ? [-8, -15, -22]      // 红利类（15% 波动）
  : vol < 25 ? [-10, -18, -28]                          // 宽基（沪深300 18%）：2015 那种 −53% 也要落在档内
  : vol < 45 ? [-15, -28, -40]                          // 成长（创业板 38%）
  : vol < 55 ? [-18, -30, -45]                          // 科创50 48%
  : [-20, -35, -50]);                                   // 半导体 60%+（−20% 只是噪音）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ① 东财：一次拿全史（secid: 沪=1.xxxxxx / 深=0.xxxxxx） */
async function eastmoneyDaily(code) {
  const secid = (code.startsWith("sh") ? "1." : "0.") + code.slice(2);
  const u = "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=" + secid
    + "&fields1=f1,f2&fields2=f51,f53&klt=101&fqt=1&beg=0&end=20500101&lmt=10000";
  const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error("东财 " + code + " HTTP " + r.status);
  const j = await r.json().catch(() => null);
  const kl = (j && j.data && j.data.klines) || [];
  const rows = kl.map((x) => { const a = x.split(","); return { d: a[0], c: +a[1] }; })
    .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.d) && x.c > 0);
  if (rows.length < 60) throw new Error("东财 " + code + " 只给 " + rows.length + " 根");
  return rows;
}

/* ② 腾讯兜底：2 年一段 + 640 上限（窗口内取最后 640 根，所以窗口别超过 ~2.5 年） */
async function dailyAll(sym, y0, y1) {
  const seen = new Map();
  for (let y = y0; y <= y1; y += 2) {
    const from = y + "-01-01", to = Math.min(y + 1, y1) + "-12-31";
    const u = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param="
      + sym + ",day," + from + "," + to + ",640,qfq";
    const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(25000) });
    /* ⚠ 标的不存在的年份，腾讯直接回 501 / 空 data → 必须**跳过**这段窗口继续拼，
       不能抛错（588170 是 2025-04 才上市的，2010~2024 的窗口全是空的 ✗）*/
    if (!r.ok) { await sleep(60); continue; }
    const j = await r.json();
    const obj = (j.data || {})[sym] || {};
    const key = Object.keys(obj).find((k) => Array.isArray(obj[k]));
    (key ? obj[key] : []).forEach((x) => {
      const c = +x[2];
      if (/^\d{4}-\d{2}-\d{2}$/.test(x[0]) && c > 0) seen.set(x[0], c);
    });
    await sleep(60);   // 别打太急
  }
  const rows = [...seen.entries()].map(([d, c]) => ({ d, c })).sort((a, b) => (a.d < b.d ? -1 : 1));
  if (rows.length < 60) throw new Error(sym + " 只有 " + rows.length + " 根，数据不足");
  return rows;
}

const q2 = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2); };

/* 回撤事件（与美股页 build-dd-hist 同一套：峰→收复前高，交易日计） */
function episodes(S, thresh) {
  const ev = [];
  let peak = S[0].c, peakI = 0, inDD = false, trough = Infinity, trI = 0, maxDD = 0;
  for (let i = 1; i < S.length; i++) {
    const x = S[i];
    if (!inDD) {
      if (x.c > peak) { peak = x.c; peakI = i; continue; }
      if (x.c / peak - 1 <= -thresh / 100) { inDD = true; maxDD = x.c / peak - 1; trough = x.c; trI = i; }
    } else {
      if (x.c < trough) { trough = x.c; trI = i; maxDD = x.c / peak - 1; }
      if (x.c >= peak) {
        ev.push({ peakD: S[peakI].d, troughD: S[trI].d, recD: x.d, dd: +(maxDD * 100).toFixed(2),
          toTrough: trI - peakI, total: i - peakI, ongoing: false });
        inDD = false; peak = x.c; peakI = i;
      }
    }
  }
  if (inDD) {
    ev.push({ peakD: S[peakI].d, troughD: S[trI].d, recD: null, dd: +(maxDD * 100).toFixed(2),
      toTrough: trI - peakI, total: null, ongoing: true,
      age: S.length - 1 - peakI, at: +((S.at(-1).c / peak - 1) * 100).toFixed(2),
      rebound: +((S.at(-1).c / trough - 1) * 100).toFixed(2) });
  }
  return ev;
}

/* 旧数据（用于「历史不许缩水」保护）：CI 里东财不通时会走腾讯分段，
   而腾讯对高频请求会 501 → 某些窗口被跳过 → 该只的根数悄悄变少 ✗（正是本项目最忌讳的静默降级）
   → 任何一只比上一版少 10% 以上，整轮**放弃写盘**，保留旧的 a-share-data.js ✓ */
const PREV = (() => {
  try {
    const src = readFileSync(OUT, "utf8");
    const m = /const ASHARE = (\{[\s\S]*?\n\});/.exec(src);
    if (!m) return null;
    return JSON.parse(m[1]);
  } catch (e) { return null; }
})();
const prevBars = (code) => {
  const p = PREV && (PREV.items || []).find((x) => x.code === code);
  return p ? p.bars : 0;
};

const out = [];
for (const f of FUNDS) {
  let S, srcTry = "东财";
  try { S = await eastmoneyDaily(f.code); }
  catch (e) {
    console.warn("  ⚠ " + f.name + " 东财不通（" + e.message + "）→ 改走腾讯分段");
    srcTry = "腾讯";
    S = await dailyAll(f.code, 2010, 2026);
  }
  const px = S.at(-1).c, pxD = S.at(-1).d;
  const ath = Math.max(...S.map((x) => x.c));
  const athD = S.find((x) => x.c === ath).d;
  const w52 = S.slice(-250);
  const hi52 = Math.max(...w52.map((x) => x.c)), lo52 = Math.min(...w52.map((x) => x.c));
  const base = S.filter((x) => x.d < "2026-01-01").at(-1);
  /* 年化波动：近 250 个日收益的样本标准差 × √252 */
  const rs = [];
  for (let i = Math.max(1, S.length - 250); i < S.length; i++) rs.push(S[i].c / S[i - 1].c - 1);
  const mu = rs.reduce((a, b) => a + b, 0) / rs.length;
  const vol = Math.sqrt(rs.reduce((a, r) => a + (r - mu) ** 2, 0) / (rs.length - 1)) * Math.sqrt(252) * 100;
  const tiers = tierOf(vol);
  const ev = episodes(S, Math.abs(tiers[0]));       // 最浅一档起算，保证样本够用
  /* 深度分档统计：用「该只自己的档位」切，而不是统一的 10/20/30 */
  const bounds = [tiers[0], tiers[1], tiers[2], -Infinity];
  const stats = bounds.map((lo, i) => {
    const hi = i === 0 ? 0.0001 : bounds[i - 1];
    const g = ev.filter((e) => !e.ongoing && e.dd <= hi && e.dd > lo);
    const tot = g.map((e) => e.total);
    return {
      label: (lo === -Infinity ? "≤ " + tiers[2] : lo + "~" + hi) + "%",
      lo, hi, n: g.length,
      medianTotal: tot.length ? med(tot) : null,
      p25: tot.length ? q2(tot, 0.25) : null,
      p75: tot.length ? q2(tot, 0.75) : null,
      within: [63, 126, 252].map((n) => ({ days: n, k: tot.filter((x) => x <= n).length, n: tot.length })),
    };
  });
  /* 曲线：近 3 年（≈750 根），只留日期与收盘 */
  const curve = S.slice(-750).map((x) => [x.d, +x.c.toFixed(3)]);
  out.push({
    code: f.code.slice(2), sym: f.code, name: f.name, group: f.idx, src: srcTry,
    px: +px.toFixed(3), pxDate: pxD,
    start: S[0].d, bars: S.length,
    ath: +ath.toFixed(3), athDate: athD,
    hi52: +hi52.toFixed(3), lo52: +lo52.toFixed(3),
    ddAth: +((px / ath - 1) * 100).toFixed(2),
    dd52: +((px / hi52 - 1) * 100).toFixed(2),
    pos52: Math.round((px - lo52) / ((hi52 - lo52) || 1) * 100),
    ytd: +((px / base.c - 1) * 100).toFixed(2),
    vol: +vol.toFixed(0),
    tiers, stats,
    mdd: ev.length ? +Math.min(...ev.map((e) => e.dd)).toFixed(1) : null,
    events: ev.length,
    ongoing: ev.filter((e) => e.ongoing).map((e) => ({ peakD: e.peakD, dd: e.dd, age: e.age, at: e.at, rebound: e.rebound }))[0] || null,
    curve,
  });
  const last = out.at(-1);
  const pb = prevBars(last.code);
  if (pb && last.bars < pb * 0.9) {
    throw new Error(last.name + " 根数 " + pb + " → " + last.bars + "（疑似取数窗口丢失）→ 放弃写盘，保留旧数据");
  }
  console.log("· " + f.name + "（" + last.code + "） " + last.start + " 起 " + last.bars + " 根"
    + " · 距ATH " + last.ddAth + "% · 年内 " + last.ytd + "% · 波动 " + last.vol + "%"
    + " · 档位 " + last.tiers.join("/") + " · 事件 " + last.events + " 次");
}

/* 相关性：近 1 年（250 根）共同交易日的日收益 */
const cut = (x) => new Map(x.curve.map(([d, c]) => [d, c]));
const maps = out.map((x) => cut(x));
const dates = [...maps[0].keys()].filter((d) => maps.every((m) => m.has(d))).sort().slice(-250);
const rets = maps.map((m) => dates.map((d, i) => (i === 0 ? 0 : m.get(d) / m.get(dates[i - 1]) - 1)));
const corr = (A, B) => {
  const n = A.length, ma = A.reduce((s, v) => s + v, 0) / n, mb = B.reduce((s, v) => s + v, 0) / n;
  let c = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { c += (A[i] - ma) * (B[i] - mb); va += (A[i] - ma) ** 2; vb += (B[i] - mb) ** 2; }
  return va && vb ? +(c / Math.sqrt(va * vb)).toFixed(2) : null;
};
const matrix = out.map((_, i) => out.map((__, j) => (i === j ? 1 : corr(rets[i], rets[j]))));
console.log("\n相关性（近 " + dates.length + " 个共同交易日）已算");

/* ── 市场环境（2026-11-28 加）──
   参考用户给的 yangyangyang.org「全市场温度计」：**只取四个对回撤决策真正有用的读数**，
   不做 5,500 只的全市场扫描（那是看盘器，不是决策页）：
     ① 两市成交额（沪＋深，含与上一交易日对比）—— 缩量阴跌 vs 放量恐慌
     ② 涨跌家数（沪＋深）—— 是普跌还是结构性
     ③ 涨停家数 —— A 股版的情绪极值
     ④ 沪深300 / 科创50 当日涨跌 —— 大盘与你这批标的方向是否一致
   ⚠ 实测：跌停池 / 炸板池（push2ex 的 DTPool / ZBPool）返回 rc=206 拿不到数据，本版不做 ✓
   ⚠ 全部包在 try 里：拿不到就写 null，页面隐藏这一条 —— 不允许把上一交易日的数当成今天的 ✓ */
async function marketEnv(asOfDate) {
  const UA2 = { "User-Agent": "Mozilla/5.0" };
  const idx = {};
  const u = "https://push2.eastmoney.com/api/qt/ulist.np/get?secids=1.000001,0.399106,1.000300,1.000688"
    + "&fields=f2,f3,f6,f12,f14,f104,f105,f106&fltt=2";
  const r = await fetch(u, { headers: UA2, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("指数 HTTP " + r.status);
  const j = await r.json();
  ((j.data && j.data.diff) || []).forEach((x) => { idx[x.f12] = x; });
  const sh = idx["000001"], sz = idx["399106"];
  if (!sh || !sz) throw new Error("缺沪深指数读数");

  /* 昨日成交额：指数日线的 f57（成交额），各取最后 2 根 */
  const prevAmt = async (secid) => {
    const k = "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=" + secid
      + "&fields1=f1,f2&fields2=f51,f57&klt=101&fqt=1&beg=0&end=20500101&lmt=3";
    const rr = await fetch(k, { headers: UA2, signal: AbortSignal.timeout(20000) });
    const jj = await rr.json().catch(() => null);
    const kl = (jj && jj.data && jj.data.klines) || [];
    const rows = kl.map((x) => { const a = x.split(","); return { d: a[0], amt: +a[1] }; }).filter((x) => x.amt > 0);
    const i = rows.findIndex((x) => x.d === asOfDate);
    return i > 0 ? rows[i - 1].amt : (rows.length > 1 ? rows[rows.length - 2].amt : null);
  };
  const todayAmt = (sh.f6 || 0) + (sz.f6 || 0);
  let prevTotal = null;
  try {
    const [p1, p2] = await Promise.all([prevAmt("1.000001"), prevAmt("0.399106")]);
    if (p1 && p2) prevTotal = p1 + p2;
  } catch (e) { /* 昨日拿不到就只显示当日额 */ }

  /* 涨停家数（push2ex 涨停池给了 tc = 总数，一次请求就够） */
  let limitUp = null;
  try {
    const d = asOfDate.replace(/-/g, "");
    const z = "https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989"
      + "&dpt=wz.ztzt&Pageindex=0&pagesize=1&sort=fbt:asc&date=" + d;
    const rz = await fetch(z, { headers: UA2, signal: AbortSignal.timeout(20000) });
    const jz = await rz.json().catch(() => null);
    if (jz && jz.data && Number.isFinite(jz.data.tc)) limitUp = jz.data.tc;
  } catch (e) { /* 拿不到就不显示 */ }

  const up = (sh.f104 || 0) + (sz.f104 || 0);
  const dn = (sh.f105 || 0) + (sz.f105 || 0);
  const flat = (sh.f106 || 0) + (sz.f106 || 0);
  return {
    asOf: asOfDate,
    amount: { today: Math.round(todayAmt / 1e8), prev: prevTotal ? Math.round(prevTotal / 1e8) : null,
      chg: prevTotal ? +((todayAmt / prevTotal - 1) * 100).toFixed(1) : null },
    breadth: { up, down: dn, flat, total: up + dn + flat, ratio: dn ? +(up / dn).toFixed(2) : null },
    limitUp, stocks: up + dn + flat,
    idx: {
      hs300: { pct: idx["000300"] ? +idx["000300"].f3 : null, close: idx["000300"] ? idx["000300"].f2 : null },
      star50: { pct: idx["000688"] ? +idx["000688"].f3 : null, close: idx["000688"] ? idx["000688"].f2 : null },
    },
  };
}

const payload = {
  asOf: out.map((x) => x.pxDate).sort().at(-1),
  basis: "日收盘（前复权）；回撤＝收盘 ÷ 历史最高收盘 − 1；档位按各自年化波动率标定；"
    + "「同档修复」＝从历史最高点回撤首次触及该档 → 收盘收复前高的交易日数（样本 <3 次不给中位）；曲线为近 3 年",
  src: "东财 push2his 日线（前复权，全史一次取；不通时退腾讯 fqkline 分段拼接）",
  corrDates: dates.length,
  corr: matrix,
  items: out,
  market: null,   // 下面 try 里填
};
/* 市场环境：失败不影响主数据（只把 market 留空，页面自动隐藏那一条）*/
try {
  payload.market = await marketEnv(payload.asOf);
  const m = payload.market;
  console.log("\n市场环境：" + m.amount.today + " 亿（" + (m.amount.chg === null ? "—" : (m.amount.chg > 0 ? "+" : "") + m.amount.chg + "%")
    + " vs 昨日）· 涨跌 " + m.breadth.up + "/" + m.breadth.down + "（比 " + m.breadth.ratio + "）· 涨停 " + (m.limitUp ?? "—")
    + " · 沪深300 " + (m.idx.hs300.pct ?? "—") + "% · 科创50 " + (m.idx.star50.pct ?? "—") + "%");
} catch (e) {
  console.warn("  ⚠ 市场环境取数失败（" + e.message + "）→ 页面隐藏该条");
}
const body = "/* AUTO（低频）：A 股 6 只 ETF 的回撤数据（scripts/build-a-share.mjs 整块重写）\n"
  + " * 口径见页脚与各块注释；只给 a-share.html 用，不参与美股页 ✓ */\n"
  + "const ASHARE = " + JSON.stringify(payload, null, 0).replace(/"([a-zA-Z0-9_]+)":/g, "$1: ") + ";\n";
writeFileSync(OUT, body);
console.log("\na-share-data.js 已写入 " + (body.length / 1024).toFixed(0) + " KB · asOf " + payload.asOf);
