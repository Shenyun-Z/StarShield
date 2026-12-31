// 「清除全部进度」后的界面层复位（v1.24 / M31）
// 复现：clearAllProgress 清了存档并把模式/关卡归零，但界面层的「进行中」状态没复位：
//   · UI.selProp 仍指着上一局选的道具槽；
//   · UI.selStarType / UI.selStarSpec 仍停在黑洞 / 巨型专精，星体栏与专精高亮也不同步；
//   · 音效模块的内存开关（audio.enabled）不随存档清除复位 —— LS_KEYS 虽含 starshield_audio，
//     但内存里的 enabled=false 不受影响，清完进度后音效仍是关的（刷新页面才恢复）。
// 本套件钉死 doClearProgress 之后：选择态 / 高亮 / 参数预览 / 音效开关 / localStorage 全部回到默认。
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
function stubEl(id) {
  const classes = classSets[id] || (classSets[id] = {});
  return {
    id: id || '', textContent: '', innerHTML: '', value: '', style: {}, dataset: {}, disabled: false,
    width: 1280, height: 720,
    classList: {
      add(c) { classes[c] = true; },
      remove(c) { delete classes[c]; },
      contains(c) { return !!classes[c]; },
    },
    appendChild() {}, addEventListener() {}, remove() {},
    getContext: () => ctx2d(), querySelectorAll: () => [], querySelector: () => null,
  };
}
const elCache = {};
function getEl(id) { return elCache[id] || (elCache[id] = stubEl(id)); }
// 星体档位按钮（.star-opt）与模式卡片（.mode-card），均带 dataset
const STAR_KEYS = ['small', 'mid', 'large', 'star', 'blackhole'];
const starOpts = STAR_KEYS.map(k => { const el = getEl('star-' + k); el.dataset.star = k; return el; });
const modeCards = ['campaign', 'challenge', 'daily', 'endless', 'survival'].map(m => {
  const el = getEl('mode-' + m); el.dataset.mode = m; return el;
});

const sandbox = {
  Math, Map, Set, console, JSON, Array, Object, String, Number, Boolean,
  isNaN, parseInt, parseFloat, Infinity, NaN,
  performance: { now: () => Date.now() },
  window: { innerWidth: 1280, innerHeight: 720, addEventListener() {} },
  document: {
    readyState: 'loading',
    getElementById: (id) => getEl(id),
    querySelectorAll: (sel) => {
      if (sel === '.star-opt') return starOpts;
      if (sel === '.mode-card') return modeCards;
      return [];
    },
    querySelector: () => null, addEventListener() {}, createElement: () => stubEl('tmp'),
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
load('js/levels-campaign.js');
sandbox.localStorage.setItem('starshield_campaign_unlocked', '12');
sandbox.localStorage.setItem('starshield_stars', '{"0":3,"1":3}');
sandbox.localStorage.setItem('starshield_audio', 'off');     // 上一局用户关了音效（须在 audio.js 加载前落盘）
load('js/audio.js');
load('js/render.js');
loadFiles(load, GAME_FILES);
sandbox.physics = sandbox.window.physics;
sandbox.predictor = sandbox.window.predictor;
sandbox.audio = sandbox.window.audio;
sandbox.render = sandbox.window.render;
sandbox.game = sandbox.window.game;
load('js/ui/hud.js');

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra != null ? ' (' + extra + ')' : '')); ok = false; }
  else console.log('PASS: ' + name);
}
const game = sandbox.game;
const UI = sandbox.window.SSUI;
const audio = sandbox.window.audio;
const SS = sandbox.window.SS;

// menu.js 未加载：给 doClearProgress 依赖的菜单重绘回调挂桩并计数
const calls = { renderCards: 0, renderHint: 0, refreshBest: 0, flashes: [] };
UI.renderLevelCards = function () { calls.renderCards++; };
UI.renderCtaHint = function () { calls.renderHint++; };
sandbox.window.__refreshMenuBest = function () { calls.refreshBest++; };
UI.flashMessage = function (m) { calls.flashes.push(String(m)); };

// 前置：模块加载时读过 starshield_audio='off' → 内存里音频为关
assert('前置：模块加载后 audio.isEnabled() 为 false（localStorage 中为 off）',
  audio.isEnabled() === false && sandbox.localStorage.getItem('starshield_audio') === 'off');
assert('前置：LS_KEYS 含 starshield_audio（清进度会删键，但内存开关不会自己复位）',
  SS.LS_KEYS.indexOf('starshield_audio') >= 0);

/* ============ 1. clearPref 本身的行为 ============ */
console.log('--- 1. audio.clearPref ---');
{
  audio.setEnabled(false);
  assert('setEnabled(false) 落盘 off 且内存为关',
    audio.isEnabled() === false && sandbox.localStorage.getItem('starshield_audio') === 'off');
  audio.clearPref();
  assert('clearPref：内存开关复位为开', audio.isEnabled() === true);
  assert('clearPref：存档键被删除（而非写回 on）', sandbox.localStorage.getItem('starshield_audio') === null);
  // 幂等：重复调用不抛、结果一致
  audio.clearPref();
  assert('clearPref 幂等：再调一次仍为开且键不存在',
    audio.isEnabled() === true && sandbox.localStorage.getItem('starshield_audio') === null);
}

/* ============ 2. doClearProgress 全链路复位 ============ */
console.log('--- 2. doClearProgress 复位界面层状态 ---');
{
  game.startGame({ mode: 'campaign', levelIndex: 0 });
  // 模拟玩家在局内的选择：道具选中、档位停在黑洞、专精切到巨型、音效关闭
  UI.selMode = 'campaign';
  UI.selLevelIndex = 7;
  UI.selProp = 'stasis';
  UI.selStarType = 'blackhole';
  UI.selStarSpec = 'giant';
  // 初始高亮跟着玩家的选择（模拟此前 bindStarBar 产生的 DOM 态）
  starOpts.forEach(el => {
    if (el.dataset.star === 'blackhole') el.classList.add('selected'); else el.classList.remove('selected');
  });
  getEl('spec-giant').classList.add('selected');
  getEl('spec-gravity').classList.remove('selected');
  audio.setEnabled(false);
  assert('前置：状态已置为 黑洞 / 巨型 / 道具 stasis / 音效关',
    UI.selProp === 'stasis' && UI.selStarType === 'blackhole' && UI.selStarSpec === 'giant'
    && audio.isEnabled() === false);

  UI.doClearProgress();

  assert('道具选中态复位为 null', UI.selProp === null, String(UI.selProp));
  assert('星体档位复位为 large、专精复位为 gravity',
    UI.selStarType === 'large' && UI.selStarSpec === 'gravity',
    UI.selStarType + '/' + UI.selStarSpec);
  assert('模式/关卡复位为生存模式第 0 关',
    UI.selMode === 'survival' && UI.selLevelIndex === 0, UI.selMode + ':' + UI.selLevelIndex);

  // 高亮：只有 large 档带 selected；专精只有 gravity 带 selected
  const selStars = starOpts.filter(el => el.classList.contains('selected')).map(el => el.dataset.star);
  assert('星体栏高亮只剩 large（黑洞高亮已摘除）',
    selStars.length === 1 && selStars[0] === 'large', JSON.stringify(selStars));
  assert('专精高亮：gravity 选中、giant 摘除',
    getEl('spec-gravity').classList.contains('selected') && !getEl('spec-giant').classList.contains('selected'));
  assert('专精参数预览按默认（引力型 · large）重画（大行星 · 质量 300 · 300 星能）',
    getEl('specPreview').textContent === '大行星 · 质量 300 · 半径 17 · 300 星能',
    getEl('specPreview').textContent);
  const largeCost = String(game.getStarDef('large', 'gravity').cost);
  assert('星体栏价格标签按默认专精刷新（large = ' + largeCost + '）',
    getEl('starCost-large').textContent === largeCost, getEl('starCost-large').textContent);

  // 模式卡片高亮：只剩 survival
  const selModes = modeCards.filter(el => el.classList.contains('selected')).map(el => el.dataset.mode);
  assert('模式卡片高亮只剩 survival', selModes.length === 1 && selModes[0] === 'survival', JSON.stringify(selModes));

  // 音效：内存复位为开，localStorage 无残留键
  assert('音效内存开关复位为开', audio.isEnabled() === true);
  assert('starshield_audio 存档键不存在（不写回 on）',
    sandbox.localStorage.getItem('starshield_audio') === null);
  assert('其它进制存档键已清除（campaign_unlocked / stars）',
    sandbox.localStorage.getItem('starshield_campaign_unlocked') === null
    && sandbox.localStorage.getItem('starshield_stars') === null);

  // 菜单刷新回调与提示
  // refreshBest 会被 backToMenu（回菜单刷新最佳）与 doClearProgress 各调用一次 → ≥ 1
  assert('菜单重绘回调已调用（关卡列表 / CTA 提示各 1 次、最佳记录至少 1 次）',
    calls.renderCards === 1 && calls.renderHint === 1 && calls.refreshBest >= 1,
    JSON.stringify(calls));
  assert('给出「进度已清除」轻提示', calls.flashes.length === 1 && calls.flashes[0] === '进度已清除',
    JSON.stringify(calls.flashes));
}

/* ============ 3. 边界：没有 clearPref 的环境不抛异常 ============ */
console.log('--- 3. 边界守卫 ---');
{
  audio.setEnabled(false);
  const saved = audio.clearPref;
  audio.clearPref = undefined;               // 模拟旧版 audio 模块（无 clearPref）
  let threw = false;
  try { UI.doClearProgress(); } catch (e) { threw = true; console.error(e); }
  audio.clearPref = saved;
  assert('audio 无 clearPref 时 doClearProgress 不抛异常（兼容旧模块）', threw === false);
  assert('界面层复位不依赖 clearPref（档位/专精/道具仍已复位）',
    UI.selStarType === 'large' && UI.selStarSpec === 'gravity' && UI.selProp === null);
}

console.log(ok ? '\n=== 清除进度复位全部通过 ===' : '\n=== 清除进度复位存在失败 ===');
process.exit(ok ? 0 : 1);
