// 菜单里的「本关规则」口径统一（v1.24 / M27）
// 复现并守住两处菜单与实战口径分叉：
//   A. 「开始」按钮下方提示（renderCtaHint）此前直接写 lv.budget —— 挑战 13~40 关、隐藏关
//      「无声围城」、每日挑战挂了「星能减半」后，提示上的星能比关卡卡片和开局实际预算多一倍；
//      现在提示与卡片共用同一份「生效后预算」（round(budget/2) + 简短标注），并与 setupLevel 的
//      state.initialBudget 逐一比对（以规则层为准）。
//   B. 挑战模式的章节标题星数此前读的是闯关星表（starsForLevel）—— 挑战页显示的是闯关星数；
//      现在按当前模式取对应星表（challengeStarsForLevel）。
const fs = require('fs');
const { GAME_FILES, loadFiles } = require('./helpers/sandbox');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');

const classSets = {};
function stubEl(id) {
  const classes = classSets[id] || (classSets[id] = {});
  let html = '';
  const el = {
    id: id || '', textContent: '', style: {}, dataset: {}, disabled: false,
    children: [],
    classList: {
      add(c) { classes[c] = true; },
      remove(c) { delete classes[c]; },
      contains(c) { return !!classes[c]; },
      toggle(c, on) { if (on) classes[c] = true; else delete classes[c]; },
    },
    appendChild(c) { el.children.push(c); return c; },
    addEventListener() {}, remove() {},
    getContext() { return new Proxy({}, { get: () => () => {} }); },
    querySelectorAll: () => [], querySelector: () => null,
    width: 1280, height: 720,
  };
  // innerHTML：普通读写；置空（列表重绘时的 wrap.innerHTML = ''）同时清空子节点表
  Object.defineProperty(el, 'innerHTML', {
    get() { return html; },
    set(v) { html = String(v); if (html === '') el.children.length = 0; },
  });
  return el;
}
const elCache = {};
function getEl(id) { return elCache[id] || (elCache[id] = stubEl(id)); }

const sandbox = {
  Math, Map, Set, console, JSON, Array, Object, String, Number, Boolean, isNaN, parseInt, parseFloat,
  performance: { now: () => Date.now() },
  window: { innerWidth: 1280, innerHeight: 720, addEventListener() {} },
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  requestAnimationFrame: () => 0,
  document: {
    readyState: 'loading',
    getElementById: (id) => getEl(id),
    querySelectorAll: () => [], querySelector: () => null,
    addEventListener() {}, createElement: () => stubEl('tmp'),
  },
  localStorage: {
    _d: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null; },
    setItem(k, v) { this._d[k] = String(v); },
    removeItem(k) { delete this._d[k]; },
  },
};
sandbox.global = sandbox;
vm.createContext(sandbox);

function load(f) { vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), sandbox, { filename: f }); }
load('js/physics.js');
load('js/predictor.js');
load('js/predictorRenderer.js');
load('js/audio.js');
load('js/levels-campaign.js');
sandbox.localStorage.setItem('starshield_campaign_unlocked', '40');
sandbox.localStorage.setItem('starshield_challenge', '{"unlocked":40,"stars":{},"best":{}}');
load('js/render.js');
loadFiles(load, GAME_FILES);
const SS = sandbox.window.SS;
const game = sandbox.window.game;
sandbox.game = game;
sandbox.physics = sandbox.window.physics;
sandbox.audio = sandbox.window.audio;
load('js/ui/menu.js');
const UI = sandbox.window.SSUI;

// 星表种子：闯关 0~33 关满星（102 星 → 能解锁隐藏关 1「无声围城」）；挑战星只给第 1/2 关 3+2=5 星
for (let i = 0; i <= 33; i++) SS.stars[String(i)] = 3;
SS.challenge.stars['0'] = 3;
SS.challenge.stars['1'] = 2;

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra != null ? ' (' + extra + ')' : '')); ok = false; }
  else console.log('PASS: ' + name);
}
function cardOf(idx) {
  const wrap = getEl('levelCards');
  return wrap.children.filter(c => c.dataset && String(c.dataset.idx) === String(idx))[0] || null;
}

/* ============ A. 提示与卡片的星能口径 ============ */
console.log('--- A. 提示 / 卡片 / 开局预算同口径 ---');
{
  // A1. 普通闯关关（第 1 关，无修饰符）：提示保持原样、不带「减半」
  UI.selMode = 'campaign';
  UI.selLevelIndex = 0;
  UI.renderCtaHint();
  UI.renderLevelCards();
  const lv0 = game.CAMPAIGN_LEVELS[0];
  const hint0 = getEl('ctaHint').textContent;
  assert('普通关提示写原始星能且标注「无减半」「无修饰符」',
    hint0.indexOf(lv0.budget + ' 星能') >= 0 && hint0.indexOf('减半') < 0
    && hint0.indexOf('修饰符') < 0, hint0);
  const rv0 = game.startGame({ mode: 'campaign', levelIndex: 0 });
  assert('普通关开局实际预算 = 原始预算', rv0 !== false && game.state.initialBudget === lv0.budget,
    'initial=' + game.state.initialBudget + ' lv=' + lv0.budget);
}

{
  // A2. 挑战第 25 关（idx 24：5 项修饰符，含 halfBudget）：提示必须是减半后的数字
  UI.selMode = 'challenge';
  UI.selLevelIndex = 24;
  UI.renderCtaHint();
  UI.renderLevelCards();
  const lv = SS.REGULAR_LEVELS[24];
  const eff = Math.round(lv.budget * 0.5);
  const hint = getEl('ctaHint').textContent;
  const card = cardOf(24);
  assert('挑战 25 关提示写「生效后星能（减半）」而不是原始预算',
    hint.indexOf(eff + ' 星能（减半）') >= 0 && hint.indexOf(' 5 项修饰符') >= 0
    && hint.indexOf(lv.budget + ' 星能') < 0, 'hint=' + hint + ' (raw=' + lv.budget + ', eff=' + eff + ')');
  assert('同一关的关卡卡片也写同一个减半后数字（两处一致）',
    !!card && card.innerHTML.indexOf('星能 ' + eff + '（减半）') >= 0
    && card.innerHTML.indexOf('星能 ' + lv.budget) < 0, card ? 'card ok?' : 'card missing');
  const rv = game.startGame({ mode: 'challenge', levelIndex: 24 });
  assert('挑战 25 关开局实际预算 = 提示/卡片上的数字（round(budget/2)）',
    rv !== false && game.state.initialBudget === eff, 'initial=' + game.state.initialBudget + ' eff=' + eff);
}

{
  // A3. 挑战 13~18 关（idx 12..17 起挂 halfBudget，但还没有 noBlackhole/noRecycle）：回归同一类分叉
  UI.selMode = 'challenge';
  for (const idx of [12, 17, 18, 39]) {
    UI.selLevelIndex = idx;
    UI.renderCtaHint();
    const lv = SS.REGULAR_LEVELS[idx];
    const eff = Math.round(lv.budget * 0.5);
    const hint = getEl('ctaHint').textContent;
    const rv = game.startGame({ mode: 'challenge', levelIndex: idx });
    assert('挑战 idx ' + idx + '：提示星能与开局预算一致（' + eff + '）',
      hint.indexOf(eff + ' 星能（减半）') >= 0 && rv !== false && game.state.initialBudget === eff,
      hint + ' | initial=' + game.state.initialBudget);
  }
}

{
  // A4. 隐藏关「无声围城」（idx 40，modifiers: noProps + halfBudget）：提示同样按减半口径
  UI.selMode = 'campaign';
  UI.selLevelIndex = 40;
  UI.renderCtaHint();
  UI.renderLevelCards();
  const lv = game.CAMPAIGN_LEVELS[40];
  const eff = Math.round(lv.budget * 0.5);
  const hint = getEl('ctaHint').textContent;
  const card = cardOf(40);
  assert('隐藏关「无声围城」提示写减半后星能并列出 2 项修饰符',
    hint.indexOf(eff + ' 星能（减半）') >= 0 && hint.indexOf(' 2 项修饰符') >= 0
    && hint.indexOf(lv.budget + ' 星能') < 0, 'hint=' + hint + ' (raw=' + lv.budget + ', eff=' + eff + ')');
  assert('隐藏关卡片与提示同一数字（减半）',
    !!card && card.innerHTML.indexOf('星能 ' + eff + '（减半）') >= 0);
  const rv = game.startGame({ mode: 'campaign', levelIndex: 40 });
  assert('隐藏关开局实际预算 = 提示/卡片上的数字', rv !== false && game.state.initialBudget === eff,
    'initial=' + game.state.initialBudget + ' eff=' + eff);
}

{
  // A5. 隐藏关「双倍绝境」（idx 41，fastThreats + noBlackhole + noRecycle，无 halfBudget）：不得写成减半
  UI.selMode = 'campaign';
  UI.selLevelIndex = 41;
  UI.renderCtaHint();
  const lv = game.CAMPAIGN_LEVELS[41];
  // 该隐藏关解锁条件是「常规关额外任务 40/40」，此处补齐以让开局校验能真的跑到（与文案口径无关）
  for (let i = 0; i < 40; i++) SS.tasksDone['campaign:' + i] = true;
  const hint = getEl('ctaHint').textContent;
  const rv = game.startGame({ mode: 'campaign', levelIndex: 41 });
  assert('隐藏关「双倍绝境」提示写原始星能（无减半）+ 3 项修饰符',
    hint.indexOf(lv.budget + ' 星能') >= 0 && hint.indexOf('减半') < 0
    && hint.indexOf(' 3 项修饰符') >= 0 && rv !== false && game.state.initialBudget === lv.budget,
    hint + ' | initial=' + game.state.initialBudget);
}

/* ============ B. 挑战章节标题的星数取自挑战星表 ============ */
console.log('--- B. 挑战章节星数 ---');
{
  UI.selMode = 'challenge';
  UI.selLevelIndex = 0;
  UI.renderLevelCards();
  const wrap = getEl('levelCards');
  const heads = wrap.children.filter(c => (c.className || '').indexOf('chapter-head') >= 0);
  assert('挑战关卡列表仍按章分组（4 个章节头）', heads.length === 4, 'n=' + heads.length);
  assert('第一章章节头显示挑战星数（3+2=5 / 30），不是闯关星数（30 / 30）',
    heads[0] && heads[0].innerHTML.indexOf('★ 5/30') >= 0 && heads[0].innerHTML.indexOf('★ 30/30') < 0,
    heads[0] ? heads[0].innerHTML : 'missing');
  assert('第四章章节头（无章节星 → 0 / 30）—— 挑战星表未覆盖第四章',
    heads[3] && heads[3].innerHTML.indexOf('★ 0/30') >= 0, heads[3] ? heads[3].innerHTML : 'missing');

  // 对照组：闯关模式同一章仍按闯关星表（0~9 关满星 = 30 / 30）
  UI.selMode = 'campaign';
  UI.selLevelIndex = 0;
  UI.renderLevelCards();
  const heads2 = wrap.children.filter(c => (c.className || '').indexOf('chapter-head') >= 0);
  assert('闯关模式第一章仍显示闯关星数（30 / 30），挑战页修复未影响闯关页',
    heads2[0] && heads2[0].innerHTML.indexOf('★ 30/30') >= 0,
    heads2[0] ? heads2[0].innerHTML : 'missing');
}

{
  // B2. 每日挑战的提示不带星能（避免在无星能语义的模式里出现星能口径）
  UI.selMode = 'daily';
  UI.selLevelIndex = 0;
  UI.renderCtaHint();
  const hint = getEl('ctaHint').textContent;
  assert('每日挑战提示仍写当日进度（未引入星能口径）',
    hint.indexOf('今日') >= 0 && hint.indexOf('星能') < 0, hint);
}

/* ============ C. 每日挑战：关卡自带修饰符也要上卡片 + 生效星能 ============ */
console.log('--- C. 每日挑战卡片口径 ---');
{
  // 找到一天带「星能减半」的每日关卡（makeDailyChallenge 由日期键确定性生成，此处只是挑一天）
  let dailyHalf = null, dailyOther = null;
  for (let d = 20260101; d < 20260200; d++) {
    const dl = sandbox.window.makeDailyChallenge(String(d));
    if (!dailyHalf && dl.modifiers.indexOf('halfBudget') >= 0) dailyHalf = dl;
    if (!dailyOther && dl.modifiers.indexOf('halfBudget') < 0 && dl.modifiers.length >= 1) dailyOther = dl;
    if (dailyHalf && dailyOther) break;
  }
  assert('前置：在 2026-01 的每日关卡里能找到带「星能减半」的一天', !!dailyHalf,
    dailyHalf ? JSON.stringify(dailyHalf.modifiers) : 'none');
  assert('前置：也能找到不带「星能减半」但带其它修饰符的一天', !!dailyOther,
    dailyOther ? JSON.stringify(dailyOther.modifiers) : 'none');

  const origGetDaily = SS.getDailyLevel;
  const origDailyState = game.getDailyState;

  // C1. 星能减半日：卡片数字 = round(budget/2) 且带（减半）+ 修饰符标签；开局预算一致
  SS.getDailyLevel = () => dailyHalf;
  game.getDailyState = () => ({ key: 'test', cleared: false, bestScore: 0, bestWave: 0 });
  UI.selMode = 'daily';
  UI.selLevelIndex = 0;
  UI.renderLevelCards();
  UI.renderCtaHint();
  const card = cardOf(0);
  const eff = Math.round(dailyHalf.budget * 0.5);
  assert('每日挑战（减半日）：卡片星能写生效后数字并注明（减半）',
    !!card && card.innerHTML.indexOf('星能 ' + eff + '（减半）') >= 0
    && card.innerHTML.indexOf('星能 ' + dailyHalf.budget + '（') < 0,
    card ? card.innerHTML.replace(/<[^>]+>/g, ' ').slice(0, 200) : 'card missing');
  assert('每日挑战（减半日）：卡片列出本日修饰符（lc-mods 存在）',
    !!card && card.innerHTML.indexOf('lc-mods') >= 0 && card.innerHTML.indexOf('星能减半') >= 0,
    card ? card.innerHTML.slice(0, 300) : 'missing');
  const rv = game.startGame({ mode: 'daily', levelIndex: 0 });
  assert('每日挑战（减半日）：开局初始星能 = 卡片上的减半数字',
    rv !== false && game.state.initialBudget === eff && game.state.modifiers.indexOf('halfBudget') >= 0,
    'initial=' + game.state.initialBudget + ' eff=' + eff);

  // C2. 非减半日：卡片写原始预算（无「减半」字样），但修饰符标签仍完整列出
  SS.getDailyLevel = () => dailyOther;
  UI.selMode = 'daily';
  UI.selLevelIndex = 0;
  UI.renderLevelCards();
  const card2 = cardOf(0);
  assert('每日挑战（非减半日）：卡片写原始星能、不出现「减半」字样',
    !!card2 && card2.innerHTML.indexOf('星能 ' + dailyOther.budget) >= 0
    && card2.innerHTML.indexOf('（减半）') < 0,
    card2 ? card2.innerHTML.replace(/<[^>]+>/g, ' ').slice(0, 200) : 'missing');
  assert('每日挑战（非减半日）：修饰符标签数量 = 本日修饰符条数',
    !!card2 && (card2.innerHTML.match(/class="mod-chip"/g) || []).length === dailyOther.modifiers.length,
    card2 ? (card2.innerHTML.match(/class="mod-chip"/g) || []).length + ' vs ' + dailyOther.modifiers.length : 'missing');
  const rv2 = game.startGame({ mode: 'daily', levelIndex: 0 });
  assert('每日挑战（非减半日）：开局初始星能 = 卡片上的原始数字',
    rv2 !== false && game.state.initialBudget === dailyOther.budget,
    'initial=' + game.state.initialBudget + ' raw=' + dailyOther.budget);

  SS.getDailyLevel = origGetDaily;
  game.getDailyState = origDailyState;
}

console.log(ok ? '\n=== 菜单规则口径校验全部通过 ===' : '\n=== 菜单规则口径校验存在失败 ===');
process.exit(ok ? 0 : 1);
