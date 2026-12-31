/*
 * predictor.js —— 《星盾防线》轨迹预测（成员1）
 * 整系统前向 N 体模拟（simulateFuture）：把当前所有天体整体克隆后，用与真实游戏
 * 相同的 stepSystem 向前演化，记录每个天体轨迹；因与真实积分一致，预测线不会"飘忽"。
 * 拖拽时把虚影星体拼入系统一并模拟，使预览线与放置后实际轨迹严格一致。
 *
 * 性能红线：星体数 N>50 时缩短预测时长；预测内部用细步长 PREDICT_DT(0.05s) 积分，
 * 再按 sampleEvery 降采样输出（保真且不过慢）。
 *
 * 导出（全局命名空间 predictor.xxx）：
 *   predictor.simulateFuture(bodies, {duration, dt}) → {paths:[{x,y}...], bodies, sampleDt}
 *   predictor.evaluateRisk(sim, ownerIndex, star)
 *        → {level, path(已按碰撞点截断), endX, endY, captured, hitMother, hitTime}
 *      hitTime：预测撞上母星的时间(秒)，未命中为 0（撞母星预警用）
 *      sim 为 simulateFuture 的返回值；碰撞检测使用与预测线同一时刻、同步演化的
 *      其它天体未来位置（而非当前静止快照），修正在多运动天体下预测线判色失真的问题。
 */

(function (global) {
  'use strict';

  // 依赖 physics（同页面已加载）。若独立运行则兜底取全局。
  const physics = global.physics;

  // 相对运动版碰撞检测（M15）：本天体沿 p0→p1 移动，目标沿 q0→q1 移动，
  // 两者在同一采样区间内**都在动**，故区间内任一时刻的相对位移是 u 的线性函数。
  // 求 |(p0 + u·dp) − (q0 + u·dq)| = rr 在 u∈[0,1] 上的最小解，返回 u（起点已在圈内返回 0），
  // 无解返回 null。旧实现只用目标"区间起点的静止圆"去检测整段位移：当目标在 0.1s 采样
  // 间隔内位移大于撞击半径（高速陨石/Boss 很常见），双方会在区间**中间**相遇，而两个采样
  // 时刻彼此都还没到撞击点 → 预测线判蓝、实际却撞毁（预测线"穿模"）。本函数把目标的区间
  // 位移一并计入，等价于把"静止圆 vs 线段"升级为"动圆 vs 动点"，复杂度仍是 O(1)。
  // 注：q1 === q0 时自动退化为原来的"线段 vs 静止圆"语义，旧行为被完整包含。
  function segSegEntry(p0, p1, q0, q1, rr) {
    const dx = p0.x - q0.x, dy = p0.y - q0.y;          // 区间起点相对位移
    const ddx = (p1.x - p0.x) - (q1.x - q0.x);         // 区间内相对位移的变化量
    const ddy = (p1.y - p0.y) - (q1.y - q0.y);
    const a = ddx * ddx + ddy * ddy;
    const r2 = rr * rr;
    if (a < 1e-12) return (dx * dx + dy * dy <= r2) ? 0 : null;  // 相对静止：区间内不变
    const b = 2 * (dx * ddx + dy * ddy);
    const c = dx * dx + dy * dy - r2;
    let disc = b * b - 4 * a * c;
    if (disc < 0) return null;
    disc = Math.sqrt(disc);
    const u1 = (-b - disc) / (2 * a);                  // 首次达到 rr 的时刻
    const u2 = (-b + disc) / (2 * a);
    if (u1 >= 0 && u1 <= 1) return u1;
    if (u1 < 0 && u2 >= 0) return 0;                   // 起点已在圈内 → 入口即起点
    return null;
  }

  /* ============ 整系统前向 N 体模拟（精确提示线用） ============ */
  // 把当前所有星体整体克隆后，用与真实游戏相同的 stepSystem 向前推进 duration 秒，
  // 记录每个星体的轨迹。由于是全系统真实演化（含引力互扰、合并、撞星），
  // 预测线会与星体实际运行高度一致，不会"飘忽"。
  // 返回 { paths:[{x,y}...] }，与传入 bodies 顺序一一对应（含母星，母星为单点）。
  //
  // v1.24：可选第三参 scratch（见 createScratch）——传入时全部中间对象池化复用，
  // 不传时与旧版逐位等价（全新分配）。
  function simulateFuture(bodies, opts, scratch) {
    opts = opts || {};
    const dt = (opts.dt != null) ? opts.dt : physics.PREDICT_DT;
    let duration = (opts.duration != null) ? opts.duration : physics.PREDICT_DUR;
    const N = bodies.length;
    // 性能红线：天体较多时按 PREDICT_DUR 为基准缩短预测时长（不再硬编码 5s，M5）
    if (N > 50) duration = Math.max(2, physics.PREDICT_DUR - (N - 50) * 0.1);

    // 降采样：每 sampleEvery 步记录一个轨迹点，兼顾"细步长高保真"与"绘制不过密"。
    const sampleEvery = (opts.sampleEvery != null) ? opts.sampleEvery : 2;

    const pooled = !!(scratch && Array.isArray(scratch.clones));
    let clones, paths, prevDead, aabbs;
    let pcur = 0;                                   // 池化采样点游标（每次调用从头开始）
    if (pooled) {
      clones = scratch.clones; paths = scratch.paths;
      prevDead = scratch.prevDead; aabbs = scratch.aabbs;
      // 克隆池：逐键覆盖 + 删掉上一轮残留的键（上一轮天体可能带 dead/trail/vertices 等，本轮没有）
      for (let i = 0; i < N; i++) {
        let c = clones[i];
        if (!c) c = clones[i] = {};
        const src = bodies[i];
        for (const k in c) { if (!Object.prototype.hasOwnProperty.call(src, k)) delete c[k]; }
        for (const k in src) c[k] = src[k];
      }
      clones.length = N;
      prevDead.length = N;
      paths.length = N;
      for (let i = 0; i < N; i++) {
        let p = paths[i];
        if (!p) p = paths[i] = [];
        p.length = 0;
        let pt = scratch.points[pcur];
        if (!pt) pt = scratch.points[pcur] = { x: 0, y: 0 };
        pcur++;
        pt.x = clones[i].x; pt.y = clones[i].y;
        p.push(pt);
        prevDead[i] = clones[i].dead;              // 上一步是否已死
      }
      aabbs.length = N;
    } else {
      // 浅克隆整系统（星体为纯数据对象、无方法，浅拷贝即可，绝不污染真实 state）
      clones = bodies.map(function (b) { return Object.assign({}, b); });
      paths = clones.map(function (c) { return [{ x: c.x, y: c.y }]; });
      prevDead = clones.map(function (c) { return c.dead; });  // 上一步是否已死
    }

    const steps = Math.max(1, Math.round(duration / dt));
    for (let s = 1; s <= steps; s++) {
      physics.stepSystem(clones, dt);          // 与真实游戏同一积分器（细步长→高保真）
      const sampled = (s % sampleEvery === 0);
      for (let i = 0; i < clones.length; i++) {
        const c = clones[i];
        if (prevDead[i]) continue;             // 早已死亡的天体不再记录（避免重复冻结点）
        // 采样点照常记录；另外"本步刚死"的归宿点**无论是否为采样步都必须补记**（M15）：
        // 否则高速相遇点若落在两个采样步之间（sampleEvery=2，奇步），双双判死时最后一段
        // 轨迹会整体丢失，evaluateRisk 看不到相遇 → 预测线判蓝、实际却撞毁。
        if (sampled || c.dead) {
          let pt;
          if (pooled) {
            pt = scratch.points[pcur];
            if (!pt) pt = scratch.points[pcur] = { x: 0, y: 0 };
            pcur++;
            pt.x = c.x; pt.y = c.y;
          } else {
            pt = { x: c.x, y: c.y };
          }
          paths[i].push(pt);
        }
      }
      for (let i = 0; i < clones.length; i++) prevDead[i] = clones[i].dead;
    }
    // 每条路径的包围盒（M3 空间剪枝用）：整条轨迹的 AABB，一次 O(N·P) 计算，
    // 供 evaluateRisk 先用"包围盒不相交 → 整条跳过"排除绝大多数天体对，
    // 把逐段圆检测从 O(N²·P) 降到"少量候选 + 精确检测"。
    const boxCount = clones.length;
    if (!pooled) aabbs = new Array(boxCount);
    for (let i = 0; i < boxCount; i++) {
      const p = paths[i];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let k = 0; k < p.length; k++) {
        const q = p[k];
        if (q.x < minX) minX = q.x;
        if (q.x > maxX) maxX = q.x;
        if (q.y < minY) minY = q.y;
        if (q.y > maxY) maxY = q.y;
      }
      if (pooled) {
        let box = aabbs[i];
        if (!box) box = aabbs[i] = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
        box.minX = minX; box.minY = minY; box.maxX = maxX; box.maxY = maxY;
      } else {
        aabbs[i] = { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
      }
    }
    // 返回：全部天体路径 paths、原始 bodies（供按索引发掘碰撞特征）、相邻点真实时间间隔 sampleDt
    return { paths: paths, bodies: bodies, sampleDt: sampleEvery * dt, aabbs: aabbs };
  }

  /* ============ 零分配工作区（v1.24） ============ */
  // 提示线每帧都要对整系统做一次前向模拟。实测高负载（61 体）下一次 simulateFuture 要新建
  // 61 个克隆 + 约 3700 个轨迹点对象 + 61 个包围盒，evaluateRisk 还要再建 60 个候选数组与结果对象
  // —— 全是「本次调用 → 立即消费」的临时对象，没有跨帧保留的价值（整帧 GC 摊还约 0.2ms）。
  // 工作区把这些对象池化复用：调用方显式持有并传入，并须保证返回值只在本帧内使用
  // （下一次对同一工作区的调用会原地覆盖这些数组与对象）。
  // 不传 scratch 时仍走全新分配路径：公共 API 的语义与别名安全完全不变
  // （测试、探针与既有调用方可以继续持有 sim / risk 结果）。
  function createScratch() {
    return { clones: [], paths: [], points: [], aabbs: [], prevDead: [],
             candidates: [], entry: { x: 0, y: 0 }, outPath: [], risk: null };
  }

  /* ============ 风险评估：三色 + 轨迹截断 ============ */
  // sim: simulateFuture 的返回值；ownerIndex: 该路径在 paths/bodies 中的索引；star: 母星 Body。
  // 返回 {level:'blue'|'red'|'green', path(已按碰撞点截断), endX, endY, captured, hitMother}
  //   绿：预测轨迹将被某黑洞（不可动天体）吞噬
  //   红：预测轨迹将撞上母星 或 撞上其它星体（轨迹被阻断）
  //   蓝：其余（安全 / 引力弹弓）
  // 关键修复：
  //   1) 碰撞检测使用"与预测线同一步、同步演化的其它天体未来位置"（取 paths[k][i]），
  //      而非当前静止快照，修正多运动天体下预测线判色失真（原 bug：应红却蓝 / 误报红）；
  //   2) 黑洞吞噬判定半径 = 黑洞半径 + 自身半径（与 stepSystem 一致，原只比黑洞半径→永为蓝）；
  //   3) 沿路径逐段求"入口点"并从碰撞点截断轨迹，避免画穿天体还被判可通行（整段检测防隧穿）；
  //   4) 删除"末端点落在母星 2R 内即无条件标红"的启发式——擦边/转向也会中招，误导玩家。
  // v1.24：可选第四参 scratch（见 createScratch）——候选表 / 入口点 / 截断路径 / 结果对象
  // 全部从工作区复用；不传时与旧版逐位等价（全新分配）。
  function evaluateRisk(sim, ownerIndex, star, scratch) {
    const paths = sim.paths;
    const bodies = sim.bodies;
    const owner = bodies[ownerIndex];
    const ownerPath = paths[ownerIndex];
    const ownerR = (owner && owner.radius) ? owner.radius : 0;
    let collideIdx = -1, entry = null, level = 'blue', captured = false, hitMother = false;

    // 空间剪枝（M3）：先用整条路径的包围盒排除不可能相交的天体。
    // 判定依据：若两者轨迹存在任意一次碰撞，则对方轨迹上必存在一点落入
    // 「本天体轨迹包围盒外扩 rr」之内 → 包围盒不相交即可安全跳过（无漏判）。
    const aabbs = sim.aabbs;
    const ownerBox = aabbs ? aabbs[ownerIndex] : null;
    const candidates = (scratch && Array.isArray(scratch.candidates)) ? scratch.candidates : [];
    candidates.length = 0;
    for (let k = 0; k < bodies.length; k++) {
      if (k === ownerIndex) continue;
      const o = bodies[k];
      if (!paths[k]) continue;
      if (o.immovable && owner && owner.immovable) continue;  // 两不可动天体互不作用
      if (ownerBox && aabbs[k]) {
        const ob = aabbs[k];
        const rr = o.radius + ownerR;
        if (ob.maxX + rr < ownerBox.minX || ob.minX - rr > ownerBox.maxX ||
            ob.maxY + rr < ownerBox.minY || ob.minY - rr > ownerBox.maxY) continue;
      }
      candidates.push(k);
    }

    // 沿路径逐段找最早碰撞（最先发生者决定颜色与截断点）
    // 第 i 段（path[i]→path[i+1]）与目标同一区间（paths[k][i]→paths[k][i+1]）配对。
    // 双方都在动，故用相对运动求解（M15）：若只取目标区间起点的静止圆，高速来袭体在
    // 采样区间中间相遇就会被漏判成"可通行"。
    let entryU = 0;
    for (let i = 0; i < ownerPath.length - 1; i++) {
      const p0 = ownerPath[i], p1 = ownerPath[i + 1];
      let bestU = Infinity, bestK = -1;
      for (let ci = 0; ci < candidates.length; ci++) {
        const k = candidates[ci];
        const o = bodies[k];
        const op = paths[k];
        if (!op || i >= op.length) continue;     // 该天体此刻已提前死亡/无坐标，跳过
        const q0 = op[i];
        const q1 = (i + 1 < op.length) ? op[i + 1] : q0;  // 末段无后继点 → 视为区间内静止
        const rr = o.radius + ownerR;            // 真实碰撞阈值（两球表面接触）
        const u = segSegEntry(p0, p1, q0, q1, rr);
        if (u === null) continue;
        if (u < bestU) { bestU = u; bestK = k; }  // 同段多个候选 → 取最早相遇者
      }
      if (bestK >= 0) {
        const o = bodies[bestK];
        collideIdx = i;
        entryU = bestU;
        // 入口点取本天体在该区间 u 处的位置（插值），而非目标采样点，截断才落在真实接触面
        if (scratch && scratch.entry) {
          entry = scratch.entry;
          entry.x = p0.x + (p1.x - p0.x) * bestU;
          entry.y = p0.y + (p1.y - p0.y) * bestU;
        } else {
          entry = { x: p0.x + (p1.x - p0.x) * bestU, y: p0.y + (p1.y - p0.y) * bestU };
        }
        if (o.isStar)         { level = 'red';  hitMother = true; }
        else if (o.immovable) { level = 'green'; captured = true; }
        else                  { level = 'red'; }
        break;
      }
    }

    let outPath, endX, endY;
    if (collideIdx >= 0) {
      if (scratch && Array.isArray(scratch.outPath)) {
        outPath = scratch.outPath;
        outPath.length = collideIdx + 1;
        for (let q = 0; q <= collideIdx; q++) outPath[q] = ownerPath[q];
        outPath.push(entry);
      } else {
        outPath = ownerPath.slice(0, collideIdx + 1);
        outPath.push(entry);    // 截到进入碰撞圈的那一点，避免画穿天体
      }
      endX = entry.x; endY = entry.y;
    } else {
      outPath = ownerPath;
      const e = ownerPath[ownerPath.length - 1];
      endX = e.x; endY = e.y;
    }

    // hitTime：预测撞上母星的游戏时刻（秒，0 表示不撞）。供撞母星预警（P0-3）显示倒计时；
    // 纯附加字段，不影响既有判定与其它返回值的语义/精度。
    // M15：命中发生在区间内部时按 entryU 细分，倒计时不再整体延后一个采样步。
    const hitTime = hitMother ? (collideIdx + entryU) * sim.sampleDt : 0;
    if (scratch) {
      let r = scratch.risk;
      if (!r) r = scratch.risk = {};
      r.level = level; r.path = outPath; r.endX = endX; r.endY = endY;
      r.captured = captured; r.hitMother = hitMother; r.hitTime = hitTime;
      return r;
    }
    return { level: level, path: outPath, endX: endX, endY: endY,
             captured: captured, hitMother: hitMother, hitTime: hitTime };
  }

  /* ============ 导出 ============ */
  const predictor = {
    simulateFuture: simulateFuture,
    evaluateRisk: evaluateRisk,
    createScratch: createScratch,
  };

  global.predictor = predictor;
  if (typeof module !== 'undefined' && module.exports) module.exports = predictor;
})(typeof window !== 'undefined' ? window : globalThis);
