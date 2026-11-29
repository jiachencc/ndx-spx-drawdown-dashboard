#!/usr/bin/env node
/* ESLint 检查 data.js 与两个页面的内联脚本（把 data.js 拼在前面，模拟运行时可见的顶层 const）。
 *
 * 为什么需要：这两个页面的大头是手写内联 JS（positions.html 4000+ 行），
 *   改数据时最容易犯的是「写了不存在的变量名」「对象字面量里重复键」「case 忘 break」——
 *   这类问题不影响语法、页面照跑，但结果悄悄错掉。规则集只取这类，不做风格检查。
 *   ⚠ 不跑 prettier --write：本项目的对齐排版是手工调的，全文格式化会冲掉几万行 diff。
 *
 * 依赖：eslint（npm i -g eslint）。本地工具，CI 与门禁不依赖。
 * 用法：node scripts/lint.mjs [--quiet]（--quiet 只打印 error，不列 warning）
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUIET = process.argv.includes("--quiet");

const dataJs = readFileSync(path.join(root, "data.js"), "utf8");
/* 持仓页的 MANUAL 数据层（2026-09-27 从 positions.html 抽出）：它是纯 JS、无需抽取内联脚本，
   直接读全文 —— 但必须拼在 positions 的内联脚本**之前**，因为后者用到 OTC / OTC_LOG / SNAPSHOTS。 */
const positionsDataJs = readFileSync(path.join(root, "positions-data.js"), "utf8");
/* 持仓页的共享口径（2026-10-16 从 positions.html 抽出）：同样是纯 JS 常量文件，
   按页面 <script> 的真实顺序拼进来 —— ⚠ 只改页面不改这里，等于门禁拼的运行时组合与浏览器不一致 ✗
   （2026-10-12 漏拼 finance-data.js 就踩过这个坑：撞名只会在浏览器里暴露）。 */
const positionsLogicJs = readFileSync(path.join(root, "positions-logic.js"), "utf8");
const inlineOf = (file) => {
  const html = readFileSync(path.join(root, file), "utf8");
  return [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n;\n");
};
/* 个人财务看板（2026-10-01 新增）：数据层与页面内联脚本一起交给 eslint ——
   它自己的数据域与 data.js 无关，故不拼接；但 sharesCheck 与持仓页共用同一套规则。 */
const financeDataJs = readFileSync(path.join(root, "finance", "finance-data.js"), "utf8");
/* 加息周期看板（fed-cycle/，2026-10-06 纳入）：构建产物 ＋ 页面内联脚本。
   它的数据域只有 META/CYCLES/SUMMARY（build.mjs 生成），与 data.js 无关；
   页面对主仓库的引用（DEFAULT/POSITIONS）都在 typeof 守卫之后，故**不拼 data.js**
   —— 否则 data.js 与 fed-data.js 的同名顶层 const 会重复声明、直接解析失败。 */
const fedDataJs = readFileSync(path.join(root, "fed-cycle", "fed-data.js"), "utf8");
/* A 股回撤页（2026-11-28 新增）：数据层 a-share-data.js ＋ a-share.html 的内联脚本。
   它不依赖 data.js（独立的 ASHARE 域），故只拼这一份 ✓ */
const ashareDataJs = readFileSync(path.join(root, "a-share-data.js"), "utf8");
const units = [
  ["data.js", dataJs],
  /* ⚠ 2026-10-12 补 finance-data.js：positions.html 的**运行时组合**是
     data.js → positions-data.js → finance/finance-data.js → 内联（见其 <script> 顺序 ✓），
     此前这一单元漏拼了 finance-data ✗ → 顶层 const 撞名 / 解析失败**只会在浏览器里暴露** ✗，
     eslint 的 no-redeclare 抓不到（典型的"门禁以为守住了、其实没拼"）。 */
  ["positions.inline.js", dataJs + "\n;\n" + positionsDataJs + "\n;\n" + positionsLogicJs + "\n;\n" + financeDataJs + "\n;\n" + inlineOf("positions.html")],
  ["index.inline.js", dataJs + "\n;\n" + inlineOf("index.html")],
  ["finance-data.js", financeDataJs],
  ["finance.inline.js", financeDataJs + "\n;\n" + inlineOf("finance/index.html")],
  ["fed-data.js", fedDataJs],
  ["fed.inline.js", fedDataJs + "\n;\n" + inlineOf("fed-cycle/index.html")],
  ["ashare.inline.js", ashareDataJs + "\n;\n" + inlineOf("a-share.html")],
];

const dir = path.join(tmpdir(), "ndx-lint-" + process.pid);
mkdirSync(dir, { recursive: true });
const files = units.map(([name, code]) => {
  const f = path.join(dir, name);
  writeFileSync(f, code);
  return f;
});

/* 临时 flat config：script 模式（内联脚本不是模块）+ 浏览器全局。
   规则只挑「改数据时容易犯、且会静默算错」的那类。 */
const config = path.join(dir, "eslint.config.mjs");
writeFileSync(config, `export default [{
  files: ["**/*.js"],
  languageOptions: {
    ecmaVersion: 2023,
    sourceType: "script",
    globals: {
      window: "readonly", document: "readonly", console: "readonly", navigator: "readonly",
      location: "readonly", localStorage: "readonly", matchMedia: "readonly", getComputedStyle: "readonly",
      requestAnimationFrame: "readonly", cancelAnimationFrame: "readonly", setTimeout: "readonly",
      clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", structuredClone: "readonly",
      ResizeObserver: "readonly", IntersectionObserver: "readonly", SVGElement: "readonly", HTMLElement: "readonly",
      fetch: "readonly", URL: "readonly", URLSearchParams: "readonly", Intl: "readonly", AbortSignal: "readonly",
      CustomEvent: "readonly", Event: "readonly", Node: "readonly", Math: "readonly", Date: "readonly",
    },
  },
  rules: {
    "no-undef": "error",
    "no-redeclare": "error",
    "no-dupe-keys": "error",
    "no-dupe-args": "error",
    "no-unreachable": "error",
    "no-self-assign": "error",
    "no-self-compare": "error",
    "no-constant-condition": "warn",
    "no-cond-assign": "error",
    "no-fallthrough": "error",
    "no-sparse-arrays": "error",
    "no-obj-calls": "error",
    "use-isnan": "error",
    "valid-typeof": "error",
    "no-unused-vars": ["warn", { args: "none", caughtErrors: "none" }],
    "no-empty": ["warn", { allowEmptyCatch: true }],
  },
}];`);

let json = "";
try {
  json = execFileSync("eslint", ["--config", config, "--format", "json", "--no-warn-ignored", ...files],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  if (e.code === "ENOENT") {
    console.error("未找到 eslint。先装一次：npm i -g eslint");
    process.exit(2);
  }
  json = e.stdout || "";       // 有 lint 错误时退出码为 1，报告在 stdout
}

let report = [];
try { report = JSON.parse(json); } catch { console.error("eslint 未返回 JSON：\n" + json.slice(0, 500)); process.exit(2); }

const counts = {};
let errors = 0, warnings = 0;
for (const f of report) {
  for (const m of f.messages) {
    counts[m.ruleId || "(parse)"] = (counts[m.ruleId || "(parse)"] || 0) + 1;
    if (m.severity === 2) errors++; else warnings++;
  }
}
console.log("检查单元：" + units.map(([n]) => n).join(" · "));
console.log("error " + errors + " · warning " + warnings +
  (Object.keys(counts).length ? "（" + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + "×" + v).join("  ") + "）" : ""));

for (const f of report) {
  const msgs = f.messages.filter((m) => m.severity === 2 || !QUIET);
  if (!msgs.length) continue;
  console.log("\n" + path.basename(f.filePath));
  msgs.slice(0, 40).forEach((m) => console.log("  " + m.line + ":" + m.column + "  " + (m.severity === 2 ? "✗" : "·") + " " + (m.ruleId || "parse") + "  " + m.message));
  if (msgs.length > 40) console.log("  …还有 " + (msgs.length - 40) + " 条");
}
process.exit(errors ? 1 : 0);
