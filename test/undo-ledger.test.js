// 撤销与「本局放置记数」对账（v1.24 / M28）
// 复现：撤销只回退星能/花费/放置数，却没回退 blackholesPlaced 与 specGiantPlaced。
//   · 5 秒内误放黑洞再撤销：星能全额退回（p0-features 已守），但「不放置黑洞」任务仍判失败；
//   · 同一缺陷能刷成就：巨型星体「放一颗、撤一颗」循环，specGiantPlaced 涨到 5 直接拿「巨石匠」。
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
function stubEl(id) {
  return {
    id: id || '', textContent: '', innerHTML: '', style: {}, dataset: {}, disabled: false,
    width: 1280, height: 720,
    classList: { add() {}, remove() {}, contains() { return false; } },
    appendChild() {}, addEventListener() {}, remove() {},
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
function load(f) { vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), sandbox, { filename: f }); }
load('js/physics.js'); load('js/predictor.js'); load('js/predictorRenderer.js');
load('js/audio.js'); load('js/render.js'); load('js/levels-campaign.js');
sandbox.localStorage.setItem('starshield_campaign_unlocked', '40');   // 闯关前 40 关全解锁
loadFiles(load, GAME_FILES);
sandbox.physics = sandbox.window.physics;
sandbox.predictor = sandbox.window.predictor;
sandbox.audio = sandbox.window.audio;
sandbox.render = sandbox.window.render;
sandbox.game = sandbox.window.game;

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra != null ? ' (' + extra + ')' : '')); ok = false; }
  else console.log('PASS: ' + name);
}
const game = sandbox.game;
const SS = sandbox.window.SS;

function fresh(idx) {
  const r = game.startGame({ mode: 'campaign', levelIndex: idx || 0 });
  if (r === false) throw new Error('startGame failed for idx ' + idx);
  const st = game.state;
  st.timeScale = 1;
  return st;
}

/* ============ 1. 黑洞计数随撤销回退 ============ */
console.log('--- 1. 黑洞放置数对账 ---');
{
  const st = fresh(0);
  st.budget = 3000;                          // 第 1 关初始预算 620 买不起黑洞，补足以测记账
  const before = st.budget;
  const r = game.placeStar('blackhole', { x: 200, y: 200 }, {});
  assert('放置黑洞成功：扣 1500 且 blackholesPlaced=1',
    r.ok === true && st.budget === before - 1500 && st.blackholesPlaced === 1,
    'bh=' + st.blackholesPlaced);
  const u = game.undoLastPlacement();
  assert('撤销成功：全额返还 1500 且 blackholesPlaced 回退为 0',
    u.ok === true && u.refund === 1500 && st.budget === before && st.blackholesPlaced === 0,
    'bh=' + st.blackholesPlaced + ' budget=' + st.budget);
  // 普通星体撤销不动黑洞计数（边界：只对黑洞/巨型专精记账）
  st.budget = 3000;
  game.placeStar('blackhole', { x: 200, y: 200 }, {});
  game.placeStar('small', { x: 120, y: 120 }, {});
  game.undoLastPlacement();                      // 撤掉 small
  assert('撤销普通星体不影响黑洞计数', st.blackholesPlaced === 1, 'bh=' + st.blackholesPlaced);
  game.undoLastPlacement();                      // 再撤掉 blackhole
  assert('继续撤销黑洞后计数归零', st.blackholesPlaced === 0, 'bh=' + st.blackholesPlaced);
}
{
  // 计数已为 0（例如被外部清零/异常存档）时撤销不得减成负数
  const st = fresh(0);
  st.budget = 3000;
  game.placeStar('blackhole', { x: 200, y: 200 }, {});
  st.blackholesPlaced = 0;
  const u = game.undoLastPlacement();
  assert('计数为 0 时撤销黑洞守卫生效：不出现负数', u.ok === true && st.blackholesPlaced === 0,
    'bh=' + st.blackholesPlaced);
}

/* ============ 2. 巨型专精计数随撤销回退 ============ */
console.log('--- 2. 巨型专精放置数对账 ---');
{
  const st = fresh(0);
  const def = typeof game.getStarDef === 'function' ? game.getStarDef('mid', 'giant') : null;
  const before = st.budget;
  const r = game.placeStar('mid', { x: 120, y: 120 }, { spec: 'giant' });
  assert('放置巨型专精星体成功且计数=1',
    r.ok === true && st.specGiantPlaced === 1 && (!def || st.budget === before - def.cost),
    'giant=' + st.specGiantPlaced);
  const u = game.undoLastPlacement();
  assert('撤销后巨型专精计数回退为 0 且星能全额恢复',
    u.ok === true && st.specGiantPlaced === 0 && st.budget === before,
    'giant=' + st.specGiantPlaced + ' budget=' + st.budget);
  // 非巨型专精（gravity）不计数、撤销也不影响计数
  const st2 = fresh(0);
  game.placeStar('mid', { x: 120, y: 120 }, { spec: 'gravity' });
  game.undoLastPlacement();
  assert('非巨型专精不涨 specGiantPlaced', st2.specGiantPlaced === 0, 'giant=' + st2.specGiantPlaced);
}
{
  // 反刷成就：放 4 颗巨型（真占位）后第 5 颗放完再撤 → 结算不应解锁 spec_giant_5；真放满 5 颗才解锁
  const st = fresh(0);
  st.budget = 99999;
  delete SS.achievements['spec_giant_5'];
  const spots = [100, 160, 220, 280, 340].map(x => ({ x: x, y: 100 }));
  for (let i = 0; i < 4; i++) game.placeStar('mid', spots[i], { spec: 'giant' });
  game.placeStar('mid', spots[4], { spec: 'giant' });
  assert('放置 5 颗后 specGiantPlaced=5', st.specGiantPlaced === 5, 'giant=' + st.specGiantPlaced);
  game.undoLastPlacement();
  assert('撤掉第 5 颗后 specGiantPlaced=4', st.specGiantPlaced === 4, 'giant=' + st.specGiantPlaced);
  SS.endGame('win');
  assert('结算成就：放一颗撤一颗凑出的 4 颗不能解锁「巨石匠」',
    !SS.achievements['spec_giant_5'], JSON.stringify(SS.achievements));
}
{
  // 正向对照：真放满 5 颗巨型 → 结算解锁「巨石匠」
  const st = fresh(0);
  st.budget = 99999;
  delete SS.achievements['spec_giant_5'];
  const spots = [100, 160, 220, 280, 340].map(x => ({ x: x, y: 100 }));
  for (let i = 0; i < 5; i++) game.placeStar('mid', spots[i], { spec: 'giant' });
  SS.endGame('win');
  assert('对照：真实放满 5 颗巨型 → 解锁「巨石匠」', !!SS.achievements['spec_giant_5']);
  assert('通关统计 specGiantPlaced=5', game.getCurrentRunStats().specGiantPlaced === 5,
    'stats=' + game.getCurrentRunStats().specGiantPlaced);
}

/* ============ 3. 「不放置黑洞」任务：误放后撤销应判完成 ============ */
console.log('--- 3. noBlackhole 任务判定 ---');
{
  // 闯关 idx 2 的额外任务 = taskFor(2) = EXTRA_TASKS[(14)%6=2] = noBlackhole
  const st = fresh(2);
  assert('前置：闯关第 3 关任务为「不放置黑洞通关」',
    st.level && st.level.task && st.level.task.id === 'noBlackhole',
    st.level && st.level.task && st.level.task.id);
  st.budget = 3000;
  game.placeStar('blackhole', { x: 200, y: 200 }, {});
  assert('前置：放下黑洞后计数=1', st.blackholesPlaced === 1);
  const u = game.undoLastPlacement();
  assert('前置：5 秒内撤销成功', u.ok === true);
  delete SS.tasksDone['campaign:2'];
  SS.endGame('win');
  assert('误放黑洞后撤销 → 结算「不放置黑洞」任务判定完成',
    st.lastTask && st.lastTask.done === true && st.lastTask.id === 'noBlackhole',
    JSON.stringify(st.lastTask));
  assert('任务完成已写入 SS.tasksDone', SS.tasksDone['campaign:2'] === true);
}
{
  // 对照组：不撤销黑洞 → 任务不完成（修复没有把判定放宽）
  const st = fresh(2);
  st.budget = 3000;
  delete SS.tasksDone['campaign:2'];
  game.placeStar('blackhole', { x: 200, y: 200 }, {});
  SS.endGame('win');
  assert('对照：确实放了黑洞没撤 → 任务不完成',
    st.lastTask && st.lastTask.done === false && st.lastTask.id === 'noBlackhole',
    JSON.stringify(st.lastTask));
  assert('对照：SS.tasksDone 没有写入 campaign:2', !SS.tasksDone['campaign:2']);
}

/* ============ 4. 结算统计如实反映撤销后的记数 ============ */
console.log('--- 4. 结算统计口径 ---');
{
  const st = fresh(0);
  st.budget = 3000;
  game.placeStar('blackhole', { x: 200, y: 200 }, {});
  game.undoLastPlacement();
  const stats = game.getCurrentRunStats();
  assert('getCurrentRunStats：blackholesPlaced=0 且已花费 spent=0、预算回到 3000 一致',
    stats.blackholesPlaced === 0 && stats.spent === 0 && stats.budgetLeft === 3000
    && st.starsPlaced === 0,
    'bh=' + stats.blackholesPlaced + ' spent=' + stats.spent + ' left=' + stats.budgetLeft);
}

console.log(ok ? '\n=== 撤销记账对账全部通过 ===' : '\n=== 撤销记账对账存在失败 ===');
process.exit(ok ? 0 : 1);
