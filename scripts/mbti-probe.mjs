#!/usr/bin/env node
/**
 * MBTI 四场景人格测试（src/assets/miniapps/mbti.html）浏览器证据探针。
 *
 * 运行：
 *   node scripts/mbti-probe.mjs
 *   MBTI_HTML=/abs/path/mbti.html MBTI_OUT=/private/tmp/mbti-evidence node scripts/mbti-probe.mjs
 *
 * 依赖：playwright-core（PLAYWRIGHT_CORE 可覆盖，默认 /private/tmp/hive-audit-tools/node_modules/）
 *      + Chromium（CHROMIUM_EXE 可覆盖，默认 ~/Library/Caches/ms-playwright/chromium-1259/...）
 * 以 file:// 打开单文件 HTML；通过 addInitScript 注入 FDE2E_HOST.storage 内存 mock（映射到 sessionStorage，
 * 刷新后保留）与 FDE2E_HOST.call("chat") mock（可切换抛错/超时/非法/合法）。
 *
 * 覆盖：
 * 1) 计分：目标型 ENFP（按每题 key 全选目标端 5 / 反向端 1 → 四维 100%/0%）；3/4/2 混合答案按独立黄金对照复算；
 *    场景差异（切换型）与三层人格按独立黄金对照复算；FDE2E_APP 动作与 getState 形状。
 * 2) 续答：答 10 题 reload → 封面 mbti-continue + mbti-resume-hint（第 11 题）→ 点击回到第 11 题、前 10 答案仍在。
 * 3) 多档案：新建/选择/重命名/删除；档案间进度与历史隔离；最后一个档案不可删。
 * 4) 非法/版本不符 storage（profiles / progress）→ 安全回封面不白屏、坏键被清理。
 * 5) 无宿主存储（standalone）→ 内存回退 + 持久化提示，不崩溃。
 * 6) AI 深挖：call 抛错 / 非法 JSON / 超时（8s）/ 合法 JSON（部分无效过滤 + 已问题目去重）→ 本地回退或 AI 合并，
 *    第二档案 AI prompt 带上已问题目。
 * 7) 交互与可访问性：键盘 1–5/Enter/←、下一题禁用、焦点落题干、progressbar aria-valuenow、prefers-reduced-motion。
 * 8) 复制结果：clipboard 失败降级可选中文本；成功写剪贴板。
 * 9) 网络：所有 request 只有 file:// / data:。
 * 10) 截图：390×844 封面档案列表/题目/深挖准备/结果（含稀有度/条形/切换型/分层人格）、1440×900 结果、暗色结果。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML_PATH = process.env.MBTI_HTML || path.join(root, 'src/assets/miniapps/mbti.html');
const OUT_DIR = process.env.MBTI_OUT || '/private/tmp/mbti-evidence';
const CHROME = process.env.CHROMIUM_EXE || '/Users/admin/Library/Caches/ms-playwright/chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const PW_REQ = process.env.PLAYWRIGHT_CORE || '/private/tmp/hive-audit-tools/node_modules/';
mkdirSync(OUT_DIR, { recursive: true });

const require = createRequire(PW_REQ.endsWith('/') ? PW_REQ : PW_REQ + '/');
const { chromium } = require('playwright-core');
const URL = 'file://' + HTML_PATH;

/* ---------------- 独立黄金对照（不复用页面代码） ---------------- */
const DIM_KEYS = ['EI', 'SN', 'TF', 'JP'];
const DIM_ENDS = { EI: ['E', 'I'], SN: ['S', 'N'], TF: ['T', 'F'], JP: ['J', 'P'] };
const OPP = { E: 'I', I: 'E', S: 'N', N: 'S', T: 'F', F: 'T', J: 'P', P: 'J' };
function goldenDims(questions, answers) {
  const sums = { EI: [0, 0], SN: [0, 0], TF: [0, 0], JP: [0, 0] };
  for (const q of questions) {
    const v = answers[q.id];
    if (v === undefined) continue;
    const ends = DIM_ENDS[q.dim];
    const f = q.reverse ? 6 - v : v; // 折到 pole 端
    const idx = q.pole === ends[0] ? 0 : 1;
    sums[q.dim][idx] += f - 1;
    sums[q.dim][1 - idx] += 5 - f;
  }
  const out = {};
  for (const d of DIM_KEYS) {
    const [a, b] = sums[d];
    const total = a + b;
    const ap = total > 0 ? Math.round((100 * a) / total) : 50;
    out[d] = {
      left: DIM_ENDS[d][0], leftPct: ap, right: DIM_ENDS[d][1], rightPct: 100 - ap,
      letter: ap >= 100 - ap ? DIM_ENDS[d][0] : DIM_ENDS[d][1],
    };
  }
  return out;
}
const typeOf = (d) => DIM_KEYS.map((k) => d[k].letter).join('');
const dimsEqual = (pageDims, gold, label) => {
  for (const d of DIM_KEYS) {
    assert.equal(pageDims[d].leftPct, gold[d].leftPct, `${label} ${d} leftPct`);
    assert.equal(pageDims[d].rightPct, gold[d].rightPct, `${label} ${d} rightPct`);
    assert.equal(pageDims[d].left, gold[d].left, `${label} ${d} left letter`);
    assert.equal(pageDims[d].right, gold[d].right, `${label} ${d} right letter`);
    assert.equal(pageDims[d].letter, gold[d].letter, `${label} ${d} chosen letter`);
  }
};

/* ---------------- mock 注入（addInitScript） ---------------- */
function mockInitScript() {
  const storeKey = '__mbti_mock_store__';
  const readAll = () => { try { return JSON.parse(sessionStorage.getItem(storeKey) || '{}'); } catch (e) { return {}; } };
  const writeAll = (d) => sessionStorage.setItem(storeKey, JSON.stringify(d));
  window.__mbtiMock = { calls: [], chatMode: 'none', chatDelay: 0, validPool: [] };
  const host = { storage: {
    async get(key) { const d = readAll(); return Object.prototype.hasOwnProperty.call(d, key) ? d[key] : null; },
    async set(key, value) { const d = readAll(); d[key] = value; writeAll(d); return true; },
    async delete(key) { const d = readAll(); delete d[key]; writeAll(d); return true; },
    async keys() { return Object.keys(readAll()); },
    async clear() { writeAll({}); return true; },
  } };
  host.call = function (name, args) {
    window.__mbtiMock.calls.push({ name: name, args: JSON.parse(JSON.stringify(args || {})) });
    if (window.__mbtiMock.chatMode === 'throw') return Promise.reject(new Error('MOCK_CHAT_FAILED'));
    if (window.__mbtiMock.chatMode === 'none') return Promise.reject(new Error('MOCK_CHAT_OFFLINE'));
    if (window.__mbtiMock.chatMode === 'timeout') return new Promise(function () {});
    if (window.__mbtiMock.chatMode === 'invalid') return Promise.resolve({ text: '这不是 JSON：{oops' });
    if (window.__mbtiMock.chatMode === 'invalidBracket') return Promise.resolve({ text: '题目如下：[{oops not json}]' });
    if (window.__mbtiMock.chatMode === 'short') {
      const pool = window.__mbtiMock.validPool.slice(0, 3);
      return Promise.resolve({ text: JSON.stringify(pool) });
    }
    if (window.__mbtiMock.chatMode === 'valid') {
      return Promise.resolve({ text: '```json\n' + JSON.stringify(window.__mbtiMock.validPool) + '\n```' });
    }
    return Promise.reject(new Error('UNKNOWN_MODE'));
  };
  // 剪贴板 mock：clipFail=true 时强制失败（测降级）；默认记录写入内容并成功。
  // navigator.clipboard 是只读访问器，需在原型上覆盖 writeText。
  try {
    const proto = typeof Clipboard !== 'undefined' ? Clipboard.prototype : (navigator.clipboard ? Object.getPrototypeOf(navigator.clipboard) : null);
    if (proto && typeof proto.writeText === 'function') {
      proto.writeText = function (text) {
        if (window.__mbtiMock.clipFail) return Promise.reject(new Error('MOCK_CLIPBOARD_DENIED'));
        window.__mbtiMock.clipText = text;
        return Promise.resolve();
      };
    }
  } catch (e) { /* ignore */ }
  window.FDE2E_HOST = host;
}

// 合法 AI 题目池（探针专属文本，保证与本地题库不重复；第 2 个为非法，检验过滤）
const VALID_AI_POOL = [
  { text: '独处时，我会把脑海里闪过的片段整理成一篇小日记。', dim: 'EI', pole: 'I', reverse: false },
  { text: '聚会散场后，我会主动留下来帮主人一起收拾椅子。', dim: 'EI', pole: 'E', reverse: true },
  { text: '逛超市时，我会因为一种没见过的水果想象它产地的故事。', dim: 'SN', pole: 'N', reverse: false },
  { text: '整理抽屉时，我会把说明书和保修卡按类别装好。', dim: 'SN', pole: 'S', reverse: true },
  { text: '朋友向我借钱时，我会先算清这笔钱会不会影响我的房租。', dim: 'TF', pole: 'T', reverse: true },
  { text: '看到路边有人摔倒，我会先跑过去问对方有没有受伤。', dim: 'TF', pole: 'F', reverse: false },
  { text: '出门前五分钟，我常会临时把行程改成一个更随意的版本。', dim: 'JP', pole: 'P', reverse: false },
  { text: '我会把每周要做的事写在便签上，按顺序贴在显示器边。', dim: 'JP', pole: 'J', reverse: true },
  { text: '这条无效：dim 值不在允许范围', dim: 'XX', pole: 'X', reverse: false },
  { text: '我在咖啡店常忍不住和邻桌的人交换旅行建议。', dim: 'EI', pole: 'E', reverse: false },
  { text: '别人讲完一段经历，我会先追问具体的时间地点和细节。', dim: 'SN', pole: 'S', reverse: false },
  { text: '拍板之前，我会把两个方案的利弊各写三行再比较。', dim: 'TF', pole: 'T', reverse: false },
  { text: '长途旅行前，我会提前把每一天的落脚点都订好。', dim: 'JP', pole: 'J', reverse: false },
  { text: '这条无效：出现 MBTI 字样应被过滤掉', dim: 'EI', pole: 'E', reverse: false },
  { text: '凌晨三点睡不着时，我会起来给自己煮一碗面再继续睡。', dim: 'SN', pole: 'N', reverse: false },
];

/* ---------------- helpers ---------------- */
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
let requestLog = [];

async function newPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 390, height: 844 }, colorScheme: opts.colorScheme || 'light', reducedMotion: opts.reducedMotion || 'no-preference' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('request', (r) => requestLog.push(r.url()));
  if (opts.mock !== false) {
    await page.addInitScript(mockInitScript);
    const mode = opts.chatMode || 'none';
    await page.addInitScript(({ mode, pool }) => {
      if (!window.__mbtiMock) window.__mbtiMock = { calls: [], chatMode: 'none', validPool: [] };
      window.__mbtiMock.chatMode = mode;
      window.__mbtiMock.validPool = pool;
      window.__mbtiMock.clipFail = false;
    }, { mode, pool: opts.validPool || VALID_AI_POOL });
  }
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForSelector('[data-testid="mbti-start"]', { timeout: 5000 });
  return { ctx, page, errors };
}
const api = (page, action, args) => page.evaluate(({ action, args }) => window.FDE2E_APP.apply(action, args), { action, args });
const getProgress = (page) => api(page, 'get_progress');
const getResult = (page) => api(page, 'get_result');
const getBank = (page) => api(page, 'get_bank', { full: true });

async function answerAll(page, pickFn) {
  let i = 0;
  while (i < 400) {
    const pr = await getProgress(page);
    if (pr.phase === 'preparing') { await page.waitForTimeout(120); continue; }
    if (pr.phase !== 'test' || !pr.current) break;
    const q = pr.current;
    const v = pickFn(q, i);
    const res = await api(page, 'answer', { index: q.index, value: v });
    assert.equal(res.ok, true, 'answer failed: ' + JSON.stringify(res));
    i += 1;
  }
  return i;
}

const lines = [];
const pass = (msg) => { lines.push('PASS ' + msg); console.log('PASS ' + msg); };

/* ================= 0) 静态自检 / 题库统计 / API 表面 ================= */
{
  const html = readFileSync(HTML_PATH, 'utf8');
  const bytes = Buffer.byteLength(html);
  assert.ok(bytes <= 200 * 1024, `file size ${bytes} > 200KB`);
  assert.ok(!/https?:\/\//.test(html.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')), 'no http(s) url');
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|new\s+WebSocket|EventSource/.test(html), 'no network api');
  assert.ok(!/localStorage/.test(html), 'no localStorage');
  pass('static: single-file ' + bytes + ' bytes, no external URL/fetch/XHR/WebSocket/localStorage');
}

{
  const { ctx, page, errors } = await newPage();
  const consoleLogs = [];
  const bank = await getBank(page);
  assert.equal(bank.baseCount, 112, 'base 112');
  assert.deepEqual(bank.dimCounts, { EI: 28, SN: 28, TF: 28, JP: 28 }, 'dim 28 each');
  assert.deepEqual(bank.sceneCounts, { social: 28, work: 28, home: 28, alone: 28 }, '4 scenes x 28');
  assert.equal(bank.reverseCount, 49, 'reverse 49');
  assert.equal(bank.deepPoolCount, 48, 'deep pool 48');
  // 题目形状 & 交错检查
  for (const q of bank.base) {
    assert.ok(['EI', 'SN', 'TF', 'JP'].includes(q.dim));
    assert.ok(DIM_ENDS[q.dim].includes(q.pole));
    assert.equal(typeof q.reverse, 'boolean');
    assert.ok(typeof q.text === 'string' && q.text.length >= 10 && q.text.length <= 48, 'text length ' + q.id);
  }
  // 每 4 题覆盖 4 维（交错），且不是按维度分组
  for (let i = 0; i < bank.base.length; i += 4) {
    const group = new Set(bank.base.slice(i, i + 4).map((q) => q.dim));
    assert.equal(group.size, 4, 'interleaved at ' + i);
  }
  // 题面与官方/16P 不重复：简单自证——全库文本去重
  const texts = [...bank.base, ...bank.deepPool].map((q) => q.text);
  assert.equal(new Set(texts).size, texts.length, 'no duplicate question text');
  // FDE2E_APP 表面
  const actions = await page.evaluate(() => window.FDE2E_APP.listActions().map((a) => a.name));
  for (const required of ['start_test', 'answer', 'get_progress', 'get_result', 'restart']) {
    assert.ok(actions.includes(required), 'action ' + required);
  }
  for (const extra of ['list_profiles', 'select_profile', 'create_profile', 'rename_profile', 'delete_profile', 'get_bank', 'continue_test', 'skip_deep']) {
    assert.ok(actions.includes(extra), 'action ' + extra);
  }
  const st = await page.evaluate(() => window.FDE2E_APP.getState());
  for (const k of ['index', 'total', 'answered', 'type', 'finished']) {
    assert.ok(Object.prototype.hasOwnProperty.call(st, k), 'state key ' + k);
  }
  assert.equal(st.index, 0); assert.equal(st.total, 112); assert.equal(st.answered, 0); assert.equal(st.finished, false);
  const before = await getResult(page);
  assert.equal(before.ok, false); assert.equal(before.error, 'NOT_FINISHED');
  const bad = await api(page, 'nope');
  assert.equal(bad.ok, false); assert.equal(bad.error, 'UNKNOWN_ACTION');
  const badAns = await api(page, 'answer', { index: 5, value: 3 });
  assert.equal(badAns.ok, false); assert.equal(badAns.error, 'NOT_IN_TEST');
  await api(page, 'start_test');
  const badIdx = await api(page, 'answer', { index: 4, value: 3 });
  assert.equal(badIdx.ok, false); assert.equal(badIdx.error, 'INDEX_MISMATCH');
  const badVal = await api(page, 'answer', { index: 0, value: 9 });
  assert.equal(badVal.ok, false); assert.equal(badVal.error, 'INVALID_VALUE');
  await api(page, 'restart');
  const afterRestart = await page.evaluate(() => window.FDE2E_APP.getState());
  assert.equal(afterRestart.phase, 'cover');
  assert.equal(afterRestart.index, 0);
  // console 自检行
  const consoleMsgs = await page.evaluate(() => window.__mbtiConsole || '');
  assert.deepEqual(errors, [], 'no page errors in bank/API test');
  pass('bank/API: 112 base (EI/SN/TF/JP=28 each; social/work/home/alone=28 each; reverse 49=43.8%), deep pool 48, interleaved, actions/state/get_result NOT_FINISHED/INDEX_MISMATCH/INVALID_VALUE');
  await ctx.close();
}

/* ================= 1) 目标型 ENFP：每题 key 全选目标端 5 / 反向端 1 ================= */
{
  const { ctx, page, errors } = await newPage();
  const bank = await getBank(page);
  const target = ['E', 'N', 'F', 'P']; // 对应 EI,SN,TF,JP 的 [left/right] 目标字母
  const picked = {};
  await api(page, 'start_test');
  const count = await answerAll(page, (q) => {
    const idx = DIM_KEYS.indexOf(q.dim);
    const supported = q.reverse ? OPP[q.pole] : q.pole;
    const v = supported === target[idx] ? 5 : 1;
    picked[q.id] = v;
    return v;
  });
  assert.equal(count, 112, 'target run answers 112 base (no ambiguous dims → no deep)');
  const state = await page.evaluate(() => window.FDE2E_APP.getState());
  assert.equal(state.finished, true);
  assert.equal(state.type, 'ENFP', 'state.type ENFP');
  const res = await getResult(page);
  assert.equal(res.ok, true);
  const r = res.result;
  assert.equal(r.type, 'ENFP', 'result type ENFP');
  assert.equal(r.dims.EI.leftPct, 100); assert.equal(r.dims.EI.rightPct, 0);
  assert.equal(r.dims.SN.leftPct, 0); assert.equal(r.dims.SN.rightPct, 100); // N is right
  assert.equal(r.dims.TF.leftPct, 0); assert.equal(r.dims.TF.rightPct, 100); // F is right
  assert.equal(r.dims.JP.leftPct, 0); assert.equal(r.dims.JP.rightPct, 100); // P is right
  const gold = goldenDims(bank.base, picked);
  dimsEqual(r.dims, gold, 'ENFP');
  assert.equal(typeOf(gold), 'ENFP');
  assert.equal(r.deep.source, 'none'); assert.equal(r.deep.count, 0);
  assert.deepEqual(r.closeDims, [], 'no close dims for 100/0');
  // 页面 DOM
  assert.equal(await page.locator('[data-testid="mbti-type"]').innerText(), 'ENFP');
  assert.equal(await page.locator('[data-testid="mbti-dim-EI"]').count(), 1);
  assert.equal(await page.locator('[data-testid="mbti-dim-SN"]').count(), 1);
  assert.equal(await page.locator('[data-testid="mbti-dim-TF"]').count(), 1);
  assert.equal(await page.locator('[data-testid="mbti-dim-JP"]').count(), 1);
  const rarityText = await page.locator('[data-testid="mbti-rarity"]').innerText();
  assert.ok(rarityText.includes('Standard & Typical'), 'rarity label on page: ' + rarityText.slice(0, 60));
  assert.ok(rarityText.includes('占比为娱乐性估算'), 'rarity disclaimer');
  assert.equal(await page.locator('[data-testid="mbti-rarity"] .tier.is-active').count(), 1, 'one active rarity tier');
  assert.ok((await page.locator('[data-testid="mbti-rarity"] .tier').count()) === 8, '8 rarity tiers');
  assert.ok((await page.locator('[data-testid="mbti-type-title"]').innerText()).length > 0);
  const layers = await page.evaluate(() => ({
    top: document.querySelector('[data-testid="mbti-layer-type-top"]').textContent,
    mid: document.querySelector('[data-testid="mbti-layer-type-mid"]').textContent,
    base: document.querySelector('[data-testid="mbti-layer-type-base"]').textContent,
  }));
  assert.deepEqual(layers, { top: 'ENFP', mid: 'ENFP', base: 'ENFP' });
  assert.equal(r.switches.length, 0, 'no switches for uniform answers');
  assert.ok(r.description.length >= 3 && r.description.length <= 5, 'desc 3–5 sentences');
  assert.equal(r.strengths.length, 3); assert.equal(r.cautions.length, 3);
  assert.deepEqual(errors, []);
  pass('ENFP target: type=ENFP, EI E100/I0, SN S0/N100, TF T0/F100, JP J0/P100, golden match, no deep, rarity Standard & Typical, layers uniform');
  await ctx.close();
}

/* ================= 2) 混合答案（3/4/2 交替）+ 深挖本地回退 + 黄金对照 ================= */
{
  const { ctx, page, errors } = await newPage();
  const bank = await getBank(page);
  await api(page, 'start_test');
  const picked = {};
  const qsAll = [];
  const seen = new Set();
  let recordedBase = false;
  let step = 0;
  let deepTriggered = false;
  let deepInfo = null;
  while (step < 400) {
    const pr = await getProgress(page);
    if (pr.phase === 'preparing') { deepTriggered = true; deepInfo = pr.deep; await page.waitForTimeout(150); continue; }
    if (pr.phase !== 'test') break;
    if (pr.current && pr.total > 112 && !recordedBase) {
      for (const it of pr.deep.items) if (!seen.has(it.id)) { seen.add(it.id); qsAll.push(it); }
      recordedBase = true;
    }
    if (!pr.current) break;
    const q = pr.current;
    if (!seen.has(q.id)) { seen.add(q.id); qsAll.push({ id: q.id, dim: q.dim, pole: q.pole, reverse: q.reverse }); }
    const v = [3, 4, 2][step % 3];
    picked[q.id] = v;
    const res = await api(page, 'answer', { index: q.index, value: v });
    assert.equal(res.ok, true, JSON.stringify(res));
    step += 1;
  }
  const prEnd = await getProgress(page);
  assert.equal(prEnd.phase, 'result');
  const res = await getResult(page);
  assert.equal(res.ok, true);
  const r = res.result;
  if (r.deep.count === 10) deepTriggered = true;
  assert.equal(deepTriggered, true, 'ambiguous answers trigger deep-dive (+10)');
  assert.equal(r.deep.count, 10, 'deep count 10');
  assert.equal(r.deep.source, 'local', 'AI offline → local deep fallback');
  assert.ok(r.deepItems.every((q) => q.source === 'local-deep'), 'all deep items local-deep');
  assert.equal(qsAll.length, 122, 'base 112 + deep 10 questions answered');
  assert.equal(Object.keys(picked).length, 122);
  const gold = goldenDims(qsAll, picked);
  dimsEqual(r.dims, gold, 'mixed 3/4/2');
  assert.equal(r.type, typeOf(gold), 'mixed type = golden type');
  // 场景四维黄金对照（页面场景仅用该场景 28 道基础题，不含通用深挖题）
  for (const scene of ['social', 'work', 'home', 'alone']) {
    const sq = bank.base.filter((q) => q.scene === scene);
    const sg = goldenDims(sq, picked);
    dimsEqual(r.scenes[scene].dims, sg, 'scene ' + scene);
    assert.equal(r.scenes[scene].type, typeOf(sg), 'scene type ' + scene);
  }
  // 三层人格黄金对照：top=social；mid=work+home；base=alone
  const topG = goldenDims(bank.base.filter((q) => q.scene === 'social'), picked);
  const midG = goldenDims(bank.base.filter((q) => q.scene === 'work' || q.scene === 'home'), picked);
  const baseG = goldenDims(bank.base.filter((q) => q.scene === 'alone'), picked);
  assert.equal(r.layers.top.type, typeOf(topG)); dimsEqual(r.layers.top.dims, topG, 'layer top');
  assert.equal(r.layers.mid.type, typeOf(midG)); dimsEqual(r.layers.mid.dims, midG, 'layer mid');
  assert.equal(r.layers.base.type, typeOf(baseG)); dimsEqual(r.layers.base.dims, baseG, 'layer base');
  // 接近中位标注（差值 ≤5%）
  const closeDims = DIM_KEYS.filter((d) => Math.abs(gold[d].leftPct - gold[d].rightPct) <= 5);
  assert.deepEqual(r.closeDims, closeDims, 'close dims = diff<=5');
  assert.ok(await page.locator('[data-testid="mbti-close-note"]').count() === 1, 'close note shown');
  assert.ok((await page.locator('[data-testid="mbti-close-note"]').innerText()).includes('接近中位'));
  // 页面仅显示 112+10 题进度统计
  assert.equal(r.dims && Object.keys(r.dims).length, 4);
  assert.deepEqual(errors, []);
  pass('mixed 3/4/2: triggers deep (+10 local fallback), page dims=golden dims, scenes/layers golden match, close-note shown (type ' + r.type + ')');
  await ctx.close();
}

/* ================= 3) 场景差异（切换型）结果页 + 截图（390/1440/暗色） ================= */
{
  const { ctx, page, errors } = await newPage();
  const bank = await getBank(page);
  // 每个场景按目标字母给 5/1，制造场景差异：social ENFJ / work ENTJ / home ESFJ / alone ISFP
  const sceneTarget = {
    social: { EI: 'E', SN: 'N', TF: 'F', JP: 'J' },
    work: { EI: 'E', SN: 'N', TF: 'T', JP: 'J' },
    home: { EI: 'E', SN: 'S', TF: 'F', JP: 'J' },
    alone: { EI: 'I', SN: 'S', TF: 'F', JP: 'P' },
    deep: { EI: 'E', SN: 'N', TF: 'F', JP: 'J' },
  };
  await api(page, 'start_test');
  const picked = {};
  await answerAll(page, (q) => {
    const t = sceneTarget[q.scene][q.dim];
    const supported = q.reverse ? OPP[q.pole] : q.pole;
    const v = supported === t ? 5 : 1;
    picked[q.id] = v;
    return v;
  });
  const res = await getResult(page);
  assert.equal(res.ok, true, JSON.stringify(res));
  const r = res.result;
  const qsAll = [...bank.base, ...(r.deepItems || [])];
  const gold = goldenDims(qsAll, picked);
  dimsEqual(r.dims, gold, 'switch');
  assert.equal(r.type, typeOf(gold));
  assert.equal(r.scenes.social.type, 'ENFJ'); assert.equal(r.scenes.work.type, 'ENTJ');
  assert.equal(r.scenes.home.type, 'ESFJ'); assert.equal(r.scenes.alone.type, 'ISFP');
  assert.equal(r.switches.length, 4, 'switch dims count after deep: ' + r.switches.map((x) => x.dim).join(','));
  // 黄金场景对照
  for (const scene of ['social', 'work', 'home', 'alone']) {
    const sg = goldenDims(bank.base.filter((q) => q.scene === scene), picked);
    dimsEqual(r.scenes[scene].dims, sg, 'scene ' + scene + ' switch');
  }
  // 切换型：EI(social/home E vs alone I), SN(N vs S), TF(F vs T), JP(J vs P) → 4 项
  assert.equal(r.switches.length, 4, '4 switch dims: ' + r.switches.map((s) => s.dim).join(','));
  assert.ok(Array.isArray(r.explanation) && r.explanation.length >= 3, 'explanation points');
  assert.ok(r.explanation.some((p) => p.includes('切换型')), 'explanation mentions 切换型');
  assert.ok(await page.locator('[data-testid="mbti-switches"]').count() === 1);
  assert.equal(await page.locator('.badge-switch').count(), 4, '4 切换型 badges');
  assert.ok(await page.locator('[data-testid="mbti-switch-EI"]').count() === 1);
  const sceneSummary = await page.locator('[data-testid="mbti-scene-summary"]').innerText();
  assert.ok(sceneSummary.includes('切换型'), 'scene summary mentions 切换型');
  // 三层人格也与黄金一致
  const topG = goldenDims(bank.base.filter((q) => q.scene === 'social'), picked);
  assert.equal(r.layers.top.type, typeOf(topG));
  const layers = await page.evaluate(() => ({
    top: document.querySelector('[data-testid="mbti-layer-type-top"]').textContent,
    mid: document.querySelector('[data-testid="mbti-layer-type-mid"]').textContent,
    base: document.querySelector('[data-testid="mbti-layer-type-base"]').textContent,
  }));
  assert.deepEqual(layers, { top: 'ENFJ', mid: 'ESTJ', base: 'ISFP' }); // mid = work(ENTJ)+home(ESFJ) 合并：SN/TF 各 50/50 取左端
  // 稀有度 8 档（按参考图顺序）与稀缺度综合分
  const tierLabels = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="mbti-rarity"] .tier .tier-name')).map((e) => e.textContent));
  assert.deepEqual(tierLabels, ['Extremely Rare', 'Rare & Uncommon', '1 in 1,000', '1 in 100', 'Standard & Typical', 'Fairly Common', 'Ubiquitous', 'Very Common']);
  const activeTier = await page.locator('[data-testid="mbti-rarity"] .tier.is-active .tier-name').innerText();
  assert.equal(activeTier, r.rarity.label);
  assert.ok(r.rarity.tierIndex >= 0 && r.rarity.tierIndex <= 7);
  assert.ok(r.scarcity.score >= 5 && r.scarcity.score <= 98, 'scarcity score range');
  assert.ok(r.scarcity.score > 46, 'switches push scarcity score up: ' + r.scarcity.score);
  assert.equal(await page.locator('[data-testid="mbti-scarcity-score"]').innerText(), String(r.scarcity.score));
  assert.ok((await page.locator('[data-testid="mbti-disclaimer"]').innerText()).includes('非官方'));
  assert.ok((await page.locator('[data-testid="mbti-disclaimer"]').innerText()).includes('不构成'));
  // 截图 390
  await page.screenshot({ path: path.join(OUT_DIR, 'result-390-top.png') });
  await page.locator('[data-testid="mbti-scenes"]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(OUT_DIR, 'result-390-scenes.png') });
  await page.locator('[data-testid="mbti-layers"]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(OUT_DIR, 'result-390-layers.png') });
  await page.screenshot({ path: path.join(OUT_DIR, 'result-390-full.png'), fullPage: true });
  // 1440×900 结果
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(OUT_DIR, 'result-1440x900.png') });
  // 暗色结果
  const { ctx: dctx, page: dpage } = await newPage({ colorScheme: 'dark', chatMode: 'none' });
  await dpage.evaluate(({ targets, base }) => {
    // 通过 API 直接 replay：先用同场景策略
    return null;
  }, { targets: sceneTarget, base: null }).catch(() => {});
  await dpage.evaluate(() => window.FDE2E_APP.apply('start_test'));
  await answerAll(dpage, (q) => {
    const t = sceneTarget[q.scene][q.dim];
    const supported = q.reverse ? OPP[q.pole] : q.pole;
    return supported === t ? 5 : 1;
  });
  await dpage.waitForTimeout(150);
  await dpage.screenshot({ path: path.join(OUT_DIR, 'result-390-dark.png') });
  await dpage.evaluate(() => window.scrollTo(0, 0));
  await dpage.locator('[data-testid="mbti-scenes"]').scrollIntoViewIfNeeded();
  await dpage.waitForTimeout(120);
  await dpage.screenshot({ path: path.join(OUT_DIR, 'result-390-dark-scenes.png') });
  await dctx.close();
  assert.deepEqual(errors, []);
  pass('scene-switch result: 4 switches 切换型 badges + explanation, 8 rarity tiers (active ' + activeTier + '), scarcity ' + r.scarcity.score + '/' + r.scarcity.tier + ', layers/golden match; screenshots 390/1440/dark');
  await ctx.close();
}

/* ================= 3b) 近中位边界：2 个百分点越线也必须计为切换型（阈值=越过 50% 中位） ================= */
{
  const { ctx, page, errors } = await newPage();
  const bank = await getBank(page);
  await api(page, 'start_test');
  const eiPts = [4, 4, 4, 1, 0, 0, 0]; // alone 场景 EI：I 端 13/28 ≈ 46.4%，仅比中位多 1 分
  const seen = {};
  const picked = {};
  await answerAll(page, (q) => {
    let v = 3; // 其余场景/维度一律中性：50/50，方向与 alone 一致
    if (q.scene === 'alone' && q.dim === 'EI') {
      const key = q.id;
      seen.EI = (seen.EI || 0);
      const idx = seen.EI;
      seen.EI += 1;
      const supported = q.reverse ? OPP[q.pole] : q.pole;
      const pts = eiPts[idx] ?? 0; // 目标：E 端 13/28 ≈ 46%，I 端 15/28 ≈ 54%
      v = supported === 'E' ? pts + 1 : 5 - pts;
    }
    picked[q.id] = v;
    return v;
  });
  const res = await getResult(page);
  assert.equal(res.ok, true, JSON.stringify(res));
  const r = res.result;
  dimsEqual(r.dims, goldenDims([...bank.base, ...(r.deepItems || [])], picked), 'near-median');
  const socialEI = r.scenes.social.dims.EI;
  const aloneEI = r.scenes.alone.dims.EI;
  assert.equal(socialEI.leftPct, 50, 'social EI 恰在中位：' + socialEI.leftPct);
  assert.ok(Math.abs(aloneEI.leftPct - 46) <= 1 || Math.abs(aloneEI.leftPct - 54) <= 1, 'alone EI 近中位：' + JSON.stringify(aloneEI));
  assert.deepEqual(r.switches.map((sw) => sw.dim), ['EI'], '2 个百分点越线也计切换型：' + r.switches.map((sw) => sw.dim).join(','));
  assert.ok(r.explanation.some((p) => p.includes('越过 50% 中位即算')), '说明文案给出切换型阈值（越过 50% 中位即算）');
  assert.deepEqual(errors, []);
  pass('near-median switch: social EI 50/50 vs alone EI ~46/54 → exactly 1 switch (EI) + copy states 50% threshold');
  await ctx.close();
}

/* ================= 4) 续答：答 10 题 reload → 第 11 题 ================= */
{
  const { ctx, page, errors } = await newPage();
  // 用 UI 键盘答前 3 题（1..3 各不相同），API 答到第 10 题
  await page.locator('[data-testid="mbti-start"]').click();
  await page.waitForSelector('[data-testid="mbti-question"]');
  const initialAnswers = {};
  await page.keyboard.press('2');
  await page.waitForTimeout(60);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  initialAnswers['s01'] = 2;
  await page.keyboard.press('4');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  initialAnswers['s02'] = 4;
  // 第 3 题点击选项 5 再点下一题
  await page.locator('[data-testid="mbti-option-5"]').click();
  await page.waitForTimeout(50);
  await page.locator('[data-testid="mbti-next"]').click();
  await page.waitForTimeout(100);
  initialAnswers['s03'] = 5;
  for (let i = 3; i < 10; i += 1) {
    const pr = await getProgress(page);
    assert.equal(pr.index, i);
    const v = [3, 4, 2][i % 3];
    initialAnswers[pr.current.id] = v;
    const res = await api(page, 'answer', { index: i, value: v });
    assert.equal(res.ok, true);
  }
  let pr10 = await getProgress(page);
  assert.equal(pr10.index, 10);
  assert.equal(Object.keys(pr10.answers).length, 10);
  // host storage 中确有进度键
  const storeDump1 = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}'));
  assert.ok(storeDump1['mbti:progress:v1:p_me'], 'progress key stored');
  assert.equal(storeDump1['mbti:progress:v1:p_me'].index, 10);
  assert.equal(storeDump1['mbti:progress:v1:p_me'].profileId, 'p_me');
  assert.ok(storeDump1['mbti:profiles:v1'], 'profiles key stored');
  // reload
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('[data-testid="mbti-continue"]', { timeout: 5000 });
  assert.equal(await page.locator('[data-testid="mbti-resume-hint"]').count(), 1);
  const hint = await page.locator('[data-testid="mbti-resume-hint"]').innerText();
  assert.ok(hint.includes('第 11 题'), 'resume hint says 第 11 题: ' + hint);
  assert.ok(hint.includes('10/112'), 'resume hint answered count: ' + hint);
  const contText = await page.locator('[data-testid="mbti-continue"]').innerText();
  assert.ok(contText.includes('继续上次（第 11 题）'), 'continue button text: ' + contText);
  assert.equal(await page.locator('[data-testid="mbti-start"]').count(), 1, 'start (restart) still present');
  await page.locator('[data-testid="mbti-continue"]').click();
  await page.waitForSelector('[data-testid="mbti-question"]');
  assert.equal(await page.locator('[data-testid="mbti-progress"]').getAttribute('aria-valuenow'), '11');
  const pr11 = await getProgress(page);
  assert.equal(pr11.index, 10);
  assert.equal(pr11.current.id, 's11');
  for (const [id, v] of Object.entries(initialAnswers)) {
    assert.equal(pr11.answers[id], v, 'answer preserved ' + id);
  }
  assert.equal(Object.keys(pr11.answers).length, 10);
  assert.equal(await page.locator('[data-testid="mbti-scene-chip"]').innerText(), '社交 · 前调');
  assert.deepEqual(errors, []);
  pass('resume: 10 answered (keys 2/Enter, 4/Enter, click 5+下一题, API 3/4/2) → reload → mbti-continue「继续上次（第 11 题）」+ hint 10/112 → question 11 with all 10 answers intact');
  await ctx.close();
}

/* ================= 5) 多档案：新建/选择/重命名/删除 + 隔离 ================= */
{
  const { ctx, page, errors } = await newPage();
  // 档案「我」答 3 题
  await api(page, 'start_test');
  for (let i = 0; i < 3; i += 1) await api(page, 'answer', { index: i, value: 5 });
  // 回到封面（退出并保存，不清进度）
  await page.locator('[data-testid="mbti-exit"]').click();
  await page.waitForSelector('[data-testid="mbti-profile-input"]');
  // 新建档案「妈妈」
  await page.locator('[data-testid="mbti-profile-input"]').fill('妈妈');
  await page.locator('[data-testid="mbti-profile-add"]').click();
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(OUT_DIR, 'cover-profile-list-390.png') });
  let prof = await api(page, 'list_profiles');
  assert.equal(prof.profiles.length, 2);
  assert.equal(prof.profiles[1].name, '妈妈');
  assert.equal(prof.activeId, prof.profiles[1].id, 'new profile auto-selected');
  assert.equal(await page.locator('[data-testid="mbti-profile-row"]').count(), 2);
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 0, 'new profile has no progress');
  // 妈妈答 5 题
  await page.locator('[data-testid="mbti-start"]').click();
  for (let i = 0; i < 5; i += 1) await api(page, 'answer', { index: i, value: 2 });
  const momId = prof.activeId;
  // 切回「我」（select_profile 自动回到封面，不清妈妈进度）
  await api(page, 'select_profile', { profileId: 'p_me' });
  await page.waitForTimeout(120);
  const hintMe = await page.locator('[data-testid="mbti-resume-hint"]').innerText();
  assert.ok(hintMe.includes('第 4 题'), '我 resumes at 第 4 题: ' + hintMe);
  const prMe = await getProgress(page);
  assert.equal(prMe.index, 3); assert.equal(prMe.current.id, 's04');
  assert.equal(Object.keys(prMe.answers).length, 3);
  assert.ok(Object.values(prMe.answers).every((v) => v === 5));
  // 切到妈妈
  await api(page, 'select_profile', { profileId: momId });
  await page.waitForTimeout(120);
  const prMom = await getProgress(page);
  assert.equal(prMom.index, 5);
  assert.equal(Object.keys(prMom.answers).length, 5);
  assert.ok(Object.values(prMom.answers).every((v) => v === 2), 'profile answers isolated');
  assert.ok((await page.locator('[data-testid="mbti-resume-hint"]').innerText()).includes('第 6 题'));
  const rowMeta = await page.locator(`[data-testid="mbti-profile-row"][data-profile-id="${momId}"] .profile-meta`).innerText();
  assert.ok(rowMeta.includes('进行中'), 'active profile row meta: ' + rowMeta);
  // 重命名（UI）
  await page.locator(`[data-testid="mbti-profile-row"][data-profile-id="${momId}"] [data-testid="mbti-profile-rename"]`).click();
  await page.locator('[data-testid="mbti-profile-rename-input"]').fill('妈妈和小宝');
  await page.locator('[data-testid="mbti-profile-rename-save"]').click();
  await page.waitForTimeout(120);
  prof = await api(page, 'list_profiles');
  assert.equal(prof.profiles.find((p) => p.id === momId).name, '妈妈和小宝');
  // 同名拒绝
  await page.locator('[data-testid="mbti-profile-input"]').fill('我');
  await page.locator('[data-testid="mbti-profile-add"]').click();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('[data-testid="mbti-profile-error"]').isVisible(), true, 'duplicate name error visible');
  assert.equal((await api(page, 'list_profiles')).profiles.length, 2, 'duplicate not created');
  // 历史结果隔离：给妈妈跑完一次目标型（5/1 全 ENFP 需按题；简化：用 API 直接答完 112）
  const bank = await getBank(page);
  await api(page, 'start_test');
  for (let i = 0; i < 112; i += 1) {
    const pr = await getProgress(page);
    if (pr.phase === 'preparing') { await api(page, 'skip_deep'); break; }
    if (!pr.current) break;
    const q = pr.current;
    const supported = q.reverse ? OPP[q.pole] : q.pole;
    const target = ['E', 'N', 'F', 'P'][DIM_KEYS.indexOf(q.dim)];
    await api(page, 'answer', { index: q.index, value: supported === target ? 5 : 1 });
  }
  const momResult = await getResult(page);
  assert.equal(momResult.ok, true);
  assert.equal(momResult.result.type, 'ENFP');
  // 切回「我」：历史仍是 0，进度保留 3
  await api(page, 'select_profile', { profileId: 'p_me' });
  const meHist = await getResult(page);
  assert.equal(meHist.ok, false, '我的历史结果不受妈妈影响');
  const metaMe = await page.locator('[data-testid="mbti-profile-row"][data-profile-id="p_me"] .profile-meta').innerText();
  assert.ok(metaMe.includes('进行中'), '我的 row meta: ' + metaMe);
  // 删除妈妈：二次确认
  await page.locator(`[data-testid="mbti-profile-row"][data-profile-id="${momId}"] [data-testid="mbti-profile-delete"]`).click();
  await page.waitForTimeout(80);
  assert.equal(await page.locator('[data-testid="mbti-profile-delete-confirm"]').count(), 1);
  await page.locator('[data-testid="mbti-profile-delete-confirm"]').click();
  await page.waitForTimeout(150);
  prof = await api(page, 'list_profiles');
  assert.equal(prof.profiles.length, 1, 'mom deleted');
  assert.equal(prof.activeId, 'p_me');
  const storeDump = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}'));
  assert.equal(storeDump['mbti:progress:v1:' + momId], undefined, 'mom progress key deleted');
  assert.equal(storeDump['mbti:history:v1:' + momId], undefined, 'mom history key deleted');
  // 最后一个档案不可删
  const lastDel = await api(page, 'delete_profile', { profileId: 'p_me' });
  assert.equal(lastDel.ok, false, 'last profile cannot be deleted');
  assert.equal(await page.locator('[data-testid="mbti-profile-delete"]').count(), 0, 'no delete button for last profile');
  assert.deepEqual(errors, []);
  pass('multi-profile: create 妈妈 → isolated progress (3 vs 5) → rename → duplicate rejected → mom finished ENFP history isolated (我 no history) → delete confirm removes keys → last profile undeletable');
  await ctx.close();
}

/* ================= 6) 非法 localStorage/storage → 安全回封面 ================= */
{
  const { ctx, page, errors } = await newPage();
  // 1) 非法 JSON 字符串 & 版本不符 & 坏字段
  await page.evaluate(() => {
    const d = JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}');
    d['mbti:profiles:v1'] = 'not-an-object';
    d['mbti:progress:v1:p_me'] = { version: 99, index: 5, answers: { s01: 3 } };
    d['mbti:asked:v1'] = 'garbage';
    sessionStorage.setItem('__mbti_mock_store__', JSON.stringify(d));
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('[data-testid="mbti-start"]', { timeout: 5000 });
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 0, 'invalid progress not resumed');
  assert.equal(await page.locator('[data-testid="mbti-profile-row"]').count(), 1, 'default profile restored');
  const st = await page.evaluate(() => window.FDE2E_APP.getState());
  assert.equal(st.phase, 'cover');
  assert.equal(st.index, 0);
  await page.waitForTimeout(100);
  const d1 = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}'));
  assert.equal(d1['mbti:progress:v1:p_me'], undefined, 'invalid progress key cleaned');
  assert.equal(d1['mbti:profiles:v1'].version, 1, 'profiles repaired');
  // 2) 进度字段损坏（越界 index / 非法答案值 / 版本 1 但坏字段）→ 回封面并清理
  await page.evaluate(() => {
    const d = JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}');
    d['mbti:progress:v1:p_me'] = { version: 1, profileId: 'p_me', index: 3, answers: { s01: 99 } };
    sessionStorage.setItem('__mbti_mock_store__', JSON.stringify(d));
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('[data-testid="mbti-start"]', { timeout: 5000 });
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 0, 'bad answer value not resumed');
  const d2 = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}'));
  assert.equal(d2['mbti:progress:v1:p_me'], undefined, 'bad answer progress cleaned');
  // 2b) 仅版本不符、其余字段全部合法 → 必须拒绝续答（版本守卫不可被其它校验掩盖）
  await page.evaluate(() => {
    const d = JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}');
    d['mbti:progress:v1:p_me'] = { version: 99, profileId: 'p_me', index: 3, answers: {} };
    sessionStorage.setItem('__mbti_mock_store__', JSON.stringify(d));
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('[data-testid="mbti-start"]', { timeout: 5000 });
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 0, 'version-only mismatch not resumed');
  const d2b = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__mbti_mock_store__') || '{}'));
  assert.equal(d2b['mbti:progress:v1:p_me'], undefined, 'version-only mismatch progress cleaned');
  // 3) storage.get 抛错 → 回退内存存储并提示
  const { ctx: c3, page: p3, errors: e3 } = await newPage();
  await p3.evaluate(() => {
    window.FDE2E_HOST.storage.get = () => Promise.reject(new Error('MOCK_STORAGE_ERROR'));
    window.FDE2E_HOST.storage.set = () => Promise.reject(new Error('MOCK_STORAGE_ERROR'));
  });
  // 直接触发一次重启读档：reload 后 addInitScript 会重置 mock，因此改为页面内切换档案触发存储读
  const p3state = await p3.evaluate(async () => {
    await window.FDE2E_APP.apply('create_profile', { name: '测试' }).catch(() => null);
    return window.FDE2E_APP.getState();
  });
  assert.equal(p3state.phase === 'cover' || p3state.phase === 'cover', true);
  assert.equal(p3state.storage, 'memory', 'storage error falls back to memory');
  assert.equal(await p3.locator('[data-testid="mbti-storage-notice"]').count(), 1, 'persistence notice shown after fallback');
  assert.deepEqual(errors, []);
  pass('corrupt storage: garbage profiles/progress/asked → cover, default 我, clean keys; storage API reject → memory fallback + notice (no page errors)');
  await ctx.close(); await c3.close();
}

/* ================= 7) standalone 无宿主存储 → 内存回退 + 提示 ================= */
{
  const { ctx, page, errors } = await newPage({ mock: false });
  assert.equal(await page.locator('[data-testid="mbti-storage-notice"]').count(), 1, 'standalone notice visible');
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 0);
  await page.locator('[data-testid="mbti-start"]').click();
  await page.waitForSelector('[data-testid="mbti-question"]');
  const r1 = await api(page, 'answer', { index: 0, value: 4 });
  assert.equal(r1.ok, true);
  const r2 = await api(page, 'answer', { index: 1, value: 2 });
  assert.equal(r2.ok, true);
  await api(page, 'restart');
  await page.waitForTimeout(120);
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 0, 'memory progress cleared on restart');
  // 内存持久化在本会话有效：答 2 题 → 退出 → 封面显示继续
  await api(page, 'start_test');
  await api(page, 'answer', { index: 0, value: 5 });
  await page.locator('[data-testid="mbti-exit"]').click();
  await page.waitForTimeout(120);
  const exitHint = await page.locator('[data-testid="mbti-resume-hint"]').innerText();
  assert.ok(exitHint.includes('第 2 题'), 'exit saves resume at 第 2 题: ' + exitHint);
  assert.deepEqual(errors, []);
  pass('standalone no host: memory fallback + 「当前环境不支持持久化」notice, in-session progress works, no crash');
  await ctx.close();
}

/* ================= 8) AI 深挖：抛错 / 非法 / 超时 / 合法 / 合法不足 → 回退或合并 ================= */
async function runToDeepPrep(mode) {
  const { ctx, page, errors } = await newPage({ chatMode: mode, validPool: VALID_AI_POOL });
  // 进入准备：先用 API 答题触发深挖（3/4/2 触发全部四维模糊 → 深挖 10）
  let sawPrep = false;
  await api(page, 'start_test');
  for (let i = 0; i < 112; i += 1) {
    const pr = await getProgress(page);
    if (pr.phase === 'preparing') { sawPrep = true; break; }
    if (!pr.current) break;
    const res = await api(page, 'answer', { index: pr.current.index, value: [3, 4, 2][i % 3] });
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  return { ctx, page, errors, sawPrep };
}
{
  // 8.1 抛错 → 本地回退
  const { ctx, page, errors } = await runToDeepPrep('throw');
  // AI 抛错可瞬时回退：结果必然是 10 道本地深挖题；准备屏在超时用例里截图
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  let pr = await getProgress(page);
  assert.equal(pr.index, 112);
  assert.equal(pr.deep.status, 'done');
  assert.equal(pr.deep.source, 'local');
  assert.equal(pr.deep.count, 10);
  assert.ok(pr.deep.items.every((it) => it.source === 'local-deep'));
  const baseTexts = new Set((await getBank(page)).base.map((q) => q.text));
  for (const it of pr.deep.items) assert.ok(!baseTexts.has(it.text), 'deep text not repeating base text');
  await answerAll(page, () => 3);
  const res = await getResult(page);
  assert.equal(res.ok, true);
  assert.equal(res.result.deep.source, 'local');
  assert.ok((await page.locator('[data-testid="mbti-deep-info"]').innerText()).includes('本地深挖题库'));
  assert.deepEqual(errors, []);
  pass('AI throw: prep screen shown → local fallback 10 questions (source local-deep, no base repeats) → deep-info mentions 本地深挖题库');
  await ctx.close();
}
{
  // 8.2 非法 JSON → 本地回退
  const { ctx, page, errors } = await runToDeepPrep('invalid');
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  let pr = await getProgress(page);
  assert.equal(pr.deep.source, 'local', 'invalid JSON → local fallback');
  assert.equal(pr.deep.count, 10);
  assert.deepEqual(errors, []);
  pass('AI invalid JSON: local fallback 10 questions');
  await ctx.close();
}
{
  // 8.2b 含方括号的坏 JSON（走到 JSON.parse catch 分支）→ 必须本地回退，不得返回任何"合法池"
  const { ctx, page, errors } = await runToDeepPrep('invalidBracket');
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  const pr = await getProgress(page);
  assert.equal(pr.deep.source, 'local', 'bracket-bad JSON → local fallback');
  assert.equal(pr.deep.count, 10);
  assert.equal(pr.deep.items.filter((it) => it.source === 'ai').length, 0, 'catch 分支不得产出 AI 题');
  assert.deepEqual(errors, []);
  pass('AI bracket-bad JSON: parse catch → local fallback 10, zero AI items');
  await ctx.close();
}
{
  // 8.3 超时 8s → 本地回退
  const { ctx, page, errors } = await runToDeepPrep('timeout');
  const t0 = Date.now();
  // 准备屏（AI 等待中）截图
  await page.waitForSelector('[data-testid="mbti-preparing"]', { timeout: 3000 });
  await page.waitForTimeout(350);
  const prepText = await page.locator('[data-testid="mbti-preparing"]').innerText();
  assert.ok(prepText.includes('深挖'), 'prep screen text');
  await page.screenshot({ path: path.join(OUT_DIR, 'preparing-390.png') });
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 15000 });
  const elapsed = Date.now() - t0;
  let pr = await getProgress(page);
  assert.equal(pr.deep.source, 'local', 'timeout → local fallback');
  assert.equal(pr.deep.count, 10);
  assert.ok(elapsed >= 7000 && elapsed <= 12000, `timeout fallback elapsed ~8s: ${elapsed}ms`);
  assert.deepEqual(errors, []);
  pass('AI timeout: fallback to local after ' + elapsed + 'ms (~8s), 10 questions');
  await ctx.close();
}
{
  // 8.4 合法 JSON（含 2 条非法：dim XX、含 MBTI 字样）→ 过滤 + 合并至 10，source ai
  const { ctx, page, errors } = await runToDeepPrep('valid');
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  let pr = await getProgress(page);
  assert.equal(pr.deep.source, 'ai', 'valid AI → source ai');
  assert.equal(pr.deep.count, 10);
  const aiItems = pr.deep.items.filter((it) => it.source === 'ai');
  const localItems = pr.deep.items.filter((it) => it.source === 'local-deep');
  assert.ok(aiItems.length >= 5 && aiItems.length <= 10, 'ai items ' + aiItems.length);
  assert.equal(aiItems.length + localItems.length, 10);
  // 非法项过滤
  for (const it of pr.deep.items) {
    assert.ok(!/MBTI/i.test(it.text), 'filtered MBTI text');
    assert.ok(!it.text.includes('这条无效'), `非法池条目不得混入：${it.text}`);
    assert.ok(DIM_ENDS[it.dim].includes(it.pole), 'valid dim/pole');
    assert.equal(typeof it.reverse, 'boolean');
    assert.ok(it.text.length >= 10 && it.text.length <= 48);
  }
  assert.ok(aiItems.some((it) => it.text.includes('咖啡店')), 'valid AI question kept');
  // 第一题是深挖
  assert.equal(pr.current.id, pr.deep.items[0].id);
  assert.equal(await page.locator('[data-testid="mbti-scene-chip"]').innerText(), '深挖题 · 追加');
  assert.ok((await page.locator('[data-testid="mbti-question"]').innerText()) === pr.current.text);
  // 题目注记 AI 来源（若当前是 AI 题）
  if (pr.current.source === 'ai') {
    assert.ok((await page.locator('.chip-note').innerText()).includes('AI 临场出题'), 'AI source badge');
  }
  // 答案与最终结果：独立黄金对照（112 base + 10 deep）
  const bank = await getBank(page);
  const picked = {};
  // 前 112 题为 [3,4,2]
  for (let i = 0; i < 112; i += 1) {
    const q = bank.base[i];
    picked[q.id] = [3, 4, 2][i % 3];
  }
  // 深挖 10 题：交替 [2,4,3,5,1]
  const deepPattern = [2, 4, 3, 5, 1];
  let stepD = 0;
  while (true) {
    const cur = await getProgress(page);
    if (cur.phase !== 'test' || !cur.current) break;
    picked[cur.current.id] = deepPattern[stepD % deepPattern.length];
    const r = await api(page, 'answer', { index: cur.current.index, value: picked[cur.current.id] });
    assert.equal(r.ok, true, JSON.stringify(r));
    stepD += 1;
    if (stepD > 20) throw new Error('deep loop');
  }
  assert.equal(stepD, 10, 'answered 10 deep questions');
  const res = await getResult(page);
  assert.equal(res.ok, true, JSON.stringify(res));
  const qsAll = [...bank.base, ...pr.deep.items];
  const gold = goldenDims(qsAll, picked);
  dimsEqual(res.result.dims, gold, 'AI deep');
  assert.equal(res.result.type, typeOf(gold));
  assert.equal(res.result.deep.source, 'ai');
  assert.equal(res.result.deep.count, 10);
  await page.waitForTimeout(150);
  const deepInfo = await page.locator('[data-testid="mbti-deep-info"]').innerText();
  assert.ok(deepInfo.includes('AI 临场出题') && deepInfo.includes('深挖'), 'deep-info AI: ' + deepInfo);
  // 8.5 同档案重测：第二次 AI prompt 必须带「已问题目」避免重复
  await api(page, 'restart');
  await api(page, 'start_test');
  for (let i = 0; i < 112; i += 1) {
    const pr2 = await getProgress(page);
    if (pr2.phase === 'preparing') break;
    if (!pr2.current) break;
    await api(page, 'answer', { index: pr2.current.index, value: [3, 4, 2][i % 3] });
  }
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  const calls = await page.evaluate(() => window.__mbtiMock.calls.filter((c) => c.name === 'chat'));
  assert.ok(calls.length >= 2, 'AI called at least twice: ' + calls.length);
  const secondPrompt = calls[calls.length - 1].args.prompt;
  assert.ok(secondPrompt.includes('咖啡店') || secondPrompt.includes('散场后'), 'second prompt includes asked AI texts: ' + secondPrompt.slice(-260));
  assert.ok(secondPrompt.includes('不要重复'), 'prompt asks no repeat');
  assert.ok(secondPrompt.includes('维度分配'), 'prompt has dim allocation');
  assert.ok(calls[calls.length - 1].args.system.includes('JSON'), 'system prompt requests JSON');
  assert.equal(calls[calls.length - 1].args.maxTokens, 900);
  assert.ok(Buffer.byteLength(secondPrompt, 'utf8') <= 16384, 'prompt <=16KB');
  // 8.6 新档案：已问题目按档案隔离（新档案 prompt 不带旧档案的深挖题）
  await api(page, 'restart');
  await page.evaluate(() => window.FDE2E_APP.apply('create_profile', { name: '第二档案' }));
  await api(page, 'start_test');
  for (let i = 0; i < 112; i += 1) {
    const pr3 = await getProgress(page);
    if (pr3.phase === 'preparing') break;
    if (!pr3.current) break;
    await api(page, 'answer', { index: pr3.current.index, value: [3, 4, 2][i % 3] });
  }
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  const calls2 = await page.evaluate(() => window.__mbtiMock.calls.filter((c) => c.name === 'chat'));
  const thirdPrompt = calls2[calls2.length - 1].args.prompt;
  assert.ok(!thirdPrompt.includes('咖啡店'), 'new profile prompt does not carry other profile deep texts');
  assert.ok(thirdPrompt.includes('不要重复'), 'new profile prompt still asks no repeat with base bank');
  assert.deepEqual(errors, []);
  pass('AI valid JSON: filtered invalid (dim XX / MBTI text), merged ' + aiItems.length + ' AI + ' + localItems.length + ' local → 10 deep, golden dims match, deep-info AI; retest prompt includes asked texts; new profile prompt isolated + dim allocation + ≤16KB');
  await ctx.close();
}
{
  // 8.6 合法但不足 5 条 → 本地回退
  const { ctx, page, errors } = await runToDeepPrep('short');
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  let pr = await getProgress(page);
  assert.equal(pr.deep.source, 'local', 'valid <5 → local fallback');
  assert.equal(pr.deep.count, 10);
  assert.ok(pr.deep.items.every((it) => it.source === 'local-deep'));
  assert.deepEqual(errors, []);
  pass('AI valid <5 questions: local fallback 10');
  await ctx.close();
}

/* ================= 9) 键盘 / 焦点 / 可访问性 / UI 流程 ================= */
{
  const { ctx, page, errors } = await newPage();
  const bank9 = await getBank(page);
  const cur = async () => page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid'));
  const now = async () => page.evaluate(() => document.querySelector('[data-testid="mbti-progress"]') ? Number(document.querySelector('[data-testid="mbti-progress"]').getAttribute('aria-valuenow')) : 0);
  await page.locator('[data-testid="mbti-start"]').click();
  await page.waitForSelector('[data-testid="mbti-question"]');
  assert.equal(await page.locator('[data-testid="mbti-prev"]').isDisabled(), true, 'prev disabled at q1');
  assert.equal(await page.locator('[data-testid="mbti-next"]').isDisabled(), true, 'next disabled before answer');
  assert.equal(await page.locator('[data-testid="mbti-progress"]').getAttribute('role'), 'progressbar');
  assert.equal(await page.locator('[data-testid="mbti-progress"]').getAttribute('aria-valuenow'), '1');
  assert.equal(await page.locator('[data-testid="mbti-progress"]').getAttribute('aria-valuemax'), '112');
  assert.equal(await cur(), 'mbti-question', 'focus on stem after entering test');
  // 键盘 1–5 选择
  await page.keyboard.press('1');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('[data-testid="mbti-option-1"]').getAttribute('aria-checked'), 'true');
  assert.equal(await page.locator('[data-testid="mbti-next"]').isDisabled(), false);
  // Enter → 下一题（焦点落题干）
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  assert.equal(await now(), 2, 'Enter advances to q2');
  assert.equal(await cur(), 'mbti-question', 'focus lands on stem after advancing');
  assert.equal(await page.locator('[data-testid="mbti-question"]').innerText(), bank9.base[1].text, 'q2 stem text');
  // 键盘 5 + Enter
  await page.keyboard.press('5');
  await page.waitForTimeout(80);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  assert.equal(await now(), 3, 'advances to q3');
  // ← 上一题
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(150);
  assert.equal(await now(), 2, 'ArrowLeft goes back to q2');
  assert.equal(await page.locator('[data-testid="mbti-option-5"]').getAttribute('aria-checked'), 'true', 'restored q2 selection');
  assert.equal(await cur(), 'mbti-question', 'focus on stem after prev key');
  // 上一题按钮
  await page.locator('[data-testid="mbti-prev"]').click();
  await page.waitForTimeout(150);
  assert.equal(await now(), 1, 'prev button to q1');
  assert.equal(await page.locator('[data-testid="mbti-option-1"]').getAttribute('aria-checked'), 'true', 'restored q1 selection');
  // Enter（已答 q1）→ q2；Enter（已答 q2）→ q3（未答）
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  assert.equal(await now(), 2, 'answered q1 Enter advances');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  assert.equal(await now(), 3, 'answered q2 Enter advances');
  assert.equal(await page.locator('[data-testid="mbti-next"]').isDisabled(), true, 'next disabled at unanswered q3');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  assert.equal(await now(), 3, 'Enter without answer does not advance');
  // 退出并保存：已答 2 题 → 封面「第 3 题」
  await page.locator('[data-testid="mbti-exit"]').click();
  await page.waitForTimeout(150);
  const exitHint = await page.locator('[data-testid="mbti-resume-hint"]').innerText();
  assert.ok(exitHint.includes('第 3 题'), 'exit saves resume at 第 3 题: ' + exitHint);
  assert.ok(exitHint.includes('2/112'), 'exit preserves answered count: ' + exitHint);
  assert.deepEqual(errors, []);
  pass('keyboard/a11y: focus on stem each transition, 1–5 select (aria-checked), Enter next, ← prev, prev disabled at q1, next disabled until answered + Enter blocked without answer, progressbar role+aria, exit saves (第 3 题 · 2/112)');
  await ctx.close();
}
/* ================= 10) 复制结果：成功 + 失败降级 ================= */
{
  const { ctx, page, errors } = await newPage();
  await api(page, 'start_test');
  await answerAll(page, (q) => {
    const supported = q.reverse ? OPP[q.pole] : q.pole;
    return supported === ['E', 'N', 'F', 'P'][DIM_KEYS.indexOf(q.dim)] ? 5 : 1;
  });
  assert.equal(await page.locator('[data-testid="mbti-copy"]').count(), 1);
  // 成功（mock 默认记录并 resolve）
  await page.locator('[data-testid="mbti-copy"]').click();
  await page.waitForTimeout(120);
  const clipText = await page.evaluate(() => window.__mbtiMock.clipText || '');
  assert.ok(clipText.includes('ENFP'), 'clipboard text has type: ' + clipText.slice(0, 80));
  assert.ok(clipText.includes('四维倾向') && clipText.includes('E 100% / I 0%'), 'clipboard has 4 dims pct');
  assert.ok(clipText.includes('稀有度') && clipText.includes('娱乐性估算'), 'clipboard has rarity + estimate note');
  assert.ok(clipText.includes('非官方'), 'clipboard has disclaimer');
  assert.ok((await page.locator('[data-testid="mbti-copy-status"]').innerText()).includes('已复制'));
  assert.equal(await page.locator('[data-testid="mbti-copy-fallback"]').count(), 0, 'no fallback textarea on success');
  // 失败降级
  await page.evaluate(() => { window.__mbtiMock.clipFail = true; });
  await page.locator('[data-testid="mbti-copy"]').click();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('[data-testid="mbti-copy-fallback"]').count(), 1, 'fallback textarea shown');
  const fb = await page.locator('[data-testid="mbti-copy-fallback"]').inputValue();
  assert.ok(fb.includes('ENFP') && fb.includes('四维倾向'), 'fallback text content');
  assert.ok((await page.locator('[data-testid="mbti-copy-status"]').innerText()).includes('手动复制'));
  await page.screenshot({ path: path.join(OUT_DIR, 'result-390-copy-fallback.png') });
  // 重新测试
  await page.locator('[data-testid="mbti-restart"]').click();
  await page.waitForSelector('[data-testid="mbti-start"]');
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 0, 'restart clears progress');
  assert.equal(await page.locator('[data-testid="mbti-last-result"]').count(), 1, 'history result still listed on cover');
  assert.deepEqual(errors, []);
  pass('copy: clipboard success text (type/dims pct/rarity/娱乐估算/disclaimer) → status 已复制; clipboard reject → fallback textarea + status 手动复制; restart clears progress keeps history');
  await ctx.close();
}

/* ================= 11) 截图：封面/题目/结果 & 网络请求审计 ================= */
{
  requestLog = [];
  const { ctx, page, errors } = await newPage();
  await page.screenshot({ path: path.join(OUT_DIR, 'cover-390.png') });
  await page.locator('[data-testid="mbti-start"]').click();
  await page.waitForSelector('[data-testid="mbti-question"]');
  await page.screenshot({ path: path.join(OUT_DIR, 'question-390.png') });
  // 答 112 题到结果（目标型 ENFP，无深挖）
  await api(page, 'restart');
  await api(page, 'start_test');
  await answerAll(page, (q) => {
    const supported = q.reverse ? OPP[q.pole] : q.pole;
    return supported === ['E', 'N', 'F', 'P'][DIM_KEYS.indexOf(q.dim)] ? 5 : 1;
  });
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT_DIR, 'result-390-enfp.png') });
  // 1440 封面
  await page.locator('[data-testid="mbti-restart"]').click();
  await page.waitForSelector('[data-testid="mbti-start"]');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(OUT_DIR, 'cover-1440x900.png') });
  // 网络审计
  const external = requestLog.filter((u) => !u.startsWith('file://') && !u.startsWith('data:'));
  assert.deepEqual(external, [], 'no non-file requests: ' + JSON.stringify(external));
  assert.ok(requestLog.length >= 1);
  assert.ok(requestLog.every((u) => u.startsWith('file://')), 'all requests file:// (favicon data inline not requested): ' + JSON.stringify(requestLog.slice(0, 5)));
  assert.deepEqual(errors, []);
  pass('screenshots saved + network: ' + requestLog.length + ' requests all file:// (' + [...new Set(requestLog.map((u) => u.split('/').pop()))].join(', ') + '), zero http/https');
  await ctx.close();
}

/* ================= 11b) 封面首屏门禁：390×844 / 480×900 无纵向溢出、mbti-start 在视口内、折叠区块 ================= */
{
  for (const vp of [{ width: 390, height: 844, isMobile: true }, { width: 480, height: 900, isMobile: false }, { width: 390, height: 844, isMobile: false }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1, isMobile: vp.isMobile, hasTouch: vp.isMobile });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(mockInitScript);
    await page.addInitScript(() => { window.__mbtiMock.chatMode = 'none'; });
    await page.goto(URL, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="mbti-start"]');
    await page.waitForTimeout(350);
    const measure = async () => page.evaluate(() => {
      const vw = window.innerWidth, vh = window.innerHeight, de = document.documentElement;
      const el = document.querySelector('[data-testid="mbti-start"]');
      const r = el.getBoundingClientRect();
      return {
        vw, vh, scrollWidth: de.scrollWidth, scrollHeight: de.scrollHeight,
        inView: r.width >= 20 && r.height >= 20 && r.left >= -1 && r.right <= vw + 1 && r.top >= -1 && r.bottom <= vh + 1,
      };
    });
    const check = async (label) => {
      const m = await measure();
      assert.ok(m.scrollWidth <= m.vw + 1, `cover ${label} @${vp.width}x${vp.height}: 横向溢出 ${m.scrollWidth} > ${m.vw}`);
      assert.ok(m.scrollHeight <= m.vh + 1, `cover ${label} @${vp.width}x${vp.height}: 纵向溢出 ${m.scrollHeight} > ${m.vh}`);
      assert.ok(m.inView, `cover ${label} @${vp.width}x${vp.height}: mbti-start 不在首屏视口内`);
    };
    // 默认封面
    await check('default');
    // 折叠默认收起：测试说明 / 免责声明
    assert.equal(await page.locator('[data-testid="mbti-about"]').evaluate((e) => e.open), false, 'mbti-about 默认收起');
    assert.equal(await page.locator('[data-testid="mbti-cover-disclaimer"]').evaluate((e) => e.open), false, 'mbti-cover-disclaimer 默认收起');
    assert.ok((await page.locator('[data-testid="mbti-cover-disclaimer"] summary').innerText()).includes('仅供娱乐'), '一行免责可见');
    assert.ok((await page.locator('[data-testid="mbti-about"] summary').innerText()).includes('30–40 分钟'), '说明标题含时长');
    // 展开两个 details 后仍不做硬性要求（允许展开后滚动），但收起态必须通过 — 再收起
    // 续答态（答 10 题）
    await page.locator('[data-testid="mbti-start"]').click();
    await page.waitForSelector('[data-testid="mbti-question"]');
    await page.evaluate(async () => { for (let i = 0; i < 10; i += 1) await window.FDE2E_APP.apply('answer', { index: i, value: 3 }); });
    await page.locator('[data-testid="mbti-exit"]').click();
    await page.waitForSelector('[data-testid="mbti-continue"]');
    await page.waitForTimeout(250);
    await check('resume');
    // 4 档案 + 续答 + 历史结果（最满的封面）
    await page.evaluate(() => window.FDE2E_APP.apply('create_profile', { name: '妈妈' }));
    await page.evaluate(() => window.FDE2E_APP.apply('create_profile', { name: '爸爸' }));
    await page.evaluate(() => window.FDE2E_APP.apply('create_profile', { name: '小宝' }));
    await page.evaluate(() => window.FDE2E_APP.apply('select_profile', { profileId: 'p_me' }));
    await page.waitForTimeout(300);
    const visibleRows = await page.locator('[data-testid="mbti-profile-list"] > [data-testid="mbti-profile-row"]').count();
    assert.equal(visibleRows, 2, '4 档案续答态：可见 2 + 更多折叠 2，实际可见行数 ' + visibleRows);
    const moreRows = await page.locator('[data-testid="mbti-profile-list-more"] > [data-testid="mbti-profile-row"]').count();
    assert.equal(moreRows, 2, '更多档案折叠 2 行');
    assert.equal(await page.locator('[data-testid="mbti-profile-more"]').count(), 1, '更多档案折叠存在');
    await check('4profiles-resume');
    // 展开「更多档案」后能看到其余档案并可选中
    await page.locator('[data-testid="mbti-profile-more"] summary').click();
    await page.waitForTimeout(120);
    const moreOpen = await page.locator('[data-testid="mbti-profile-more"]').evaluate((e) => e.open);
    assert.equal(moreOpen, true, '更多档案展开');
    assert.equal(await page.locator('[data-testid="mbti-profile-row"]').count(), 4, '展开更多后 4 行');
    const momRow = page.locator('[data-testid="mbti-profile-row"]', { hasText: '妈妈' });
    assert.equal(await momRow.count(), 1);
    await momRow.locator('[data-testid="mbti-profile"]').click();
    await page.waitForTimeout(150);
    assert.equal((await api(page, 'list_profiles')).activeId !== 'p_me', true, '可选中折叠区档案');
    assert.deepEqual(errors, []);
    if (vp.width === 390 && vp.isMobile) await page.screenshot({ path: path.join(OUT_DIR, 'cover-fold-more-390.png') });
    await ctx.close();
  }
  pass('cover viewport gate: 390×844/480×900 (default/resume/4profiles-resume) scrollHeight<=vh+1, scrollWidth<=vw+1, mbti-start in view; about/disclaimer folded by default; 更多档案 folds extra profiles and stays selectable');
}

/* ================= 12) skip_deep / 深挖中途续答 / 宿主延迟注入 ================= */
{
  // 12.1 深挖准备阶段点击「不等了」→ skipped 结果
  const { ctx, page, errors } = await newPage({ chatMode: 'timeout' });
  await api(page, 'start_test');
  for (let i = 0; i < 112; i += 1) {
    const pr = await getProgress(page);
    if (pr.phase === 'preparing') break;
    if (!pr.current) break;
    const res = await api(page, 'answer', { index: pr.current.index, value: [3, 4, 2][i % 3] });
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  await page.waitForSelector('[data-testid="mbti-preparing"]', { timeout: 3000 });
  await page.locator('[data-testid="mbti-skip-deep"]').click();
  await page.waitForSelector('[data-testid="mbti-type"]', { timeout: 3000 });
  const r = await getResult(page);
  assert.equal(r.ok, true);
  assert.equal(r.result.deep.source, 'skipped'); assert.equal(r.result.deep.count, 0);
  assert.ok((await page.locator('[data-testid="mbti-deep-info"]').innerText()).includes('跳过'));
  // skipped 后仍可重新测试（正常封面/开测）
  await page.locator('[data-testid="mbti-restart"]').click();
  await page.waitForSelector('[data-testid="mbti-start"]');
  assert.deepEqual(errors, []);
  pass('skip_deep: 准备屏「不等了」→ skipped result (deep count 0), restart works');
  await ctx.close();
}
{
  // 12.2 深挖题中途 reload → 续答回到深挖第 3 题（第 115/122），10 道深挖题与答案保留
  const { ctx, page, errors } = await newPage({ chatMode: 'none' });
  await api(page, 'start_test');
  for (let i = 0; i < 112; i += 1) {
    const pr = await getProgress(page);
    if (pr.phase === 'preparing') break;
    if (!pr.current) break;
    const res = await api(page, 'answer', { index: pr.current.index, value: [3, 4, 2][i % 3] });
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  await page.waitForSelector('[data-testid="mbti-question"]', { timeout: 6000 });
  await api(page, 'answer', { index: 112, value: 4 });
  await api(page, 'answer', { index: 113, value: 2 });
  const before = await getProgress(page);
  assert.equal(before.index, 114); assert.equal(before.deep.count, 10);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('[data-testid="mbti-continue"]'); 
  const hint = await page.locator('[data-testid="mbti-resume-hint"]').innerText();
  assert.ok(hint.includes('第 115 题'), 'resume deep hint: ' + hint);
  assert.ok(hint.includes('114/122'), 'answered count includes deep: ' + hint);
  await page.locator('[data-testid="mbti-continue"]').click();
  await page.waitForSelector('[data-testid="mbti-question"]');
  const after = await getProgress(page);
  assert.equal(after.index, 114);
  assert.equal(after.deep.items.length, 10);
  assert.equal(after.current.id, before.deep.items[2].id, 'resumes at same deep question');
  assert.equal(await page.locator('[data-testid="mbti-progress"]').getAttribute('aria-valuemax'), '122');
  assert.equal(await page.locator('[data-testid="mbti-progress"]').getAttribute('aria-valuenow'), '115');
  assert.equal(await page.locator('[data-testid="mbti-scene-chip"]').innerText(), '深挖题 · 追加');
  assert.deepEqual(errors, []);
  pass('mid-deep resume: 112 base + 2 deep answered → reload → 第 115 题 / 114/122, 10 deep items restored, scene chip 深挖题 · 追加');
  await ctx.close();
}
{
  // 12.3 宿主存储延迟注入（先无宿主 → 内存回退提示；宿主出现且用户未操作 → 重读已有档案/进度）
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const key = '__late_store__';
    const d = {
      'mbti:profiles:v1': { version: 1, activeId: 'p_me', profiles: [{ id: 'p_me', name: '预处理', createdAt: 1 }] },
      'mbti:progress:v1:p_me': { version: 1, profileId: 'p_me', index: 5, answers: { s01: 2, s02: 3, s03: 4, s04: 1, s05: 5 }, deep: [], deepStatus: 'idle', deepSource: '', deepDims: [], startedAt: 1, updatedAt: 2 },
    };
    sessionStorage.setItem(key, JSON.stringify(d));
    setTimeout(() => {
      const read = () => JSON.parse(sessionStorage.getItem(key) || '{}');
      const write = (x) => sessionStorage.setItem(key, JSON.stringify(x));
      window.FDE2E_HOST = { storage: {
        async get(k) { const x = read(); return k in x ? x[k] : null; },
        async set(k, v) { const x = read(); x[k] = v; write(x); return true; },
        async delete(k) { const x = read(); delete x[k]; write(x); return true; },
        async keys() { return Object.keys(read()); },
        async clear() { write({}); return true; },
      } };
    }, 300);
  });
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForSelector('[data-testid="mbti-start"]');
  assert.equal(await page.locator('[data-testid="mbti-storage-notice"]').count(), 1, 'initial: no host → notice');
  await page.waitForTimeout(800);
  assert.equal(await page.locator('[data-testid="mbti-continue"]').count(), 1, 'delayed host: existing progress loaded');
  assert.equal(await page.locator('[data-testid="mbti-storage-notice"]').count(), 0, 'notice cleared after host appears');
  assert.equal(await page.locator('[data-testid="mbti-profile-row"] .profile-name').first().innerText(), '预处理');
  assert.ok((await page.locator('[data-testid="mbti-resume-hint"]').innerText()).includes('第 6 题'));
  assert.deepEqual(errors, []);
  pass('delayed FDE2E_HOST injection: initial memory notice → host appears within 250ms poll → reloads profiles/progress (预处理, 继续第 6 题) + notice cleared');
  await ctx.close();
}

/* ================= 13) 耗时自检：122 题（112 base + 10 deep）全答耗时 ================= */
{
  const { ctx, page } = await newPage();
  await api(page, 'start_test');
  const t0 = Date.now();
  const n = await answerAll(page, (q, i) => [3, 4, 2][i % 3]);
  const elapsed = Date.now() - t0;
  assert.ok(n >= 122, 'full run answered ' + n);
  const st = await page.evaluate(() => window.FDE2E_APP.getState());
  assert.equal(st.finished, true);
  assert.equal(st.total, 122);
  pass('full-run timing: ' + n + ' questions (' + st.total + ' with deep) answered via FDE2E_APP in ' + elapsed + 'ms');
  await ctx.close();
}

await browser.close();
console.log('\nALL PASS (' + lines.length + ' PASS lines)');
console.log('evidence:', OUT_DIR);
