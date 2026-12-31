// 「禁减速」修饰符的三处收口（v1.24 / M29）
// 背景：『禁黑洞 / 禁回收升级』在 v1.23 已做到按钮真正 disabled + 显示原因；
// 同族的「禁减速（noSlow）」还剩三处漏网，本套件逐一钉死：
//   1) 规则层：清空一波返还 3 秒额度时没有排除 noSlow —— 开局清零的额度被逐波悄悄加回来；
//   2) 界面层：syncControlButtons 从不设置 slowBtn.disabled，也不按禁用态摘除 low / exhausted 类，
//      导致 0→3 秒（3/15 = 0.2 ≤ 0.25）时按钮挂上「额度告急」琥珀类；且文字与高亮各自为政；
//   3) 交互层：bindControls 的 slowBtn 点击没看 disabled，禁用态点下去仍会调 toggleSlowMotion 并弹提示。
const fs = require('fs');
const { GAME_FILES, loadFiles } = require('./helpers/sandbox');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');

function ctx2d() {
  const grad = { addColorStop() {} };
  const noop = () => {};
  return new Proxy({
    createRadialGradient: () => grad, createLinearGradient: () => grad,
    measureText: () => ({ width: 0 }), canvas: { width: 1280, height: 720 },
  }, { get: (t, k) => (Object.prototype.hasOwnProperty.call(t, k) ? t[k] : noop) });
}
const classSets = {};
const listeners = {};      // id → { event: [handler...] }
const flashes = [];
function stubEl(id) {
  const classes = classSets[id] || (classSets[id] = {});
  return {
    id: id || '', textContent: '', innerHTML: '', style: {}, dataset: {}, disabled: false,
    width: 1280, height: 720,
    classList: {
      add(c) { classes[c] = true; },
      remove(c) { delete classes[c]; },
      contains(c) { return !!classes[c]; },
      toggle(c, on) { if (on) classes[c] = true; else delete classes[c]; },
    },
    appendChild() {}, remove() {},
    addEventListener(ev, fn) {
      (listeners[id] = listeners[id] || {});
      (listeners[id][ev] = listeners[id][ev] || []).push(fn);
    },
    getContext: () => ctx2d(), querySelectorAll: () => [], querySelector: () => null,
  };
}
const elCache = {};
const sandbox = {
  Math, Map, Set, console, JSON, Array, Object, String, Number, Boolean,
  isNaN, parseInt, parseFloat, Infinity, NaN,
  performance: { now: () => Date.now() },
  window: { innerWidth: 1280, innerHeight: 720, addEventListener() {} },
  document: {
    readyState: 'loading',
    getElementById: (id) => (elCache[id] || (elCache[id] = stubEl(id))),
    querySelectorAll: () => [], querySelector: () => null,
    addEventListener() {}, createElement: () => stubEl('tmp'),
  },
  localStorage: {
    _d: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null; },
    setItem(k, v) { this._d[k] = String(v); },
    removeItem(k) { delete this._d[k]; },
  },
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  requestAnimationFrame: () => 0,
};
sandbox.global = sandbox;
vm.createContext(sandbox);
function load(f) { vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), sandbox, { filename: f }); }
load('js/physics.js'); load('js/predictor.js'); load('js/predictorRenderer.js');
load('js/audio.js'); load('js/levels-campaign.js');
sandbox.localStorage.setItem('starshield_campaign_unlocked', '40');
load('js/render.js');
loadFiles(load, GAME_FILES);
sandbox.physics = sandbox.window.physics;
sandbox.predictor = sandbox.window.predictor;
sandbox.audio = sandbox.window.audio;
sandbox.render = sandbox.window.render;
sandbox.game = sandbox.window.game;
load('js/ui/hud.js');                     // 只加载 HUD（不加载 input.js，避免自启主循环）

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra != null ? ' (' + extra + ')' : '')); ok = false; }
  else console.log('PASS: ' + name);
}
const game = sandbox.game;
const UI = sandbox.window.SSUI;
UI.flashMessage = function (m) { flashes.push(String(m)); };
const DT = 1 / 60;

function fresh(mods) {
  game.startGame({ mode: 'survival', levelIndex: 0 });
  const st = game.state;
  st.timeScale = 1;
  if (mods) st.modifiers = mods.slice();
  return st;
}

/* ============ 1. 规则层：清波返还跳过 noSlow ============ */
console.log('--- 1. 清波返还额度 ---');
{
  // 触发一次真实的清波路径：开波 → 队列吐空 → 场上只剩母星 → 下一帧 clearWave
  function clearOneWave(st) {
    st.waveTimer = 0.5;
    game.stepFrame(DT);
    st.waveQueue.length = 0;
    st.bodies.length = 1;
    game.stepFrame(DT);
  }
  const st = fresh(['noSlow']);
  st.timeScale = 1;
  st.slowQuota = 0;                         // 与 setupLevel 对 noSlow 的处理一致（清零）
  clearOneWave(st);
  assert('noSlow 局清空一波：减速额度仍为 0（不再被悄悄加回 3）',
    st.slowQuota === 0, 'quota=' + st.slowQuota);
  const sm = game.slowMotionState();
  assert('noSlow 局 slowMotionState：disabled=true 且 low 判断前置为禁用',
    sm.disabled === true && sm.quota === 0);

  // 连续清 3 波也不能累积
  for (let i = 0; i < 2; i++) clearOneWave(st);
  assert('noSlow 局连续清波后额度仍为 0', st.slowQuota === 0, 'quota=' + st.slowQuota);

  // 对照：无 noSlow 的普通局同样路径应返还 3 秒（返还机制本身未被改坏）
  const st2 = fresh(null);
  st2.slowQuota = 5;
  clearOneWave(st2);
  assert('对照（无 noSlow）：清空一波仍返还 3 秒额度', Math.abs(st2.slowQuota - 8) < 1e-9,
    'quota=' + st2.slowQuota);
}
{
  // 规则层兜底：noSlow 下 toggleSlowMotion 依旧拒绝并给提示（与按钮 disabled 双保险）
  const st = fresh(['noSlow']);
  st.slowQuota = 15;                        // 即使额度被外部写成非 0
  const r = game.toggleSlowMotion();
  assert('noSlow 下 toggleSlowMotion 拒绝：timeScale 保持 1，原因「本关禁用减速」',
    r.ok === false && r.timeScale === 1 && r.reason === '本关禁用减速' && st.timeScale === 1,
    JSON.stringify(r));
  const notice = game.takeNotice();
  assert('被拒绝时给出可读提示「本关禁用时间减速」',
    typeof notice === 'string' && notice.indexOf('禁用时间减速') >= 0, notice);
}

/* ============ 2. 界面层：按钮禁用态与额度类互斥 ============ */
console.log('--- 2. HUD 按钮状态 ---');
const slowBtn = sandbox.document.getElementById('slowBtn');
{
  const st = fresh(['noSlow']);
  st.slowQuota = 0;
  UI.syncControlButtons();
  assert('noSlow：slowBtn.disabled = true', slowBtn.disabled === true);
  assert('noSlow：文案为「时间：禁用（本关无减速）」', slowBtn.textContent === '时间：禁用（本关无减速）',
    slowBtn.textContent);
  assert('noSlow：不挂 low / exhausted 额度类',
    !slowBtn.classList.contains('low') && !slowBtn.classList.contains('exhausted'));

  // 清波（额度仍 0）后再同步：状态不变，无闪烁类
  st.waveTimer = 0.5;
  game.stepFrame(DT);
  st.waveQueue.length = 0;
  st.bodies.length = 1;
  game.stepFrame(DT);
  UI.syncControlButtons();
  assert('noSlow 清波后再次同步：仍禁用、仍无额度类',
    st.slowQuota === 0 && slowBtn.disabled === true && !slowBtn.classList.contains('low'));
}
{
  // 切换到普通局：禁用解除，文案按额度恢复正常
  const st = fresh(null);
  st.slowQuota = 15;
  UI.syncControlButtons();
  assert('普通局：slowBtn.disabled = false 且文案「时间：正常 · 15s」',
    slowBtn.disabled === false && slowBtn.textContent === '时间：正常 · 15s',
    'disabled=' + slowBtn.disabled + ' txt=' + slowBtn.textContent);
  assert('普通局满额：不挂 low / exhausted', !slowBtn.classList.contains('low') && !slowBtn.classList.contains('exhausted'));

  // 减速中：显示一位小数
  st.slowQuota = 13;
  st.timeScale = 0.25;
  UI.syncControlButtons();
  assert('减速中：文案「时间：减速 · 13.0s」', slowBtn.textContent === '时间：减速 · 13.0s', slowBtn.textContent);
  assert('减速中（13/15）：不挂 low / exhausted', !slowBtn.classList.contains('low') && !slowBtn.classList.contains('exhausted'));

  // 低额度（≤25%）：挂 low 琥珀
  st.timeScale = 1;
  st.slowQuota = 3;
  UI.syncControlButtons();
  assert('低额度（3/15）：挂 low 类且不挂 exhausted',
    slowBtn.classList.contains('low') && !slowBtn.classList.contains('exhausted'));
  // 耗尽：挂 exhausted 且摘掉 low
  st.slowQuota = 0;
  UI.syncControlButtons();
  assert('耗尽：文案「时间：正常 · 已耗尽」，挂 exhausted 且摘掉 low',
    slowBtn.textContent === '时间：正常 · 已耗尽' && slowBtn.classList.contains('exhausted')
    && !slowBtn.classList.contains('low'), slowBtn.textContent);
  assert('耗尽但非禁用：disabled 仍为 false', slowBtn.disabled === false);
}
{
  // low 类挂着的情况下进入 noSlow：额度类必须被摘除（防残留）
  const st = fresh(null);
  st.slowQuota = 3;
  UI.syncControlButtons();
  assert('前置：普通局 3/15 已挂 low', slowBtn.classList.contains('low'));
  st.modifiers = ['noSlow'];
  st.slowQuota = 0;
  UI.syncControlButtons();
  assert('切入 noSlow：low 类被摘除、按钮禁用、文案切禁用',
    !slowBtn.classList.contains('low') && slowBtn.disabled === true
    && slowBtn.textContent === '时间：禁用（本关无减速）');
  // 退出 noSlow：恢复
  st.modifiers = [];
  st.slowQuota = 15;
  UI.syncControlButtons();
  assert('退出 noSlow：disabled 解除、文案恢复「时间：正常 · 15s」',
    slowBtn.disabled === false && slowBtn.textContent === '时间：正常 · 15s'
    && !slowBtn.classList.contains('low'));
}

/* ============ 3. 交互层：禁用态点击短路 ============ */
console.log('--- 3. bindControls 点击守卫 ---');
{
  UI.bindControls();
  const clicks = (listeners.slowBtn && listeners.slowBtn.click) || [];
  assert('bindControls 为 slowBtn 注册了 click 处理器', clicks.length >= 1, 'n=' + clicks.length);
  const handler = clicks[clicks.length - 1];

  // 禁用态：点击不调 toggleSlowMotion、不弹 UI 提示、不写 notice
  const st = fresh(['noSlow']);
  st.slowQuota = 0;
  UI.syncControlButtons();
  assert('前置：slowBtn.disabled = true', slowBtn.disabled === true);
  let toggleCalls = 0;
  const origToggle = game.toggleSlowMotion;
  sandbox.toggleSlowMotion = origToggle;
  flashes.length = 0;
  // 通过 game 命名空间计数（hud 里调用的是全局 game.toggleSlowMotion）
  const origGameToggle = sandbox.game.toggleSlowMotion;
  sandbox.game.toggleSlowMotion = function () { toggleCalls++; return origGameToggle.apply(this, arguments); };
  while (game.takeNotice()) {}             // 清掉此前步骤残留的 notice（空时为 ''），只观察本次点击的产出
  handler();
  assert('禁用态点击：不调用规则层 toggleSlowMotion', toggleCalls === 0, 'calls=' + toggleCalls);
  assert('禁用态点击：不弹提示、timeScale 不变', flashes.length === 0 && st.timeScale === 1,
    'flashes=' + JSON.stringify(flashes));
  const afterNotice = game.takeNotice();
  assert('禁用态点击：不产生「本关禁用时间减速」notice', afterNotice === '', JSON.stringify(afterNotice));

  // 可用态：点击正常进入减速（对照，证明守卫没有把按钮点废）
  st.modifiers = [];
  st.slowQuota = 15;
  UI.syncControlButtons();
  assert('前置：普通局 slowBtn.disabled = false', slowBtn.disabled === false);
  handler();
  assert('可用态点击：调用规则层并进入减速（timeScale=0.25）',
    toggleCalls === 1 && st.timeScale === 0.25 && flashes.length === 0,
    'calls=' + toggleCalls + ' ts=' + st.timeScale + ' flashes=' + JSON.stringify(flashes));
  handler();
  assert('再次点击：退回常速（timeScale=1）', toggleCalls === 2 && st.timeScale === 1);
  sandbox.game.toggleSlowMotion = origGameToggle;
}

console.log(ok ? '\n=== 禁减速收口全部通过 ===' : '\n=== 禁减速收口存在失败 ===');
process.exit(ok ? 0 : 1);
