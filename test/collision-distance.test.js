// 接触判距去 Math.hypot（v1.22 / M24）：resolveCollisions 的 O(N²) 内层判距，
// 从 `Math.hypot(dx, dy) > a.radius + b.radius` 改成平方距离 `dx*dx + dy*dy > rr*rr`。
//   背景：预测线每帧要跑 120 步 stepSystem，实机拆解显示时间几乎全在 stepSystem 里，
//   而其中 resolveCollisions 的 Math.hypot 占约 35%（V8 的 hypot 要做溢出/下溢缩放，
//   比 sqrt 还慢一个量级）。dx²+dy² > (ra+rb)² 与 hypot > ra+rb 数学等价，
//   坐标是百像素量级（远小于 1e154）不会溢出，半径缺失时两边都是 NaN、比较均为 false。
// 本套件锁定四件事：
//   ① 判据等价：平方距离与 Math.hypot 对同一批 (dx, dy, rr) 的「是否接触」结论一致（含 NaN 与相切两侧）；
//   ② 行为边界：走真实 stepSystem，两球在「相切内外」各档距离上 —— 内撞毁、外不撞；
//   ③ 轨迹未变：3 个固定场景的 simulateFuture 输出与 v1.21（改写前）逐点哈希一致；
//   ④ 防回退：resolveCollisions 函数体内不再出现 Math.hypot。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

let ok = 0, bad = 0;
function assert(name, cond, extra) {
  if (cond) { ok++; }
  else { bad++; console.error('FAIL ' + name + (extra ? '  [' + extra + ']' : '')); }
}

const g = { console: console, Math: Math, Number: Number };
g.window = g;
g.globalThis = g;
vm.createContext(g);
['js/physics.js', 'js/predictor.js'].forEach(function (f) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), g, { filename: f });
});
const physics = g.physics;
const predictor = g.predictor;

// 确定性伪随机（与其它套件一致：LCG，不依赖 Math.random）
function lcg(seed) {
  let s = seed >>> 0;
  return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// ---------- ① 判据等价：平方距离 vs Math.hypot ----------
// 「接触」= 不 continue，即 !(dist > rr)。两个判据对同一输入应给出相同结论。
function sqTouches(dx, dy, rr) { return !(dx * dx + dy * dy > rr * rr); }
function hypotTouches(dx, dy, rr) { return !(Math.hypot(dx, dy) > rr); }
{
  const r = lcg(20261220);
  let diff = 0, touchCnt = 0, missCnt = 0;
  for (let k = 0; k < 4000; k++) {
    const rr = 4 + r() * 40;
    const ang = r() * Math.PI * 2;
    // 距离覆盖 0.5×rr ~ 1.5×rr（含相切附近），但避开 |dist-rr| < 1e-9·rr 的 1ulp 浮点噪声带
    const dist = rr * (0.5 + r());
    if (Math.abs(dist - rr) < 1e-9 * rr) continue;
    const dx = Math.cos(ang) * dist, dy = Math.sin(ang) * dist;
    const a = sqTouches(dx, dy, rr), b = hypotTouches(dx, dy, rr);
    if (a !== b) diff++;
    if (a) touchCnt++; else missCnt++;
  }
  assert('平方距离与 Math.hypot 判据结论一致（4000 组随机样本）', diff === 0, 'diff=' + diff);
  assert('样本同时覆盖了「接触」与「未接触」两种情形', touchCnt > 500 && missCnt > 500,
    'touch=' + touchCnt + ' miss=' + missCnt);

  // 相切两侧各档：内侧必须接触，外侧必须不接触
  let sideBad = 0;
  [1, 0.5, 0.1, 0.01, 1e-3, 1e-6].forEach(function (d) {
    for (let i = 0; i < 16; i++) {
      const ang = (i / 16) * Math.PI * 2;
      const rr = 24;
      const inX = Math.cos(ang) * (rr - d), inY = Math.sin(ang) * (rr - d);
      const outX = Math.cos(ang) * (rr + d), outY = Math.sin(ang) * (rr + d);
      if (!sqTouches(inX, inY, rr) || !hypotTouches(inX, inY, rr)) sideBad++;
      if (sqTouches(outX, outY, rr) || hypotTouches(outX, outY, rr)) sideBad++;
    }
  });
  assert('相切两侧 6 档 × 16 方向：内侧接触 / 外侧不接触（两判据均成立）', sideBad === 0, 'bad=' + sideBad);

  // NaN 语义保持：半径缺失时两边都是 NaN 比较（恒 false → 不 continue），两判据同结论
  assert('半径缺失（NaN）时两判据结论一致（都视作接触，与旧代码相同）',
    sqTouches(10, 10, undefined) === hypotTouches(10, 10, undefined));
}

// ---------- ② 行为边界：真实 stepSystem 的两球相切内外 ----------
// 质量 0 → 无引力加速，位置不动，只取决于 resolveCollisions 的判距。
function pairCollides(dist) {
  const bodies = [
    { type: 'planet', x: -99999, y: -99999, mass: 0, radius: 1, immovable: true, isStar: true, vx: 0, vy: 0 },
    { type: 'asteroid', x: 400, y: 300, vx: 0, vy: 0, mass: 0, radius: 10 },
    { type: 'asteroid', x: 400 + dist, y: 300, vx: 0, vy: 0, mass: 0, radius: 10 },
  ];
  physics.stepSystem(bodies, 0.05);
  return bodies[1].dead === true || bodies[2].dead === true;
}
{
  const RR = 20;
  const deltas = [2, 1, 0.5, 0.1, 0.01, 1e-3, 1e-6];
  let inOk = true, outOk = true;
  deltas.forEach(function (d) {
    if (!pairCollides(RR - d)) inOk = false;
    if (pairCollides(RR + d)) outOk = false;
  });
  assert('两球相距 rr-d（7 档 d，最大 2px）→ stepSystem 判撞毁', inOk);
  assert('两球相距 rr+d（7 档 d，最小 1e-6px）→ stepSystem 不判撞', outOk);
  assert('两球相距 rr/2 → 判撞毁', pairCollides(RR / 2) === true);
  assert('两球相距 rr*2 → 不判撞', pairCollides(RR * 2) === false);
}

// ---------- ③ 轨迹未变：v1.21 黄金哈希 ----------
// 场景由固定种子生成（含普通威胁 / 带寿命天体 / 不可动实心体），predictor 用与实战
// 同一个 stepSystem 积分 120 步。哈希取 2026-12-20 用 v1.21 的 physics.js（改前）
// 跑出的值：v1.22 的判距改写若不改变任何一条轨迹，哈希必须逐一相同。
function makeScene(seed, n) {
  const r = lcg(seed);
  const b = [{ type: 'planet', x: 640, y: 360, mass: 8000, radius: 30, immovable: true, isStar: true, vx: 0, vy: 0 }];
  for (let i = 0; i < n; i++) {
    const t = r(), ang = r() * Math.PI * 2, rad = 140 + r() * 480;
    const x = 640 + Math.cos(ang) * rad, y = 360 + Math.sin(ang) * rad * 0.7;
    const vx = (r() - 0.5) * 150, vy = (r() - 0.5) * 150;
    if (t < 0.1) b.push({ type: 'asteroid', x, y, vx, vy, mass: 400, radius: 26, hp: 3, immovable: true, solid: true });
    else if (t < 0.2) b.push({ type: 'asteroid', x, y, vx, vy, mass: 300, radius: 22, hp: 4, lifespan: 2 + r() * 4 });
    else b.push({ type: 'asteroid', x, y, vx, vy, mass: 20 + r() * 120, radius: 8 + r() * 16, hp: 1 });
  }
  return b;
}
function fnv(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return ('00000000' + h.toString(16)).slice(-8);
}
function pathsHash(sim) {
  let s = '';
  for (const p of sim.paths) {
    for (const q of p) s += q.x.toFixed(4) + ',' + q.y.toFixed(4) + ';';
    s += '|';
  }
  return { hash: fnv(s), points: sim.paths.reduce(function (a, p) { return a + p.length; }, 0) };
}
{
  // [seed, n, 期望哈希, 期望点数] —— 期望值由 v1.21 的 physics.js 生成
  const GOLDEN = [
    [101, 8, '9259b36c', 301],
    [202, 16, '6cb32c54', 521],
    [303, 30, '7ff02fd1', 799],
  ];
  let allSame = true;
  GOLDEN.forEach(function (row) {
    const sim = predictor.simulateFuture(makeScene(row[0], row[1]), { duration: 6, dt: 0.05, sampleEvery: 2 });
    const got = pathsHash(sim);
    if (got.hash !== row[2] || got.points !== row[3]) {
      allSame = false;
      console.error('  场景 seed=' + row[0] + ' n=' + row[1] + ' 期望 ' + row[2] + '/' + row[3] + ' 实得 ' + got.hash + '/' + got.points);
    }
  });
  assert('3 个固定场景的 simulateFuture 轨迹哈希与 v1.21 逐点一致', allSame);
}

// ---------- ④ 防回退：resolveCollisions 内不再用 Math.hypot ----------
{
  const src = fs.readFileSync(path.join(ROOT, 'js/physics.js'), 'utf8');
  const start = src.indexOf('function resolveCollisions(bodies)');
  const end = src.indexOf('\n  function ', start + 10);
  const raw = start >= 0 ? src.slice(start, end > start ? end : src.length) : '';
  // 去掉注释再查：注释里会提到「不再调 Math.hypot」，不能把它当成调用
  const body = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert('physics.js 里能找到 resolveCollisions', body.length > 0);
  assert('resolveCollisions 内已无 Math.hypot', body.indexOf('Math.hypot') === -1);
  assert('resolveCollisions 内使用平方距离判相交', body.indexOf('dx * dx + dy * dy > rr * rr') !== -1);
}

console.log((bad === 0 ? 'PASS' : 'FAIL') + ': collision-distance.test.js (' + ok + ' passed, ' + bad + ' failed)');
process.exit(bad === 0 ? 0 : 1);