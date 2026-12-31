// 预测器「零分配工作区」（v1.24 / M30）
// 背景：提示线每帧都要对整系统做一次前向模拟（61 体 ≈ 61 克隆 + 3700 轨迹点 + 61 包围盒），
// evaluateRisk 再为每个天体产出候选表/截断路径/结果对象，全是「调用 → 立即消费」的临时对象。
// v1.24 引入可选工作区 scratch（predictor.createScratch()）：传入即原地复用全部中间对象，
// 不传则保持旧版全新分配。本套件钉死：
//   ① 逐位等价：同一场景下，带/不带 scratch 的 simulateFuture 路径、包围盒、sampleDt 完全一致，
//      3 个固定场景哈希仍等于 v1.21 黄金值（collision-distance 的 GOLDEN）；
//   ② 判色等价：evaluateRisk 对每个索引（红/绿/蓝全覆盖）字段逐位一致；
//   ③ 真池化：跨调用复用同一批克隆/路径/采样点/包围盒对象，不随调用次数膨胀；N 缩小时不残留尾部；
//   ④ 克隆防串味：上一轮天体独有的键（dead/trail/vertices）不会漏进下一轮克隆；
//   ⑤ 别名安全：不传 scratch 时两次调用结果互不别名；且模拟绝不污染调用方传入的 bodies；
//   ⑥ 渲染接入：renderTrajectories 仍产出 threatWarnings、drawPlacementPrediction 返回 true；
//      两者工作区互相独立（先 traj 后 place 再 traj 结果不串）；predictor 缺 createScratch 时自动回退。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let ok = 0, bad = 0;
function assert(name, cond, extra) {
  if (cond) { ok++; }
  else { bad++; console.error('FAIL ' + name + (extra ? '  [' + extra + ']' : '')); }
}

const g = {
  console: console, Math: Math, Number: Number,
  performance: { now: () => 0 },
};
g.window = g;
g.globalThis = g;
vm.createContext(g);
['js/physics.js', 'js/predictor.js'].forEach(function (f) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), g, { filename: f });
});
const physics = g.physics;
const predictor = g.predictor;

/* ---------------- 工具 ---------------- */
function lcg(seed) {
  let s = seed >>> 0;
  return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
// 与 collision-distance.test.js 同一场景生成器（黄金哈希必需逐字节一致）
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
// 两份模拟结果逐位比较（路径点、包围盒、sampleDt、体数）
function simsBitEqual(a, b) {
  if (a.sampleDt !== b.sampleDt) return 'sampleDt';
  if (a.paths.length !== b.paths.length) return 'paths.length';
  if (a.aabbs.length !== b.aabbs.length) return 'aabbs.length';
  for (let i = 0; i < a.paths.length; i++) {
    const pa = a.paths[i], pb = b.paths[i];
    if (pa.length !== pb.length) return 'path[' + i + '].length ' + pa.length + '!=' + pb.length;
    for (let k = 0; k < pa.length; k++) {
      if (pa[k].x !== pb[k].x || pa[k].y !== pb[k].y) return 'pt[' + i + '][' + k + ']';
    }
    const ba = a.aabbs[i], bb = b.aabbs[i];
    if (ba.minX !== bb.minX || ba.minY !== bb.minY || ba.maxX !== bb.maxX || ba.maxY !== bb.maxY) return 'aabb[' + i + ']';
  }
  return '';
}
function riskBitEqual(a, b) {
  if (a.level !== b.level) return 'level ' + a.level + '!=' + b.level;
  if (a.endX !== b.endX || a.endY !== b.endY) return 'end';
  if (a.captured !== b.captured) return 'captured';
  if (a.hitMother !== b.hitMother) return 'hitMother';
  if (a.hitTime !== b.hitTime) return 'hitTime';
  if (a.path.length !== b.path.length) return 'path.length';
  for (let k = 0; k < a.path.length; k++) {
    if (a.path[k].x !== b.path[k].x || a.path[k].y !== b.path[k].y) return 'path[' + k + ']';
  }
  return '';
}
const OPTS = { duration: 6, dt: 0.05, sampleEvery: 2 };

// 红 / 蓝 / 绿三色俱全的定制场景：
//   0 母星；1 直冲母星的陨石（红·hitMother）；2 远离的陨石（蓝）；
//   3 玩家星体（会引力偏转）；4 挡在陨石 5 航线上的黑洞（绿·captured）；5 直冲黑洞的陨石
function makeColorScene() {
  return [
    { type: 'planet', mass: 8000, radius: 30, x: 400, y: 300, vx: 0, vy: 0, immovable: true, anchored: true, isStar: true },
    { type: 'asteroid', mass: 40, radius: 14, x: 400 + 170, y: 300, vx: -110, vy: 0, hp: 1 },
    { type: 'asteroid', mass: 40, radius: 14, x: 100, y: 100, vx: -150, vy: -120, hp: 1 },
    { type: 'star', mass: 300, radius: 17, x: 400, y: 300 - 150, vx: 0, vy: 0, spec: 'gravity', baseMass: 300, synergyMul: 1, synergyBonus: 0, synergyNeighbors: 0 },
    { type: 'blackhole', mass: 1500, radius: 11, x: 80, y: 560, vx: 0, vy: 0, immovable: true, anchored: true, isCollectable: true, placedType: 'blackhole', lifeRemaining: 10, fading: false },
    { type: 'asteroid', mass: 40, radius: 14, x: 80 + 150, y: 560, vx: -90, vy: 0, hp: 1 },
  ];
}

/* ============ ① 逐位等价 + 黄金哈希 ============ */
console.log('--- 1. simulateFuture 带/不带 scratch 逐位等价 ---');
{
  const GOLDEN = [
    [101, 8, '9259b36c', 301],
    [202, 16, '6cb32c54', 521],
    [303, 30, '7ff02fd1', 799],
  ];
  const scratch = predictor.createScratch();
  let allEq = '', goldenOk = true;
  GOLDEN.forEach(function (row) {
    const bodies = makeScene(row[0], row[1]);
    const simA = predictor.simulateFuture(bodies, OPTS);
    const simB = predictor.simulateFuture(bodies, OPTS, scratch);
    const d = simsBitEqual(simA, simB);
    if (d) allEq = allEq || ('seed ' + row[0] + ': ' + d);
    const gA = pathsHash(simA), gB = pathsHash(simB);
    if (gA.hash !== row[2] || gA.points !== row[3]) { goldenOk = false; console.error('  非池化哈希漂移 seed=' + row[0] + ' ' + gA.hash + '/' + gA.points); }
    if (gB.hash !== row[2] || gB.points !== row[3]) { goldenOk = false; console.error('  池化哈希漂移 seed=' + row[0] + ' ' + gB.hash + '/' + gB.points); }
  });
  assert('3 个固定场景：带 scratch 与不带 scratch 的 sim 逐位一致（含包围盒/sampleDt）', allEq === '', allEq);
  assert('3 个固定场景：无论是否池化，轨迹哈希仍等于 v1.21 黄金值', goldenOk);

  // 颜色场景同样逐位等价
  const cs = makeColorScene();
  const a = predictor.simulateFuture(cs, OPTS);
  const b = predictor.simulateFuture(cs, OPTS, scratch);
  const d2 = simsBitEqual(a, b);
  assert('红/蓝/绿定制场景：带 scratch 与不带 scratch 逐位一致', d2 === '', d2);
}

/* ============ ② evaluateRisk 判色等价 ============ */
console.log('--- 2. evaluateRisk 带/不带 scratch 逐位等价（红/绿/蓝覆盖） ---');
{
  const scratch = predictor.createScratch();
  const bodies = makeColorScene();
  const simA = predictor.simulateFuture(bodies, OPTS);
  const simB = predictor.simulateFuture(bodies, OPTS, scratch);
  const planet = bodies[0];
  const levels = {};
  let allEq = '';
  for (let i = 1; i < bodies.length; i++) {
    const rA = predictor.evaluateRisk(simA, i, planet);
    const rB = predictor.evaluateRisk(simB, i, planet, scratch);
    const d = riskBitEqual(rA, rB);
    if (d) allEq = allEq || ('idx ' + i + ': ' + d);
    levels[rB.level] = (levels[rB.level] || 0) + 1;
  }
  assert('定制场景 5 个天体：evaluateRisk 带/不带 scratch 全字段逐位一致', allEq === '', allEq);
  assert('场景覆盖红/绿/蓝三种判色（前置条件，保证不是只测到一种）',
    !!levels.red && !!levels.green && !!levels.blue, JSON.stringify(levels));
  // 具体语义复核：idx1 直冲母星 → 红 + hitMother + hitTime>0；idx4 黑洞被撞 → 绿 + captured；idx5 直冲黑洞 → 绿
  const r1 = predictor.evaluateRisk(simB, 1, planet, scratch);
  assert('idx1 直冲母星：红、hitMother、hitTime 在窗口内', r1.level === 'red' && r1.hitMother === true && r1.hitTime > 0 && r1.hitTime <= 6,
    JSON.stringify({ level: r1.level, hit: r1.hitTime }));
  const r5 = predictor.evaluateRisk(simB, 5, planet, scratch);
  assert('idx5 直冲黑洞：绿、captured、不撞母星', r5.level === 'green' && r5.captured === true && r5.hitMother === false,
    JSON.stringify({ level: r5.level, cap: r5.captured }));
}

/* ============ ③ 真池化：跨调用复用、不膨胀、N 缩小不残留 ============ */
console.log('--- 3. 工作区复用与容量变化 ---');
{
  const scratch = predictor.createScratch();
  const bodies = makeScene(202, 16);
  predictor.simulateFuture(bodies, OPTS, scratch);
  const c0 = scratch.clones[0], p0 = scratch.paths[0], box0 = scratch.aabbs[0], pt0 = scratch.points[0];
  const nPts1 = scratch.points.length;
  assert('首次调用后工作区持有 N 个克隆/路径/包围盒（N=母星+16），点数 > 0',
    scratch.clones.length === bodies.length && scratch.paths.length === bodies.length
    && scratch.aabbs.length === bodies.length && scratch.prevDead.length === bodies.length && nPts1 > 0,
    'n=' + bodies.length + ' clones=' + scratch.clones.length + ' points=' + nPts1);
  // 同一场景连跑 5 次：对象身份不变、点数不增长
  for (let k = 0; k < 5; k++) predictor.simulateFuture(bodies, OPTS, scratch);
  assert('连续重复调用：克隆/路径/包围盒/首个采样点对象身份保持不变',
    scratch.clones[0] === c0 && scratch.paths[0] === p0 && scratch.aabbs[0] === box0 && scratch.points[0] === pt0);
  assert('连续重复调用：采样点池不膨胀（不随调用次数增长）', scratch.points.length === nPts1,
    'after=' + scratch.points.length + ' before=' + nPts1);
  assert('连续重复调用：路径点数与首次一致', scratch.paths.reduce((a, p) => a + p.length, 0) === 521,
    String(scratch.paths.reduce((a, p) => a + p.length, 0)));

  // N 缩小：3 体 → 尾部不残留
  const small = makeScene(101, 2);          // 母星 + 2 = 3 体
  const simS = predictor.simulateFuture(small, OPTS, scratch);
  const simSRef = predictor.simulateFuture(small, OPTS);
  const dS = simsBitEqual(simS, simSRef);
  assert('N 从 17 缩到 3：clones/paths/aabbs/prevDead 长度同步缩到 3',
    scratch.clones.length === 3 && scratch.paths.length === 3 && scratch.aabbs.length === 3 && scratch.prevDead.length === 3,
    scratch.clones.length + '/' + scratch.paths.length + '/' + scratch.aabbs.length + '/' + scratch.prevDead.length);
  assert('N 缩小后的结果与不带 scratch 逐位一致（无旧尾部污染）', dS === '', dS);
  assert('N 缩小后再次对比哈希与黄金值同源一致', pathsHash(simS).hash === pathsHash(simSRef).hash);

  // N 再放大回去：结果仍与不带 scratch 一致
  const simBig = predictor.simulateFuture(bodies, OPTS, scratch);
  const dBig = simsBitEqual(simBig, predictor.simulateFuture(bodies, OPTS));
  assert('N 缩后再放大回 17：结果仍与不带 scratch 逐位一致', dBig === '', dBig);
}

/* ============ ④ 克隆防串味 & 不污染入参 ============ */
console.log('--- 4. 克隆键清理与入参隔离 ---');
{
  const scratch = predictor.createScratch();
  // 第一轮：天体带 "专属键"（模拟上一轮带 vertices / dead 的天体）
  const withExtra = [
    { type: 'planet', mass: 8000, radius: 30, x: 640, y: 360, vx: 0, vy: 0, immovable: true, isStar: true, extraTag: 'old', vertices: [[1, 2]] },
    { type: 'asteroid', mass: 50, radius: 10, x: 500, y: 200, vx: 40, vy: 20, hp: 1, trail: [1, 2, 3], dead: false },
  ];
  predictor.simulateFuture(withExtra, OPTS, scratch);
  assert('前置：首轮克隆确实带上了专属键', scratch.clones[0].extraTag === 'old' && Array.isArray(scratch.clones[1].trail));

  // 第二轮：天体没有这些键 → 克隆上不得残留
  const plain = [
    { type: 'planet', mass: 8000, radius: 30, x: 640, y: 360, vx: 0, vy: 0, immovable: true, isStar: true },
    { type: 'asteroid', mass: 50, radius: 10, x: 500, y: 200, vx: 40, vy: 20, hp: 1 },
  ];
  const simP = predictor.simulateFuture(plain, OPTS, scratch);
  assert('第二轮克隆 no 残留 extraTag / vertices / trail',
    !('extraTag' in scratch.clones[0]) && !('vertices' in scratch.clones[0]) && !('trail' in scratch.clones[1]),
    Object.keys(scratch.clones[0]).join(',') + ' | ' + Object.keys(scratch.clones[1]).join(','));
  assert('第二轮池化结果与不带 scratch 逐位一致', simsBitEqual(simP, predictor.simulateFuture(plain, OPTS)) === '');

  // 入参隔离：simulateFuture 不改写调用方传入的 bodies 对象（不带 scratch 更不得别名）
  const snapshot = JSON.stringify(plain);
  const simA = predictor.simulateFuture(plain, OPTS);
  assert('不污染入参：plain 对象与调用前 JSON 完全一致', JSON.stringify(plain) === snapshot);
  assert('不污染入参：plain 上未被写入 dead / 位置变化', plain[1].dead === undefined && plain[1].x === 500);

  // 别名安全：不带 scratch 两次调用互不共享数组/点对象
  const bodies = makeScene(101, 4);
  const s1 = predictor.simulateFuture(bodies, OPTS);
  const h1 = pathsHash(s1).hash;
  const s2 = predictor.simulateFuture(bodies, OPTS);
  assert('不带 scratch：两次调用 paths / paths[0] / 采样点 / 包围盒 互不别名',
    s1.paths !== s2.paths && s1.paths[0] !== s2.paths[0] && s1.paths[1] !== s2.paths[1]
    && s1.paths[1][1] !== s2.paths[1][1] && s1.aabbs !== s2.aabbs && s1.aabbs[1] !== s2.aabbs[1]);
  assert('不带 scratch：持着 s1 跑完 s2 后 s1 哈希不变', pathsHash(s1).hash === h1);

  // evaluateRisk 不带 scratch：结果与截断路径都是新对象（不与 ownerPath / 其他结果别名）
  const simC = predictor.simulateFuture(makeColorScene(), OPTS);
  const bodiesC = simC.bodies;
  const rA = predictor.evaluateRisk(simC, 1, bodiesC[0]);
  const rB = predictor.evaluateRisk(simC, 1, bodiesC[0]);
  assert('不带 scratch：两次 evaluateRisk 结果对象不同、截断路径是独立拷贝',
    rA !== rB && rA.path !== rB.path && rA.path !== simC.paths[1]);
  // 无碰撞分支：path 直接引用 ownerPath（既有语义，不额外复制）
  const rBlue = predictor.evaluateRisk(simC, 2, bodiesC[0]);
  assert('不带 scratch：蓝（无碰撞）分支 path 仍就是 ownerPath（既有语义）',
    rBlue.level === 'blue' && rBlue.path === simC.paths[2]);
}

/* ============ ⑤ evaluateRisk 池化身份 ============ */
console.log('--- 5. evaluateRisk 工作区复用 ---');
{
  const scratch = predictor.createScratch();
  const bodies = makeColorScene();
  const sim = predictor.simulateFuture(bodies, OPTS, scratch);
  const planet = bodies[0];
  const r1 = predictor.evaluateRisk(sim, 1, planet, scratch);   // 红（截断）
  assert('池化：结果对象就是 scratch.risk，截断路径就是 scratch.outPath，末点即 scratch.entry',
    r1 === scratch.risk && r1.path === scratch.outPath && r1.path[r1.path.length - 1] === scratch.entry
    && r1.endX === scratch.entry.x && r1.endY === scratch.entry.y);
  const r2 = predictor.evaluateRisk(sim, 2, planet, scratch);   // 蓝（无碰撞）
  assert('池化：再次调用复用同一个结果对象（r2 === r1）且蓝分支 path 指向 ownerPath',
    r2 === r1 && r2.level === 'blue' && r2.path === sim.paths[2], r2.level);
  const r5 = predictor.evaluateRisk(sim, 5, planet, scratch);   // 绿（截断）
  assert('池化：绿分支再次复用 outPath（同一数组对象，长度被重置）',
    r5 === r1 && r5.path === scratch.outPath && r5.level === 'green' && r5.path[r5.path.length - 1] === scratch.entry);
  // candidates 复用同一数组
  assert('池化：候选索引表复用同一数组对象', Array.isArray(scratch.candidates) && scratch.candidates.length > 0,
    'n=' + scratch.candidates.length);
  // 不传 scratch 时，entry 不写入 scratch.entry（不串味到工作区）
  const beforeX = scratch.entry.x;
  const rNo = predictor.evaluateRisk(sim, 1, planet);
  assert('不传 scratch 的调用不触碰工作区的 entry / outPath / risk',
    scratch.entry.x === beforeX && scratch.risk === r5 && scratch.outPath === r5.path);
  assert('不传 scratch 的结果仍与池化结果逐位一致', riskBitEqual(rNo, predictor.evaluateRisk(sim, 1, planet, scratch)) === '');
}

/* ============ ⑥ 渲染接入 ============ */
console.log('--- 6. predictorRenderer 接入与工作区隔离 ---');
{
  // 带渐变等常用方法的 2d 上下文替身（记录调用次数，确认真的画了）
  let strokes = 0;
  const ctx = new Proxy({
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
  }, {
    get: (t, k) => {
      if (Object.prototype.hasOwnProperty.call(t, k)) return t[k];
      if (k === 'stroke' || k === 'fill') return () => { strokes++; };
      return () => {};
    },
    set: () => true,
  });
  const canvas = { width: 1280, height: 720, getContext: () => ctx };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/predictorRenderer.js'), 'utf8'), g, { filename: 'js/predictorRenderer.js' });
  const PR = vm.runInContext('predictorRenderer', g);

  PR.attach(canvas);
  function mkState() {
    return {
      bodies: [
        { type: 'planet', mass: 8000, radius: 30, x: 640, y: 360, vx: 0, vy: 0, immovable: true, anchored: true, isStar: true },
        { type: 'asteroid', mass: 40, radius: 14, x: 640 + 160, y: 360, vx: -120, vy: 0, hp: 1 },
        { type: 'asteroid', mass: 40, radius: 14, x: 120, y: 120, vx: -80, vy: -50, hp: 1 },
      ],
      showHint: true, showWarnings: true, threatWarnings: [],
    };
  }
  const st = mkState();
  strokes = 0;
  PR.renderTrajectories(st);
  assert('renderTrajectories：产出 1 条来袭预警（直冲母星的陨石，hitTime>0，半径 14）',
    st.threatWarnings.length === 1 && st.threatWarnings[0].radius === 14 && st.threatWarnings[0].hitTime > 0,
    JSON.stringify(st.threatWarnings));
  assert('renderTrajectories：确实调用了绘制（stroke/fill 次数 > 0）', strokes > 0);
  const w0 = JSON.stringify(st.threatWarnings);

  // 拖放预测：可通行星体 → true
  const placing = [{ x: 640, y: 360 - 220, vx: 0, vy: 0, mass: 300, radius: 17, type: 'star', spec: 'gravity', baseMass: 300 }];
  assert('drawPlacementPrediction：返回 true（画了预测线）', PR.drawPlacementPrediction(st, placing) === true);
  assert('drawPlacementPrediction：禁区星体被跳过（forbidden），无可画对象时返回 false',
    PR.drawPlacementPrediction(st, [{ x: 640, y: 360, forbidden: true, mass: 300, radius: 17, type: 'star' }]) === false);
  assert('drawPlacementPrediction：黑洞替身也能预测（返回 true）',
    PR.drawPlacementPrediction(st, [{ x: 640 + 100, y: 360 + 100, mass: 1500, radius: 11, type: 'blackhole' }]) === true);

  // 工作区隔离：先 traj → 再 place → 再 traj，结果与首次 traj 一致（place 不会覆盖 traj 工作区）
  PR.renderTrajectories(st);
  assert('工作区隔离：traj → place → traj 后 threatWarnings 与首次完全一致',
    JSON.stringify(st.threatWarnings) === w0, JSON.stringify(st.threatWarnings));

  // 开关语义不变：两个都关 → 清空预警且不积分
  st.showHint = false; st.showWarnings = false;
  PR.renderTrajectories(st);
  assert('开关全关：threatWarnings 清空（既有语义）', st.threatWarnings.length === 0);
  st.showHint = false; st.showWarnings = true;
  PR.renderTrajectories(st);
  assert('只开预警：仍能收集到 1 条预警', st.threatWarnings.length === 1);

  // 回退兼容：predictor 缺 createScratch → 自动退回全新分配路径，不抛异常、结果一致
  const realPredictor = g.predictor;
  const legacy = { simulateFuture: realPredictor.simulateFuture, evaluateRisk: realPredictor.evaluateRisk };
  g.predictor = legacy;
  const st2 = mkState();
  let threw = false;
  try {
    PR.renderTrajectories(st2);
    if (PR.drawPlacementPrediction(st2, placing) !== true) threw = true;
  } catch (e) { threw = true; console.error(e); }
  g.predictor = realPredictor;
  assert('兼容回退：predictor 无 createScratch 时渲染不抛异常且结果一致',
    threw === false && JSON.stringify(st2.threatWarnings) === w0, JSON.stringify(st2.threatWarnings));
}

console.log((bad === 0 ? 'PASS' : 'FAIL') + ': predictor-scratch.test.js (' + ok + ' passed, ' + bad + ' failed)');
process.exit(bad === 0 ? 0 : 1);
