#!/usr/bin/env node
"use strict";
/* 持有 QDII 的月均 / 年均溢价（PREM_HIST）—— 2026-12-17 加
 *
 * 回答「溢价是不是一直在涨」：
 *   · 月均＝当月所有交易日溢价的**交易日等权平均**（不是月末那一天的快照 ✗）
 *   · 年均＝当年所有交易日溢价的等权平均；当年未走完标 partial:true，不当整年用 ✗
 *   · 口径与 PREM_SCAN 完全一致：收盘价(t) ÷ **前一交易日**单位净值 − 1
 *     QDII 净值当晚才出、收盘那一刻只知道昨晚那档；缺前一交易日净值整天跳过，
 *     |溢价| > 30% 视为净值/价格错位脏点剔除 ✓
 *     三套口径不能混：卡头胶囊＝收盘÷最近净值（异步）、流水＝成交价÷当日净值、
 *     这里与扫描卡＝收盘÷前一交易日净值（同日对齐）✓
 *
 * 为什么不用 PREM_SCAN.chart.series：它只有 260 根（≈1 年），装不下 3 年 ✗。
 * 净值仍走东财 pingzhongdata（一个请求给全史 2700+ 点），日K 走东财 push2his ✓。
 * 标的只放**当前持有的三只 QDII**（159941 / 513650 / 513880）——
 * 科创半导体ETF华夏（588170）是 A 股行业 ETF、且做过 1:3 拆分，跨拆分溢价不可比 ✗
 *
 * 窗口：最近 3 个自然年（今年 + 前两年），月度 36 根；上市晚的标的早期月份记 null 不补零 ✓
 * 写盘：整块重写 data.js 的 `const PREM_HIST = {...};`，校验后原子写，失败不动原文件。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { atomicWrite } from "./data-quality.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const dataFile = join(ROOT, "data.js");
const UA = { "User-Agent": "Mozilla/5.0", Referer: "https://fund.eastmoney.com/" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DROP = 30;

/* [代码, 中文名, 市场前缀 0=深 1=沪] */
const UNIVERSE = [
  ["159941", "纳指ETF广发", 0],
  ["513650", "标普500ETF南方", 1],
  ["513880", "日经225ETF华安", 1],
];
const d8 = (ts) => new Date(ts + 8 * 3600e3).toISOString().slice(0, 10);   // pingzhongdata 时间戳按 +08:00 取净值日
const r2 = (x) => Math.round(x * 100) / 100;

async function navAll(code) {
  const r = await fetch(`https://fund.eastmoney.com/pingzhongdata/${code}.js`, { headers: UA });
  const s = await r.text();
  const m = s.match(/var Data_netWorthTrend\s*=\s*(\[[\s\S]*?\]);/);
  if (!m) return [];
  return JSON.parse(m[1]).map((p) => ({ d: d8(p.x), v: +p.y })).filter((x) => x.v > 0).sort((a, b) => a.d.localeCompare(b.d));
}
async function kAll(code, market) {
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${market}.${code}`
    + `&fields1=f1,f2&fields2=f51,f53&klt=101&fqt=0&beg=0&end=20500101`;
  const j = await (await fetch(url, { headers: UA })).json();
  return ((j.data && j.data.klines) || [])
    .map((s) => { const [d, c] = s.split(","); return { d, c: +c }; })
    .filter((x) => x.c > 0);
}

const items = {};
for (const [code, name, market] of UNIVERSE) {
  await sleep(120);
  let ns = [], ks = [];
  try { ns = await navAll(code); } catch (e) { console.warn("  " + code + " 净值失败：" + e.message); continue; }
  try { ks = await kAll(code, market); } catch (e) { console.warn("  " + code + " K线失败：" + e.message); continue; }
  const navMap = new Map(ns.map((x) => [x.d, x.v]));
  const rows = [];
  let dropped = 0;
  for (let i = 1; i < ks.length; i++) {
    const prevNav = navMap.get(ks[i - 1].d);           // ★ 必须是前一交易日，拿更早的凑会整体虚高 ✗
    if (!prevNav) continue;
    const p = (ks[i].c / prevNav - 1) * 100;
    if (Math.abs(p) > DROP) { dropped++; continue; }
    rows.push({ d: ks[i].d, p });
  }
  if (rows.length < 250) { console.warn("  " + name + "（" + code + "）干净样本不足 " + rows.length + "，跳过"); continue; }
  items[code] = { name, rows, dropped };
}
/* 三只必须齐：缺一只就整体不写（PREM_HIST 的月/年要横向对比，残缺覆盖无意义 ✓） */
const lack = UNIVERSE.filter(([c]) => !items[c]).map(([c, n]) => n + "（" + c + "）");
if (lack.length) {
  console.log("⚠ 缺 " + lack.join("、") + "，放弃写盘 —— 保留上一版 PREM_HIST ✓");
  process.exit(0);
}
/* 公共日：三只都截到同一天（最保守），否则「今年均值」跨不同截止日 ✗ */
const asOf = items[UNIVERSE[0][0]].rows.at(-1).d;
for (const k of Object.keys(items)) items[k].rows = items[k].rows.filter((r) => r.d <= asOf);
const yNow = +asOf.slice(0, 4);
const yFrom = yNow - 2;                       // 最近 3 个自然年（今年 + 前两年）

const out = {};
for (const [code, name] of UNIVERSE) {
  const rows = items[code].rows;
  /* 月度：从 yFrom-01 到 asOf 所在月（共 36 根），交易日等权；
     样本 < 5 天的月份记 avg:null（上市晚 / 刚开头那几天）—— 不拿 0 冒充「没溢价」✗ */
  const monthly = [];
  for (let y = yFrom; y <= yNow; y++) {
    for (let mo = 1; mo <= 12; mo++) {
      if (y === yNow && mo > +asOf.slice(5, 7)) break;
      const ym = y + "-" + String(mo).padStart(2, "0");
      const a = rows.filter((r) => r.d.slice(0, 7) === ym).map((r) => r.p);
      monthly.push({ m: ym, avg: a.length >= 5 ? r2(a.reduce((s, v) => s + v, 0) / a.length) : null, n: a.length });
    }
  }
  /* 年度：当年标 partial（未走完），完整年份不标；样本 < 30 天记 null */
  const yearly = [];
  for (let y = yFrom; y <= yNow; y++) {
    const a = rows.filter((r) => r.d.slice(0, 4) === String(y)).map((r) => r.p);
    yearly.push({ y, avg: a.length >= 30 ? r2(a.reduce((s, v) => s + v, 0) / a.length) : null,
      n: a.length, ...(y === yNow ? { partial: true } : {}) });
  }
  out[code] = { name, from: rows[0].d, days: rows.length, dropped: items[code].dropped, monthly, yearly };
}

const PREM_HIST = {
  asOf,
  basis: "月均/年均＝区间内每个交易日溢价的等权平均；溢价(t)＝收盘价(t)÷前一交易日单位净值−1；"
    + "缺前一交易日净值整天跳过；|溢价|>30% 剔脏；样本不足的月/年记 null（不拿 0 冒充）；当年标 partial",
  window: { years: 3, months: 36 },
  items: out,
};

const src = readFileSync(dataFile, "utf8");
const body = "const PREM_HIST = " + JSON.stringify(PREM_HIST, null, 1) + ";";
const header = "/* AUTO：持有 QDII 的月均 / 年均溢价（2026-12-17 加）—— 由 scripts/build-prem-hist.mjs 整块重写。\n"
  + "   只放三只持有 QDII：纳指ETF广发（159941）/ 标普500ETF南方（513650）/ 日经225ETF华安（513880）。\n"
  + "   ⚠ 口径与 PREM_SCAN 一致（收盘 ÷ 前一交易日净值），与卡头胶囊（收盘 ÷ 最近净值）和\n"
  + "     PREM_LOG（成交价 ÷ 当日净值）**不同源**，三套别互相校验 ✗。\n"
  + "   ⚠ monthly[].avg 是交易日等权平均、不是月末快照；yearly[].partial=true 表示当年未走完 ✓。 */\n";
const anchor = "const DD_HIST = {";
if (!src.includes(anchor)) throw new Error("找不到插入锚点 const DD_HIST");
let candidate;
/* ⚠ 替换必须把 header 连同 body 整块换掉：早版只匹配 `const PREM_HIST = {...};` 本体，
   于是脚本每跑一次就往 data.js 多攒一份 header ✗（2026-12-17 实测攒到 4 份）——
   用 (?:header)* 吃掉任意份历史 header（含旧写法），与 body 一起重写，保证幂等 ✓ */
const blockRe = /^(?:\/\* AUTO：持有 QDII 的月均[\s\S]*?\*\/\n)*const PREM_HIST = \{[\s\S]*?^\};/m;
if (blockRe.test(src)) {
  candidate = src.replace(blockRe, () => header + body);
} else {
  const at = src.indexOf(anchor);
  candidate = src.slice(0, at) + header + body + "\n\n" + src.slice(at);
}
if (candidate === src) {
  console.log("data.js: PREM_HIST 无变化（截至 " + asOf + "），跳过写盘");
  process.exit(0);
}
atomicWrite(dataFile, candidate);
console.log("data.js: PREM_HIST 已更新（3 只 × 36 月 / 3 年，截至 " + asOf + "）");
for (const [code, name] of UNIVERSE) {
  const x = out[code];
  const m = x.monthly.filter((v) => v.avg !== null).at(-1);
  const y = x.yearly.filter((v) => v.avg !== null).at(-1);
  console.log("  " + name + "（" + code + "）本月 " + (m ? m.avg : "—") + "% · 今年 " + (y ? y.avg : "—")
    + "%（" + x.days + " 日，起始 " + x.from + (x.dropped ? "，剔脏 " + x.dropped : "") + "）");
}
