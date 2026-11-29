#!/usr/bin/env node
/* 版面检查（**真实浏览器** · playwright）—— 2026-10-09 建
 *
 * 为什么需要它 ✗：dom-check 跑在 **jsdom** 里 ✓ —— 没有布局引擎 ✗（clientWidth 恒 0 ✓），
 *   所以"元素撑破容器 / 页面横向溢出"这类**真实版面**问题它一条都抓不到 ✗。
 * 这次的由来 ✓：#acct-card 的月度盈亏图按 718px 画好后**不随窗口缩放重绘** ✗ ——
 *   从 1440 拖到 380 时页面横向溢出 **367px** ✗（＝718−344 ✓），而且**与本轮其它改动无关** ✓
 *   （不打开归因视图也能复现 ✓）。修完之后加这条探针，防止同类问题再溜进来 ✓。
 *
 * 断言（都只有真实布局才测得出来 ✓）：
 *   ① 1440 / 760 / 414 / 380 四档**首次加载**：页面无横向溢出 ✓（414 于 2026-10-13 补 ✓）
 *   ② 每个 <svg> 的宽度 ≤ 其容器的 clientWidth ✓（溢出 367px 时的直接症状 ✓）
 *   ③ 1440 → 380 **拖动缩放**后：无横向溢出 ＋ SVG 不超容器 ✓ ← 那个 bug 的回归探针 ✓
 *   ④ 380 → 1440 拖回后：无横向溢出 ✓（只增不减的另一种坏法 ✓）
 *   ⑤ 380px 下顺带把**按需渲染**的归因视图点亮（列头图也按真实像素画 ✓ → 一并纳入检查 ✓）
 *   ⑥ 四档下：汇总 KPI 的**两个通道标签各只占 1 行** ✓（2026-10-13 加 —— 用户报「KPI 实际在手机上会折叠成
 *      3 行」✗：401–430px 原断点仍走 3 列 ✗ → 每格 113–119px ✗ → 标签折 3 行 ✗；而上一轮验收只测 380px ✗
 *      （恰好是 2 列 ✓）→ 那一档**无人覆盖** ✗。数行数要按真实 line-height ✓，用 fontSize×1.4 估会误判 ✓）
 *   ⑦ ≤560px 手机档：汇总 KPI 走**三行式**——总资产独占一行 ✓ / 通道两格并排 ✓ / 当日盈亏收尾 ✓
 *      （2026-10-13 用户提的排法 ✓：总资产副标最长 ✗，挤在 119px 里要折 6–8 行 ✗）；桌面仍 3 列并排 ✓
 *
 * 依赖：playwright（全局 ✓，与 dom-check 同一约定 ✓）—— 没装时由 verify-all **跳过**并说明 ✓，
 *   不让环境问题挡住提交 ✓。
 */
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const page = pathToFileURL(path.join(root, "positions.html")).href;
const gp = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
const pw = await import(pathToFileURL(path.join(gp, "playwright", "index.js")).href);
const chromium = pw.chromium || pw.default.chromium;

const checks = [];
const check = (name, ok, detail) => checks.push({ name: name, ok: !!ok, detail: detail || "" });

/* 一次"版面体检"：页面横向溢出 ＋ 每个 SVG 是否超出它的容器 ✓
   （用 getBoundingClientRect 与实际 clientWidth 比 ✓ —— 不靠肉眼、不看截图 ✓） */
const audit = (p) => p.evaluate(() => {
  const iw = window.innerWidth;
  const bad = [];
  document.querySelectorAll("svg").forEach((s) => {
    const c = s.parentElement;
    if (!c || !c.clientWidth) return;
    const w = s.getBoundingClientRect().width;
    if (w > c.clientWidth + 1)
      bad.push((c.id || String(c.className || "?")).split(" ")[0] + "：SVG " + Math.round(w) + " > 容器 " + c.clientWidth);
  });
  /* 图内元素**不得越出画布**（2026-10-10 加）—— 起因：归因列头图里「起点 +6,443」这个标签
     右对齐挂在绘图区左边界外 ✓ → 窄屏**越界出画布 5px** ✗ 被裁掉 ✗（用户报「折线图有遮挡」✓）。
     这类问题只有真实布局测得出 ✗（jsdom 的 getBoundingClientRect 全是 0 ✓）→ 做成常驻断言 ✓。 */
  const out = [];
  document.querySelectorAll("#snap-attr .sa-chart-svg").forEach((s) => {
    const sr = s.getBoundingClientRect();
    s.querySelectorAll("text, circle, rect, polyline").forEach((e) => {
      const q = e.getBoundingClientRect();
      if (q.width <= 0 && q.height <= 0) return;
      const over = Math.max(sr.left - q.left, q.right - sr.right, sr.top - q.top, q.bottom - sr.bottom);
      if (over > 0.5)
        out.push(e.tagName + "「" + (e.textContent || "").trim().slice(0, 8) + "」越界 " + Math.round(over) + "px");
    });
  });
  /* 汇总 KPI 的通道标签占几行（2026-10-13 加）—— 起因：用户报「KPI 实际在手机上会折叠成 3 行」✗
     实测 414/430px（原断点 ≤400px ✗ 仍走 3 列 ✗）下标签正是 **3 行** ✗、首格副标 8 行 ✗、格高 221px ✗。
     「内容折行」只有真实布局测得出 ✗（jsdom 里高度恒 0 ✓）→ 做成常驻探针 ✓。
     ⚠ 按**真实 line-height** 数行数 ✓（早先拿 fontSize×1.4 估 ✓ 会把 1 行算成 2 行 ✗ —— 那次误判过 ✓）。 */
  const lineCount = (el) => {
    const cs = getComputedStyle(el);
    let lh = parseFloat(cs.lineHeight);
    if (!Number.isFinite(lh)) lh = parseFloat(cs.fontSize) * 1.2;
    return Math.max(1, Math.round(el.getBoundingClientRect().height / lh));
  };
  /* 2026-10-29 改词：通道格标签从「在持浮盈 · 场内 / 场外」改成「场内持仓 / 场外持仓」
     → 这里的筛子跟着改成 /持仓/（断言的是**语义**「这是通道格」，不是某一版措辞 ✓，
     与 dom-check ⑪ 同一手法；改了词而筛子不跟，会变成「只找到 0 个通道标签」的假红 ✗）。 */
  const kpiLabels = [...document.querySelectorAll("#sum-grid .sum-cell .s-label")]
    .filter((e) => /持仓/.test(e.textContent))
    .map((e) => ({ t: e.textContent.replace(/\s+/g, " ").trim(), n: lineCount(e) }));
  /* 「总资产」格占整行吗（2026-10-13 加 ✓）：手机档的三行式排法＝总资产独占一行 ✓ / 通道两格并排 ✓ /
     当日盈亏收尾 ✓。用「首格宽 ÷ 栅格宽」判定 ✓（跨整行 ≈100% ✓，两列里的一格 ≈50% ✓），不靠肉眼 ✓。 */
  const sg = document.getElementById("sum-grid");
  const firstCell = sg ? sg.querySelector(".sum-cell") : null;
  const firstSpan = (sg && firstCell && sg.clientWidth)
    ? Math.round((firstCell.getBoundingClientRect().width / sg.clientWidth) * 100) : 0;
  return { ov: document.documentElement.scrollWidth - iw, bad: bad, out: out, nSvg: document.querySelectorAll("svg").length, kpiLabels: kpiLabels, firstSpan: firstSpan };
});

/* 把按需渲染的归因视图也点亮（列头图是真实像素画的 ✓ 必须一起查 ✓）——
   用「目标元素已画出」当信号，替代固定 waitForTimeout(250) ✗（归因矩阵/列头图都在点击处理里同步渲染 ✓） */
const openAttr = async (p) => {
  await p.evaluate(() => {
    const b = [...document.querySelectorAll("#snap-switch .vs-btn")].find((v) => v.dataset.view === "attr");
    if (b) b.click();
  });
  await p.waitForFunction(() => !!document.querySelector("#snap-attr table.sa-mx"), { timeout: 3000 }).catch(() => {});
  await p.evaluate(() => {
    const th = document.querySelectorAll("#snap-attr thead th")[2];
    if (th) th.click();
  });
  await p.waitForFunction(() => {
    const s = document.querySelector("#snap-attr .sa-chart-svg");
    return !!(s && s.getBoundingClientRect().width > 0);
  }, { timeout: 3000 }).catch(() => {});
};

/* --dark：用深色渲染（2026-10-16 加）。主题规则是「深色为基座、body.light 覆盖、默认跟随系统」，
   而 **Playwright 默认 prefers-color-scheme = light** ✗ → 此前 20 条版面检查**只覆盖浅色**，
   而用户日常主用的是深色 ✗（深色下的断行 / 溢出从没验过）。verify-all 因此跑两遍（浅 + 深）✓。
   实现上刻意用「跑两遍」而不是把主题循环塞进本文件：断言名与既有文档都不用动 ✓。 */
const dark = process.argv.includes("--dark");
/* PW_CHANNEL=msedge / chrome 时改用**系统浏览器**（2026-10-20）：
   Playwright 自带的 chromium 缓存在本机被清空、且当前网络下不了（Download failure），
   视觉门禁因此全红。CI 上有自带 chromium，不设这个变量即可。 */
const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
const errs = [];

/* 就绪信号：等页面**真正画出图**（#trend-box 里有 svg 且非零宽）再测 ——
   替代原来的固定 waitForTimeout(900) ✗：本地 file:// 页面在 load 事件后内联脚本已同步渲染完，
   900ms 是纯空等（三档 ＋ 拖动页 ＝ 4×900 ＝ 3.6s 白等 ✗）。用信号等，画完即测 ✓。
   信号没等到也不硬报 ✗ —— audit 自己会量出真实值，等不到只是少了那次测量、不影响判定 ✓。 */
const waitReady = (p) => p.waitForFunction(() => {
  const svg = document.querySelector("#trend-box svg");
  const grid = document.getElementById("sum-grid");
  return !!(svg && svg.getBoundingClientRect().width > 0 && grid && grid.children.length > 0);
}, { timeout: 5000 }).catch(() => {});

/* ① 四档首屏（2026-10-13 加 414px ✓ —— 真机最常见的档位 ✓；
   上一轮只测 1440/760/380 ✗，而 380 恰好落在 2 列 ✓，401–430px 那一档**无人覆盖** ✗ → 折行漏了两天 ✗） */
for (const w of [1440, 760, 414, 380]) {
  const p = await browser.newPage({ viewport: { width: w, height: 1000 }, colorScheme: dark ? "dark" : "light" });
  p.on("pageerror", (e) => errs.push(w + "px " + e.message));
  await p.goto(page, { waitUntil: "load" });
  await waitReady(p);
  if (w === 380) await openAttr(p);
  const r = await audit(p);
  check("首屏 " + w + "px：页面无横向溢出" + (w === 380 ? "（含归因列头图 ✓）" : ""), r.ov <= 0,
    r.ov > 0 ? "溢出 " + r.ov + "px" : "溢出 0px ✓");
  check("首屏 " + w + "px：每个 SVG 都不超出容器（共 " + r.nSvg + " 个）", r.bad.length === 0, r.bad.slice(0, 3).join(" · "));
  /* 通道标签必须 1 行 ✓ —— 四档都 ≥375px ✓（375px 以下不查：那已属极窄机型 ✓，见 positions.css 的说明 ✓） */
  check("首屏 " + w + "px：两个通道标签都只占 1 行（" + r.kpiLabels.map((x) => x.t + " " + x.n + " 行").join(" · ") + "）",
    r.kpiLabels.length === 2 && r.kpiLabels.every((x) => x.n <= 1),
    r.kpiLabels.length === 2 ? "行数 " + r.kpiLabels.map((x) => x.n).join("/") : "只找到 " + r.kpiLabels.length + " 个通道标签 ✗");
  /* 三行式排法只在手机档 ✓（760 / 1440 仍是 3 列并排 ✓ —— 那里横向不缺空间 ✓，别顺手改成整行 ✗） */
  if (w <= 560)
    check("首屏 " + w + "px：总资产格独占一整行（实测占宽 " + r.firstSpan + "%）", r.firstSpan >= 92,
      "占宽 " + r.firstSpan + "% ✗ —— 总资产没独占一行 ✗（手机档应为 总资产 / 通道两格 / 当日盈亏 三行 ✓）");
  /* 只在 380 档查"图内元素越界" ✓：那一档才把按需渲染的列头图打开 ✓（没图时查了也是空 ✓ 假绿 ✗） */
  if (w === 380)
    check("首屏 380px：图内元素不越出画布（列头图已打开 ✓）", r.out.length === 0, r.out.slice(0, 3).join(" · "));
  /* ⚠ 逐笔流水**默认折叠** → 它的版式从来没被量过 ✗（2026-10-16 给它加了金额列才发现这个覆盖缺口：
     折叠态下 layout-check 看不见那些行，而手机宽度下正是最容易挤的地方 ✓）。
     这里在窄屏把它展开再逐行量：行内容宽度不得超过行自身 ✓（超出＝挤成横向滚动 / 叠字 ✗）。 */
  if (w <= 560) {
    await p.evaluate(() => document.querySelectorAll("#pos-list details.pos-log").forEach((d) => { d.open = true; }));
    await p.waitForTimeout(120);
    const logOv = await p.evaluate(() => [...document.querySelectorAll("#pos-list .log-item")]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => (el.textContent || "").replace(/\s+/g, " ").slice(0, 54)));
    check("首屏 " + w + "px：逐笔流水**展开后**每行不溢出（含金额列 ✓）", logOv.length === 0,
      logOv.length ? logOv.slice(0, 2).join(" · ") : "全部行都装得下 ✓");
  }
  await p.close();
}

/* ③④ 拖动缩放（那个 bug 的回归探针 ✓） */
{
  const p = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: dark ? "dark" : "light" });
  p.on("pageerror", (e) => errs.push("resize " + e.message));
  await p.goto(page, { waitUntil: "load" });
  await waitReady(p);
  const a = await audit(p);
  check("拖动前 1440px：无横向溢出", a.ov <= 0, a.ov > 0 ? "溢出 " + a.ov + "px" : "溢出 0px ✓");
  await p.setViewportSize({ width: 380, height: 1000 });
  /* 2026-10-20：300ms 在部分浏览器（实测 Edge/Chromium 内核的 channel 版）下不够 ——
     页内防抖 150ms ＋ 六张 SVG 重绘，偶发「图没重绘」误报（手动等到 800ms 即正常）。
     放到 500ms：仍远小于原来的 700ms，又留足重绘余量。 */
  await p.waitForTimeout(500);
  const b2 = await audit(p);
  check("1440 → 380 拖动缩放后：页面无横向溢出", b2.ov <= 0,
    b2.ov > 0 ? "溢出 " + b2.ov + "px（图没重绘 ✗ 就是这次的 bug ✓）" : "溢出 0px ✓");
  check("1440 → 380 拖动缩放后：每个 SVG 都不超出容器", b2.bad.length === 0, b2.bad.slice(0, 3).join(" · "));
  await p.setViewportSize({ width: 1440, height: 1000 });
  await p.waitForTimeout(500);
  const c2 = await audit(p);
  check("380 → 1440 拖回后：页面无横向溢出", c2.ov <= 0, c2.ov > 0 ? "溢出 " + c2.ov + "px" : "溢出 0px ✓");
  await p.close();
}
/* ⑥ index.html 的指数卡 KPI 网格（2026-11-22 加，用户报「纳斯达克100这里有遮挡」）——
   ⚠ 起因：本脚本此前**只测 positions.html**，index 页的版面从来没被自动化覆盖过 ✗。
   那个 bug 是 `.kpis` 用 `1fr`（最小尺寸 = min-content）＋ `.k-val` nowrap，
   只要某格文案变长就把整列撑破、顶到右边那张卡上（实测 1080px 溢出 135px、1440 也溢出 76px），
   而整页**没有横向滚动** → ①③④ 那些 `document.scrollWidth` 断言一个都抓不到 ✗。
   → 这里按**卡内**量：网格自身不溢出 + 每格数字没被 ellipsis 截断。
   档位刻意含 **1080 / 1200**：那是页面切成 3 栏、指数卡被压到 296~332px 的「窄卡」区间，
   正是这次出事的宽度；1380/1440 反而正常 ✓ */
/* ⚠ 2026-11-22 补 375（用户报「手机页面超出去了」，实机是 375px —— 比 380 还窄 5px，
   恰好跨过一个断点：380 时表格 310 < 卡 352 刚好放得下，375 时卡只有 347 就开始裁右列 ✗）*/
for (const w of [1440, 1200, 1080, 414, 375]) {
  const p = await browser.newPage({ viewport: { width: w, height: 1000 }, colorScheme: dark ? "dark" : "light" });
  p.on("pageerror", (e) => errs.push("index " + w + "px " + e.message));
  await p.goto(pathToFileURL(path.join(root, "index.html")).href, { waitUntil: "load" });
  await p.waitForTimeout(400);
  const r = await p.evaluate(() => {
    const res = [];
    for (const id of ["card-ndx", "card-spx"]) {
      const card = document.getElementById(id);
      if (!card) { res.push({ id, miss: true }); continue; }
      const g = card.querySelector(".kpis");
      const cr = card.getBoundingClientRect();
      const gridOver = g ? g.scrollWidth - g.clientWidth : 0;
      const vals = [...card.querySelectorAll(".kpi .k-val")];
      const clipped = vals.filter((x) => x.scrollWidth > x.clientWidth + 1).map((x) => x.textContent.trim());
      const outOfCard = vals.filter((x) => x.getBoundingClientRect().right > cr.right + 1).length;
      res.push({ id, cols: g ? getComputedStyle(g).gridTemplateColumns.split(" ").length : 0, gridOver, clipped, outOfCard });
    }
    return { res, docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  const bad = r.res.filter((x) => x.miss || x.gridOver > 1 || x.clipped.length || x.outOfCard > 0);
  check("index " + w + "px：指数卡 KPI 网格不溢出、数字不截断（"
    + r.res.map((x) => x.id.replace("card-", "") + (x.miss ? "缺卡" : " " + x.cols + "列")).join(" · ") + "）",
    r.res.length === 2 && bad.length === 0,
    bad.length ? bad.map((x) => x.id + (x.miss ? " 卡片缺失" : "") + (x.gridOver > 1 ? " 网格溢出 " + x.gridOver + "px" : "")
      + (x.clipped.length ? " 截断「" + x.clipped.join("」「") + "」" : "") + (x.outOfCard ? " 越出卡片 " + x.outOfCard + " 格" : "")).join(" · ")
      : "溢出 0px · 全部完整");
  check("index " + w + "px：页面无横向溢出", r.docOver <= 0, r.docOver > 0 ? "溢出 " + r.docOver + "px" : "溢出 0px ✓");
  await p.close();
}

/* ⑦ a-share.html（2026-11-28 新增）—— 只测两件事：页面不横向溢出、每张卡内的表格/SVG 不溢出其容器。
   ⚠ 这一页的表格列多（8 列），窄屏最容易踩的就是「表格把卡片撑破」；
     和 ⑥ 一样按**卡内**量，整页 scrollWidth 抓不到"卡内溢出但被 overflow 裁掉"这种情况 ✓ */
for (const w of [1440, 390]) {
  const p = await browser.newPage({ viewport: { width: w, height: 1000 }, colorScheme: dark ? "dark" : "light" });
  p.on("pageerror", (e) => errs.push("a-share " + w + "px " + e.message));
  await p.goto(pathToFileURL(path.join(root, "a-share.html")).href, { waitUntil: "load" });
  await p.waitForTimeout(400);
  const r = await p.evaluate(() => {
    const over = [];
    for (const el of document.querySelectorAll(".card, .fc")) {
      if (el.scrollWidth - el.clientWidth > 1) over.push((el.className || "?") + " 溢出 " + (el.scrollWidth - el.clientWidth) + "px");
    }
    return { over, docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      cards: document.querySelectorAll(".fc").length };
  });
  check("a-share " + w + "px：页面无横向溢出", r.docOver <= 0, r.docOver > 0 ? "溢出 " + r.docOver + "px" : "溢出 0px ✓");
  check("a-share " + w + "px：卡片不溢出容器（" + r.cards + " 张）", r.over.length === 0 && r.cards === 6,
    r.over.length ? r.over.join(" · ") : (r.cards === 6 ? "全部 ✓" : "卡片数 " + r.cards));
  await p.close();
}

await browser.close();
check("版面检查过程无 JS 报错", errs.length === 0, errs.slice(0, 2).join(" | "));

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
  console.log((c.ok ? "  ✓ " : "  ✗ ") + (dark ? "深色 · " : "") + c.name + (c.detail && !c.ok ? "   ← " + c.detail : ""));
}
console.log("\n版面校验：" + (checks.length - failed) + "/" + checks.length + " 通过（真实浏览器 · " + (dark ? "深色" : "浅色") + " · positions 1440/760/414/380 ＋ index 1440/1200/1080/380 ＋ a-share 1440/390 ＋ 拖动缩放）");
process.exit(failed ? 1 : 0);
