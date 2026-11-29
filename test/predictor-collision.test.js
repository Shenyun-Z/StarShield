// 预测碰撞精度回归（M15）：修复"高速来袭体在采样区间中间相遇被漏判为可通行"。
//   背景：evaluateRisk 逐段检测，但旧实现只用目标**区间起点**的静止圆去碰本天体的整段位移。
//   采样间隔 sampleDt = 0.1s，来袭体 150~600px/s → 单区间位移 15~60px，已大于常见撞击半径，
//   于是双方会在区间内部相遇、而两个采样时刻彼此都还没到接触点 → 预测线判蓝、实际撞毁。
//   本轮把检测升级为"动圆 vs 动点"（相对运动求根），并在采样步之外补记死亡归宿点。
// 覆盖：
//   1) 交叉相遇落在采样区间内部（真值用 1/240 细步长积分求出）→ 必须判红
//   2) 归宿点补记：奇步死亡不再丢失最后一段轨迹（否则整段相遇被丢弃）
//   3) 静止目标退化为旧语义（穿越判红 / 明显擦肩判蓝），确认不是"一律判红"
//   4) 黑洞吞噬仍判绿（不可动天体语义未变）
//   5) hitTime 精度：与细步长真值相差不超过一个采样间隔
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const g = { console: console, Math: Math, Number: Number };
g.window = g;
g.globalThis = g;
vm.createContext(g);
['js/physics.js', 'js/predictor.js'].forEach(function (f) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), g, { filename: f });
});
const physics = g.physics;
const predictor = g.predictor;

let ok = 0, bad = 0;
function assert(name, cond, extra) {
  if (cond) { ok++; }
  else { bad++; console.error('FAIL ' + name + (extra ? '  [' + extra + ']' : '')); }
}

// 细步长真值：同样用 stepSystem 演化，但步长足够细，逐子步比较两球表面距离。
// 返回 {hit, at} 供断言"采样时刻都不是命中时刻"与 hitTime 精度。
function truthHit(bodies, ownerIdx, dt, dur) {
  const clones = bodies.map(function (b) { return Object.assign({}, b); });
  const steps = Math.round(dur / dt);
  const ownerR = bodies[ownerIdx].radius;
  for (let s = 0; s < steps; s++) {
    physics.stepSystem(clones, dt);
    const o = clones[ownerIdx];
    for (let k = 0; k < clones.length; k++) {
      if (k === ownerIdx) continue;
      const t = clones[k];
      if (Math.hypot(o.x - t.x, o.y - t.y) <= t.radius + ownerR) {
        return { hit: true, at: (s + 1) * dt };
      }
    }
  }
  return { hit: false, at: 0 };
}

// 典型对局参数：母星居中锚定；来袭陨石从远处直线冲入；玩家星体挡在其航线上。
function scene(astSpeed, shieldMass, perpendicularOffset, shieldLead) {
  const star = { type: 'planet', mass: 8000, radius: 30, x: 640, y: 360,
                 vx: 0, vy: 0, immovable: true, isStar: true };
  const startX = 640 + 420;
  const rock = { type: 'asteroid', mass: 40, radius: 14, x: startX, y: 360,
                 vx: -astSpeed, vy: 0 };
  const t = shieldLead;                                  // 星体放在陨石到达前的某时刻位置
  const shield = { type: 'star', mass: shieldMass,
                   radius: physics.RADIUS_K * Math.cbrt(shieldMass),
                   x: startX - astSpeed * t, y: 360 + perpendicularOffset,
                   vx: 0, vy: 0, isCollectable: true };
  return [star, rock, shield];
}

console.log('--- 1) 采样区间内相遇必须判红 ---');
{
  let checked = 0, insideGaps = 0, missed = 0;
  [[150, 0], [250, 0], [400, 0], [600, 0], [150, 8], [250, -8], [400, 6]].forEach(function (p) {
    const astSpeed = p[0], off = p[1];
    const bodies = scene(astSpeed, 300, off, 0.6);
    const sim = predictor.simulateFuture(bodies, { duration: 6 });
    const risk = predictor.evaluateRisk(sim, 2, bodies[0]);
    const tr = truthHit(bodies, 2, 1 / 240, 6);
    if (!tr.hit) return;
    checked++;
    const sampleDt = sim.sampleDt;
    // 命中时刻离最近采样时刻有多远：>半格 ⇒ 只看采样时刻必然漏判（本用例的价值所在）
    const gap = Math.abs(tr.at / sampleDt - Math.round(tr.at / sampleDt)) * sampleDt;
    if (gap > sampleDt * 0.15) insideGaps++;
    if (risk.level === 'blue') missed++;
    assert('陨石 ' + astSpeed + 'px/s / 偏移 ' + off + '：判红', risk.level === 'red', 'level=' + risk.level);
  });
  assert('用例集覆盖到了"相遇落在采样区间内部"的情形', checked >= 4 && insideGaps >= 3,
    'checked=' + checked + ' insideGaps=' + insideGaps);
  assert('无漏判（无一例判蓝）', missed === 0, 'missed=' + missed);
}

console.log('--- 2) 奇步死亡归宿点必须补记 ---');
{
  const bodies = scene(250, 300, 0, 0.6);
  const sim = predictor.simulateFuture(bodies, { duration: 6 });
  const tr = truthHit(bodies, 2, 1 / 240, 6);
  assert('该场景确实会相撞（前置）', tr.hit === true);
  // 归宿点判据：路径末点与"相撞瞬间的接触位置"相距不超过一个采样位移 + 半径，
  // 换句话说，路径确实延伸到了接触点附近，而不是早早在判死前一个采样格就截断。
  const shieldPath = sim.paths[2];
  const rockPath = sim.paths[1];
  const last = shieldPath[shieldPath.length - 1];
  // 用细步长复现相撞瞬间的双方位置
  const clones = bodies.map(function (b) { return Object.assign({}, b); });
  let hitPos = null;
  const dtf = 1 / 240;
  for (let s = 0; s < Math.round(6 / dtf); s++) {
    physics.stepSystem(clones, dtf);
    if (Math.hypot(clones[2].x - clones[1].x, clones[2].y - clones[1].y) <=
        clones[1].radius + clones[2].radius) { hitPos = { x: clones[2].x, y: clones[2].y }; break; }
  }
  assert('细步长复现到相撞位置（前置）', !!hitPos);
  const distToHit = hitPos ? Math.hypot(last.x - hitPos.x, last.y - hitPos.y) : Infinity;
  const budget = 250 * sim.sampleDt + bodies[2].radius;   // 一个采样格的位移 + 自身半径
  assert('星体路径末点已延伸到相撞处（差值在一个采样位移+自身半径内）',
    distToHit <= budget, 'dist=' + distToHit.toFixed(1) + ' budget=' + budget.toFixed(1));
  assert('陨石路径同样补记到归宿点', rockPath.length >= shieldPath.length - 1);
}

console.log('--- 3) 判色与细步长真值一致（红/蓝两侧都不放水） ---');
{
  const star = { type: 'planet', mass: 8000, radius: 30, x: 640, y: 360,
                 vx: 0, vy: 0, immovable: true, isStar: true };
  // 正对母星冲入 → 红 + hitMother
  const direct = { type: 'asteroid', mass: 40, radius: 14, x: 800, y: 360, vx: -120, vy: 0 };
  const simDirect = predictor.simulateFuture([star, direct], { duration: 6 });
  const rDirect = predictor.evaluateRisk(simDirect, 1, star);
  assert('正面冲母星：判红 + hitMother', rDirect.level === 'red' && rDirect.hitMother === true,
    'level=' + rDirect.level);
  // 逐档偏移：判色必须与 1/240 细步长真值一致（引力弯折会让"看起来会擦肩"的陨石真的撞上，
  // 所以不能凭肉眼断言蓝，只能与真值对齐）
  let agree = 0, total = 0;
  [0, 20, 42, 70, 120, 200, 320].forEach(function (off) {
    const rock = { type: 'asteroid', mass: 40, radius: 14, x: 800, y: 360 + off,
                   vx: -120, vy: 0 };
    const bodies = [star, rock];
    const sim = predictor.simulateFuture(bodies, { duration: 6 });
    const risk = predictor.evaluateRisk(sim, 1, star);
    const tr = truthHit(bodies, 1, 1 / 240, 6);
    total++;
    const pred = risk.level !== 'blue';
    if (pred === tr.hit) agree++;
    else console.error('  偏差 off=' + off + ' pred=' + risk.level + ' truth=' + tr.hit);
  });
  assert('七档偏移判色与真值完全一致（' + agree + '/' + total + '）', agree === total,
    agree + '/' + total);
}

console.log('--- 4) 黑洞吞噬语义未变（不可动天体 → 绿） ---');
{
  const hole = { type: 'blackhole', mass: 2000, radius: 26, x: 500, y: 300,
                 vx: 0, vy: 0, immovable: true };
  const rock = { type: 'asteroid', mass: 40, radius: 14, x: 760, y: 300, vx: -150, vy: 0 };
  const sim = predictor.simulateFuture([hole, rock], { duration: 6 });
  const risk = predictor.evaluateRisk(sim, 1, null);
  assert('撞入黑洞：判绿 + captured', risk.level === 'green' && risk.captured === true,
    'level=' + risk.level + ' captured=' + risk.captured);
  // 从黑洞上方 120px 掠过 → 蓝
  const far = { type: 'asteroid', mass: 40, radius: 14, x: 760, y: 300 + 120, vx: -150, vy: 0 };
  const simFar = predictor.simulateFuture([hole, far], { duration: 6 });
  const riskFar = predictor.evaluateRisk(simFar, 1, null);
  assert('绕开黑洞：判蓝', riskFar.level === 'blue', 'level=' + riskFar.level);
}

console.log('--- 5) hitTime 精度（误差不超过一个采样间隔） ---');
{
  const star = { type: 'planet', mass: 8000, radius: 30, x: 640, y: 360,
                 vx: 0, vy: 0, immovable: true, isStar: true };
  const rock = { type: 'asteroid', mass: 40, radius: 14, x: 940, y: 360, vx: -200, vy: 0 };
  const bodies = [star, rock];
  const sim = predictor.simulateFuture(bodies, { duration: 6 });
  const risk = predictor.evaluateRisk(sim, 1, star);
  const tr = truthHit(bodies, 1, 1 / 240, 6);
  assert('命中产生 hitTime', risk.hitTime > 0, 'hitTime=' + risk.hitTime);
  assert('hitTime 与真值相差 ≤ 一个采样间隔',
    Math.abs(risk.hitTime - tr.at) <= sim.sampleDt + 1e-9,
    'hitTime=' + risk.hitTime.toFixed(3) + ' truth=' + tr.at.toFixed(3));
  assert('hitTime 不超过预测窗口', risk.hitTime <= physics.PREDICT_DUR);
}

console.log('\n' + (bad === 0
  ? '=== 预测碰撞精度测试全部通过（' + ok + ' 条） ==='
  : '=== 预测碰撞精度测试存在失败：' + bad + ' / ' + (ok + bad) + ' ==='));
process.exit(bad === 0 ? 0 : 1);
