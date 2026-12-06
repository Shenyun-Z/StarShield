// 「减少动效」画布侧降级测试（M18）
//   背景：reduceMotion 此前只写 html[data-motion]，而 CSS 只能降级 DOM 动画；
//   本游戏的主运动源全在 canvas —— 屏震（整屏位移）、全屏屏闪（频闪）、母星震缩（缩放抖动）。
//   于是"打开减少动效，画面里幅度最大的运动一点没变"，对动效敏感/光敏性用户等于无效开关。
//   口径与 css/motion.css 的双通道一致：游戏内设置 或 系统 prefers-reduced-motion 任一成立即降级。
// 覆盖：
//   1) 屏震：关闭设置时照常位移（前置，确认功能没被改死），开启时不位移
//   2) 屏闪：对照整屏 fillRect 计数（背景恒为 1 次），开启后不得出现覆盖层
//   3) 系统偏好：游戏内开关未开、系统 reduce 生效时同样降级；无 matchMedia 环境不报错且不误判
//   4) 母星受击：减少动效时半径不变化（无缩放抖动），但红光仍在
//   5) 局部反馈保留：粒子仍绘制（降级只针对整屏运动/频闪）
const fs = require('fs');
const { GAME_FILES, UI_FILES, loadFiles } = require('./helpers/sandbox');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const W = 1280;
const H = 720;

// 记录式 2D 上下文：只记录关心的调用，其余 noop
function recCtx(log) {
  const grad = { addColorStop() {} };
  const noop = () => {};
  const base = {
    createRadialGradient: () => grad,
    createLinearGradient: () => grad,
    createPattern: () => null,
    measureText: () => ({ width: 0 }),
    getImageData: () => ({ data: [] }),
    canvas: { width: W, height: H },
    translate: (x, y) => { log.translate.push([x, y]); },
    arc: (x, y, r) => { log.arc.push({ x: x, y: y, r: r }); },
    fillRect: (x, y, w, h) => { log.fillRect.push([x, y, w, h]); },
    fill: () => { log.fill++; },
  };
  return new Proxy(base, { get: (t, k) => (Object.prototype.hasOwnProperty.call(t, k) ? t[k] : noop) });
}

function makeEl(id, log) {
  const classes = new Set();
  const el = {
    id: id || 'el',
    textContent: '', innerHTML: '', value: '', style: {}, dataset: {},
    width: 0, height: 0, _handlers: {}, _ctx: null,
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    appendChild() {}, remove() {},
    getContext() { return this._ctx || (this._ctx = recCtx(log)); },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
    setPointerCapture() {}, releasePointerCapture() {},
    addEventListener(t, f) { (this._handlers[t] = this._handlers[t] || []).push(f); },
    dispatch(t, e) { (this._handlers[t] || []).forEach((fn) => fn(e)); },
    querySelectorAll: () => [], querySelector: () => null, focus() {},
  };
  return el;
}

// osReduce: null = 环境不提供 matchMedia；true / false = 系统偏好匹配结果
function buildSandbox(osReduce) {
  const log = { translate: [], arc: [], fillRect: [], fill: 0 };
  const elCache = {};
  const sandbox = {
    Math, Map, Set, console, JSON, Array, Object, String, Number, Boolean,
    isNaN, parseInt, parseFloat, Infinity, NaN,
    performance: { now: () => 1000 },
    requestAnimationFrame: () => 0,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    localStorage: {
      _d: {},
      getItem(k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null; },
      setItem(k, v) { this._d[k] = String(v); },
      removeItem(k) { delete this._d[k]; },
    },
  };
  sandbox.window = {
    innerWidth: W, innerHeight: H, devicePixelRatio: 1,
    addEventListener() {},
    matchMedia: (osReduce == null) ? undefined
      : (q) => ({ matches: !!osReduce && q === '(prefers-reduced-motion: reduce)' }),
  };
  sandbox.document = {
    readyState: 'complete',
    documentElement: { dataset: {} },
    getElementById: (id) => (elCache[id] || (elCache[id] = makeEl(id, log))),
    querySelectorAll: () => [], querySelector: () => null,
    addEventListener() {}, createElement: () => makeEl('stub', log),
  };
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  const load = (f) => vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), sandbox, { filename: f });
  load('js/physics.js'); load('js/predictor.js'); load('js/predictorRenderer.js');
  load('js/audio.js'); load('js/render.js'); load('js/levels-campaign.js');
  sandbox.localStorage.setItem('starshield_campaign_unlocked', '10');
  loadFiles(load, GAME_FILES);
  sandbox.physics = sandbox.window.physics;
  sandbox.audio = sandbox.window.audio;
  sandbox.render = sandbox.window.render;
  sandbox.game = sandbox.window.game;
  loadFiles(load, UI_FILES);
  return { sandbox, log, canvas: sandbox.document.getElementById('game') };
}

// 受控对局：场上只有母星 + 一颗静止陨石 + 粒子；震感/震缩/屏闪三件套全部拉满
function sceneWithMotion(sandbox, reduceMotion) {
  const game = sandbox.window.game;
  game.startGame({ mode: 'survival', levelIndex: 0 });
  const st = game.state;
  st.timeScale = 1;
  st.bodies = st.bodies.filter((b) => b.type === 'planet');
  const planet = st.bodies[0];
  st.bodies.push({ type: 'asteroid', mass: 40, radius: 14, x: planet.x + 120, y: planet.y - 90, vx: 0, vy: 0 });
  st.shake = 10;
  st.planetPunch = 1;
  st.flashes = [{ color: 'rgba(255,80,90,0.35)', life: 0.3, maxLife: 0.3, intensity: 1 }];
  st.particles = [{ x: planet.x + 40, y: planet.y + 40, vx: 0, vy: 0, life: 0.5, maxLife: 0.8, color: '#fff' }];
  st.reduceMotion = !!reduceMotion;
  return st;
}

const fullScreenFills = (log, from) => log.fillRect.slice(from)
  .filter((r) => r[2] === W && r[3] === H).length;
// 屏震的特征是"小幅度整屏偏移"：振幅 state.shake 最大 14，位移落在 ±7 内。
// 其余 translate 都是绘制局部元素时的定点平移（如 760,270 这类大坐标）。
// 因此判定"是否发生屏震"用「存在幅度 < 7 的平移」，比"translate 次数为 0"更精确。
const SHAKE_AMP = 7;
const hasShake = (log) => log.translate.some((t) => Math.abs(t[0]) < SHAKE_AMP && Math.abs(t[1]) < SHAKE_AMP);

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra != null ? ' (' + extra + ')' : '')); ok = false; }
  else console.log('PASS: ' + name);
}

/* ============ 1. 屏震 ============ */
console.log('--- 1. 屏震（整屏位移） ---');
{
  const { sandbox, log, canvas } = buildSandbox();
  const st = sceneWithMotion(sandbox, false);
  sandbox.render(canvas, st);
  assert('关闭减少动效时屏震照常发生（前置：功能未被关死）', hasShake(log),
    'translate=' + JSON.stringify(log.translate.slice(0, 3)));
}
{
  const { sandbox, log, canvas } = buildSandbox();
  const st = sceneWithMotion(sandbox, true);
  sandbox.render(canvas, st);
  assert('开启减少动效时不做整屏位移（无任何小幅度平移）', !hasShake(log),
    'translate=' + JSON.stringify(log.translate.slice(0, 3)));
}

/* ============ 2. 屏闪（频闪风险） ============ */
console.log('--- 2. 屏闪（整屏覆盖） ---');
{
  const { sandbox, log, canvas } = buildSandbox();
  const st = sceneWithMotion(sandbox, false);
  const before = log.fillRect.length;
  sandbox.render(canvas, st);
  const full = fullScreenFills(log, before);
  assert('关闭减少动效时屏闪照常绘制（背景 + 覆盖层 ≥ 2）', full >= 2, 'full=' + full);
}
{
  const { sandbox, log, canvas } = buildSandbox();
  const st = sceneWithMotion(sandbox, true);
  const before = log.fillRect.length;
  sandbox.render(canvas, st);
  const full = fullScreenFills(log, before);
  assert('开启减少动效时只剩背景 1 次整屏填充（无频闪）', full === 1, 'full=' + full);
}

/* ============ 3. 系统偏好双通道 ============ */
console.log('--- 3. 系统 prefers-reduced-motion ---');
{
  const { sandbox, log, canvas } = buildSandbox(true);
  const st = sceneWithMotion(sandbox, false);        // 游戏内开关未开，仅系统偏好生效
  const before = log.fillRect.length;
  sandbox.render(canvas, st);
  assert('系统偏好 reduce → 同样取消屏震', !hasShake(log),
    'translate=' + JSON.stringify(log.translate.slice(0, 3)));
  assert('系统偏好 reduce → 同样取消屏闪', fullScreenFills(log, before) === 1,
    'full=' + fullScreenFills(log, before));
}
{
  const { sandbox, log, canvas } = buildSandbox(null);   // 无 matchMedia 的旧环境
  const st = sceneWithMotion(sandbox, false);
  let threw = null;
  try { sandbox.render(canvas, st); } catch (e) { threw = e; }
  assert('无 matchMedia 环境不报错', threw === null, threw && threw.message);
  assert('无 matchMedia 环境按未降级处理（屏震照常）', hasShake(log),
    'translate=' + JSON.stringify(log.translate.slice(0, 3)));
}

/* ============ 4. 母星震缩：去抖动、留红光 ============ */
console.log('--- 4. 母星受击表现 ---');
function planetArcs(reduceMotion) {
  const { sandbox, log, canvas } = buildSandbox();
  const st = sceneWithMotion(sandbox, reduceMotion);
  const planet = st.bodies[0];
  const fillBefore = log.fill;
  sandbox.render(canvas, st);
  const arcs = log.arc.filter((a) => Math.abs(a.x - planet.x) < 1e-6 && Math.abs(a.y - planet.y) < 1e-6);
  return { planet, radii: arcs.map((a) => a.r), fills: log.fill - fillBefore };
}
{
  const on = planetArcs(true);
  const off = planetArcs(false);
  const base = on.planet.radius;
  // 母星本体 arc 用半径 r = base*(1+jitter)，红光用 r*2.4，故取最小半径即本体半径
  const minR = (set) => Math.min.apply(null, set);
  assert('减少动效下母星本体半径恒等于基准值（无缩放抖动）',
    on.radii.length > 0 && Math.abs(minR(on.radii) - base) < 1e-9,
    'radii=' + JSON.stringify(on.radii) + ' base=' + base);
  assert('未减少动效时母星本体半径偏离基准（证明抖动确实存在，对照有效）',
    off.radii.length > 0 && Math.abs(minR(off.radii) - base) > 0.01,
    'radii=' + JSON.stringify(off.radii.slice(0, 4)) + ' base=' + base);
  assert('两种情况下母星都在绘制（红光/本体未丢失）', on.fills > 0 && off.fills > 0,
    'on=' + on.fills + ' off=' + off.fills);
}

/* ============ 5. 局部反馈保留 ============ */
console.log('--- 5. 局部反馈保留 ---');
{
  const { sandbox, log, canvas } = buildSandbox();
  const st = sceneWithMotion(sandbox, true);
  const before = log.fill;
  sandbox.render(canvas, st);
  assert('粒子仍绘制（fill 次数增加）', log.fill > before, 'fills=' + (log.fill - before));
}

console.log('\n' + (ok ? '=== 减少动效画布降级测试全部通过 ===' : '=== 减少动效画布降级测试存在失败 ==='));
process.exit(ok ? 0 : 1);
