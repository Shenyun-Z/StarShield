// 威胁结算口径测试（M17）：分裂彗星只在"物理接触式清除"时裂开。
//   背景：registerClear 原先无条件调用 maybeSplitThreat，于是两条非接触路径也会造出子体：
//   1) 出界飞离(flee)：母体已飞出战场，2 个子体生在屏幕外、下一帧再飞离 →
//      同一个威胁被结算 3 次（14 + 5 + 5 分），并带一条屏外爆裂特效。
//   2) 超时收编(timeout)：sweepRemainingThreats 逆序遍历 state.bodies，新建子体落在
//      已越过的下标上 → 子体存活、本波无法结算、waveElapsed 归零 → 反软锁被续上；
//      若这是最后一波，则本关永远打不通（只能再等 40s，且重复得分）。
//   规则统一为"接触才裂"：clash（撞毁）/ blackhole（吞噬）裂，flee / timeout 不裂；
//   撞母星本就不走 registerClear（见 flow.js 调用点），保持不裂。
const fs = require('fs');
const { GAME_FILES, loadFiles } = require('./helpers/sandbox');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');

function ctx2d() {
  const grad = { addColorStop() {} };
  const noop = () => {};
  return new Proxy({
    createRadialGradient: () => grad,
    createLinearGradient: () => grad,
    measureText: () => ({ width: 0 }),
    canvas: { width: 1280, height: 720 },
  }, { get: (t, k) => (Object.prototype.hasOwnProperty.call(t, k) ? t[k] : noop) });
}
function stubEl() {
  return {
    textContent: '', innerHTML: '', style: {}, dataset: {}, disabled: false,
    width: 1280, height: 720,
    classList: { add() {}, remove() {}, contains() { return false; } },
    appendChild() {}, addEventListener() {}, remove() {},
    getContext: () => ctx2d(),
    querySelectorAll: () => [], querySelector: () => null,
  };
}
const elCache = {};
const sandbox = {
  Math, Map, Set, console, JSON, Array, Object, String, Number, Boolean,
  isNaN, parseInt, parseFloat, Infinity, NaN,
  performance: { now: () => Date.now() },
  window: { innerWidth: 1280, innerHeight: 720, addEventListener() {} },
  document: {
    readyState: 'complete',
    getElementById: (id) => (elCache[id] || (elCache[id] = stubEl())),
    querySelectorAll: () => [], querySelector: () => null,
    addEventListener() {}, createElement: () => stubEl(),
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
const load = (f) => vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), sandbox, { filename: f });
load('js/physics.js'); load('js/predictor.js'); load('js/predictorRenderer.js');
load('js/audio.js'); load('js/render.js'); load('js/levels-campaign.js');
sandbox.localStorage.setItem('starshield_campaign_unlocked', '30');
loadFiles(load, GAME_FILES);
sandbox.physics = sandbox.window.physics;
sandbox.predictor = sandbox.window.predictor;
sandbox.audio = sandbox.window.audio;
sandbox.render = sandbox.window.render;
sandbox.game = sandbox.window.game;

const game = sandbox.game;
const physics = sandbox.window.physics;
const SS = sandbox.window.SS;
const DT = 1 / 60;
const WAVE_TIMEOUT = sandbox.window.SS.WAVE_TIMEOUT;

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra != null ? ' (' + extra + ')' : '')); ok = false; }
  else console.log('PASS: ' + name);
}
function freshCampaign(idx) {
  // 闯关模式的 startGame 受解锁进度门控：关卡未解锁时会被拒绝（state 保持上一局），
  // 因此进入受控场景前统一把解锁上限拉满；只有"通关解锁"用例才显式回落。
  SS.campaignUnlocked = 30;
  game.startGame({ mode: 'campaign', levelIndex: idx });
  const st = game.state;
  st.timeScale = 1;
  return st;
}
function clearToPlanet(st) {
  st.bodies = st.bodies.filter((b) => b.type === 'planet');
  return st.bodies[0];
}
const threats = (st) => st.bodies.filter((b) => physics.isThreat(b));
const splitChildren = (st) => st.bodies.filter((b) => b.type === 'splitChild');
function stuckSplitter(planet, dx, dy) {
  return { type: 'splitter', mass: 40, radius: 12,
    x: planet.x + dx, y: planet.y + dy, vx: 0, vy: 0, splitDepth: 0 };
}

/* ============ 1. 超时收编：必须彻底清场（不得裂出子体） ============ */
console.log('--- 1. 超时收编彻底清场 ---');
{
  const st = freshCampaign(10);
  const planet = clearToPlanet(st);
  st.bodies.push(stuckSplitter(planet, 300, 250));
  st.waveActive = true; st.waveQueue = []; st.waveElapsed = WAVE_TIMEOUT;
  const cleared0 = st.asteroidsCleared;
  const score0 = st.scoreIntercept;
  const budget0 = st.budget;
  game.stepFrame(DT);
  assert('超时收编后场上无任何威胁（含分裂子体）', threats(st).length === 0,
    'threats=' + threats(st).map((b) => b.type).join(','));
  assert('超时收编不产生子体', splitChildren(st).length === 0, 'n=' + splitChildren(st).length);
  // v1.20：收编不计分、不计拦截、不返还星能（封堵"无操作也能得分"）
  assert('超时收编不计拦截清除', st.asteroidsCleared === cleared0,
    'delta=' + (st.asteroidsCleared - cleared0));
  assert('超时收编不给拦截分', st.scoreIntercept === score0,
    'delta=' + (st.scoreIntercept - score0));
  assert('超时收编不返还星能（闯关模式）', st.budget === budget0,
    'delta=' + (st.budget - budget0));
  assert('本波真实结算（waveActive=false）', st.waveActive === false);
}

/* ============ 1b. 挂机不给分：连续多波超时收编，收益必须恒为 0 ============ */
console.log('--- 1b. 挂机无收益 ---');
{
  const st = freshCampaign(10);
  const planet = clearToPlanet(st);
  const cleared0 = st.asteroidsCleared, score0 = st.scoreIntercept, budget0 = st.budget;
  let total = 0;
  for (let round = 0; round < 3; round++) {
    st.bodies.push(stuckSplitter(planet, 280 + round * 10, 240));
    st.waveActive = true; st.waveQueue = []; st.waveElapsed = WAVE_TIMEOUT;
    game.stepFrame(DT);
    total++;
  }
  assert('三轮收编后拦截数不变', st.asteroidsCleared === cleared0,
    'delta=' + (st.asteroidsCleared - cleared0));
  assert('三轮收编后拦截分不变', st.scoreIntercept === score0,
    'delta=' + (st.scoreIntercept - score0));
  assert('三轮收编后星能不变', st.budget === budget0, 'delta=' + (st.budget - budget0));
  assert('每轮都被真正清场（不堆积）', threats(st).length === 0, 'n=' + threats(st).length);
}

/* ============ 2. 超时收编：末波必须能通关（不被子体续命） ============ */
console.log('--- 2. 末波超时仍能通关 ---');
{
  game.clearAllProgress();                 // 解锁归零，便于验证"通关即解锁"
  const before = game.getCampaignUnlocked();
  game.startGame({ mode: 'campaign', levelIndex: 0 });
  const st = game.state;
  st.timeScale = 1;
  const planet = clearToPlanet(st);
  st.bodies.push(stuckSplitter(planet, 260, 220));
  st.waveActive = true; st.waveQueue = []; st.waveElapsed = WAVE_TIMEOUT; st.isLastWave = true;
  game.stepFrame(DT);
  assert('末波超时收编 → 判定通关', st.gameOver === true && st.endReason === 'win',
    'reason=' + st.endReason + ' over=' + st.gameOver);
  assert('通关后解锁下一关', game.getCampaignUnlocked() === before + 1,
    'unlocked=' + game.getCampaignUnlocked());
}

/* ============ 3. 出界飞离：只结算一次，不刷子体分 ============ */
console.log('--- 3. 出界飞离不裂子体 ---');
{
  const st = freshCampaign(10);
  clearToPlanet(st);
  // 已经越过右边界余量（m=120）的分裂彗星，仍在向外飞
  st.bodies.push({ type: 'splitter', mass: 40, radius: 12,
    x: 1280 + 130, y: 300, vx: 400, vy: 0, splitDepth: 0 });
  st.waveActive = true; st.waveQueue = [];
  const cleared0 = st.asteroidsCleared;
  game.stepFrame(DT);
  assert('飞离时不裂子体', splitChildren(st).length === 0, 'n=' + splitChildren(st).length);
  assert('飞离只计 1 次清除', st.asteroidsCleared === cleared0 + 1,
    'delta=' + (st.asteroidsCleared - cleared0));
  // 多跑几帧：屏幕外的子体若被生成，会陆续飞离再各计一次
  for (let i = 0; i < 6; i++) game.stepFrame(DT);
  assert('多帧后仍只有 1 次清除（无重复计分）', st.asteroidsCleared === cleared0 + 1,
    'delta=' + (st.asteroidsCleared - cleared0));
}

/* ============ 4. 接触式清除仍照旧裂开（功能不能被改坏） ============ */
console.log('--- 4. 撞毁/吞噬仍裂 2 子体 ---');
{
  // 4a 玩家星体撞毁分裂彗星
  const st = freshCampaign(10);
  const planet = clearToPlanet(st);
  st.bodies.push({ type: 'star', mass: 300, radius: 17, isCollectable: true,
    baseMass: 300, spec: 'gravity',
    x: planet.x + 300, y: planet.y - 200, vx: 80, vy: 0 });
  st.bodies.push({ type: 'splitter', mass: 30, radius: 9, splitDepth: 0,
    x: planet.x + 322, y: planet.y - 200, vx: -80, vy: 0 });
  const cleared0 = st.asteroidsCleared;
  game.stepFrame(DT);
  assert('撞毁分裂彗星 → 裂出 2 个子体', splitChildren(st).length === 2,
    'n=' + splitChildren(st).length);
  assert('撞毁计 1 次清除（子体另行结算）', st.asteroidsCleared === cleared0 + 1,
    'delta=' + (st.asteroidsCleared - cleared0));
}
{
  // 4b 玩家黑洞吞噬分裂彗星
  const st = freshCampaign(10);
  const planet = clearToPlanet(st);
  st.budget = 5000;
  game.placeStar('blackhole', { x: planet.x + 300, y: planet.y }, {});
  const bh = st.bodies[st.bodies.length - 1];
  st.bodies.push({ type: 'splitter', mass: 30, radius: 9, splitDepth: 0,
    x: bh.x, y: bh.y, vx: 0, vy: 0 });
  game.stepFrame(DT);
  assert('黑洞吞噬分裂彗星 → 裂出 2 个子体', splitChildren(st).length === 2,
    'n=' + splitChildren(st).length);
}
{
  // 4c 撞母星仍不裂（回归守卫：不能因为放宽 gate 而误裂）
  const st = freshCampaign(10);
  const planet = clearToPlanet(st);
  const hp0 = st.health;
  st.bodies.push({ type: 'splitter', mass: 30, radius: 9, splitDepth: 0,
    x: planet.x, y: planet.y, vx: 0, vy: 0 });
  game.stepFrame(DT);
  assert('撞母星扣血但不裂', st.health === hp0 - 1 && splitChildren(st).length === 0,
    'health=' + st.health + ' kids=' + splitChildren(st).length);
}

/* ============ 5. 收编后波次连续性：下一波能正常推进 ============ */
console.log('--- 5. 收编后波次可继续 ---');
{
  const st = freshCampaign(10);
  const planet = clearToPlanet(st);
  st.bodies.push(stuckSplitter(planet, 240, 200));
  st.waveActive = true; st.waveQueue = []; st.waveElapsed = WAVE_TIMEOUT;
  const wave0 = st.wave;
  game.stepFrame(DT);
  for (let i = 0; i < 5; i++) game.stepFrame(DT);
  assert('结算后波次推进（或已进入下一波）', st.wave >= wave0,
    'wave ' + wave0 + ' -> ' + st.wave);
  assert('不残留任何威胁对象', threats(st).length === 0, 'n=' + threats(st).length);
}

console.log('\n' + (ok ? '=== 威胁结算口径测试全部通过 ===' : '=== 威胁结算口径测试存在失败 ==='));
process.exit(ok ? 0 : 1);
