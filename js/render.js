(function (global) {
  'use strict';

  let dpr = 1;
  const GLOW = 'rgba(120,170,255,0.85)';
  // 缓存 canvas 上下文：render() 每帧调用，getContext 没必要每帧走一遍查找
  let cachedCanvas = null;
  let cachedCtx = null;
  function contextOf(canvas) {
    if (canvas !== cachedCanvas) {
      cachedCanvas = canvas;
      cachedCtx = canvas.getContext('2d');
    }
    return cachedCtx;
  }

  // 引力场流线缓存
  let fieldLines = [];   // {x,y,dx,dy,strength}
  let fieldTimer = 0;

  // 「减少动效」的**画布侧**口径（M18）：CSS 只能降级 DOM 动画，而游戏的主运动源全在 canvas —
  // 屏震（整屏位移）、全屏闪白/闪红（频闪）、母星受击震缩（缩放抖动），这些恰恰是
  // 动效敏感与光敏性用户最在意的部分。此前 reduceMotion 只写了 html[data-motion]，canvas 完全没读它。
  // 双通道与 css/motion.css 保持一致：游戏内设置 或 系统 prefers-reduced-motion 任一成立即降级。
  // 系统偏好缓存一次并监听变化（matchMedia 每帧查询虽不贵，但没必要）；取不到时按"未降级"处理。
  let osReduced = null;
  function osPrefersReduced() {
    if (osReduced !== null) return osReduced;
    osReduced = false;
    try {
      if (typeof window.matchMedia !== 'function') return osReduced;
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      osReduced = !!(mq && mq.matches);
      // 系统偏好运行中切换时同步（部分环境无 addEventListener，退回 addListener / 忽略）
      if (mq) {
        const onChange = function (e) { osReduced = !!(e && e.matches); };
        if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
        else if (typeof mq.addListener === 'function') mq.addListener(onChange);
      }
    } catch (e) { osReduced = false; }
    return osReduced;
  }
  function motionReduced(state) {
    return !!(state && state.reduceMotion) || osPrefersReduced();
  }

  // 画布尺寸口径（M9）：canvas.width 按整数存储，而 innerWidth * devicePixelRatio 可能是小数
  // （Windows 125% / 150% 缩放 + 奇数视口宽度即为常态）。原先用浮点值直接比较，会永远不等，
  // 导致每帧都进 resize()，而给 canvas.width 赋值会清空画布并重置上下文状态——高 DPI 下白耗一帧绘制。
  // 这里统一取整后再比较，保证「尺寸未变则不动」。
  function targetSize() {
    const d = window.devicePixelRatio || 1;
    return {
      d: d,
      w: Math.floor(window.innerWidth * d),
      h: Math.floor(window.innerHeight * d),
    };
  }
  function resize(canvas) {
    const t = targetSize();
    // 三重判等：DPR 与像素尺寸都没变才跳过。给 canvas.width 赋值会清空画布并重置上下文
    // 状态，所以这里必须挡住「浮点比较永远不等」导致的每帧重建。
    if (dpr === t.d && canvas.width === t.w && canvas.height === t.h) return;
    dpr = t.d;
    canvas.width = t.w;
    canvas.height = t.h;
  }

  function rebuildField(state) {
    const W = window.innerWidth, H = window.innerHeight;
    const spacing = 90;        // 网格间距（稀疏，不抢眼）
    const stepLen = 26;        // 每条流线长度
    fieldLines = [];
    // 引力场流线的质量源：排除来袭威胁（它们在动、且多数质量小），
    // 场景天体与玩家星体都参与（它们的引力正是玩家要读的信息）
    const masses = state.bodies.filter(b => !physics.isThreat(b));
    for (let gx = spacing / 2; gx < W; gx += spacing) {
      for (let gy = spacing / 2; gy < H; gy += spacing) {
        const f = physics.fieldAt(masses, gx, gy);
        const mag = Math.hypot(f.x, f.y);
        if (mag < 8) continue;           // 太弱不画
        const ux = f.x / mag, uy = f.y / mag;
        // 沿力方向画一小段流线
        fieldLines.push({
          x: gx, y: gy,
          ex: gx + ux * stepLen, ey: gy + uy * stepLen,
          strength: clamp01(mag / 600),
        });
      }
    }
  }

  function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

  function drawField(ctx, state) {
    fieldTimer -= 1;
    if (fieldTimer <= 0) { rebuildField(state); fieldTimer = 6; }
    ctx.save();
    ctx.lineWidth = 1;
    for (const l of fieldLines) {
      const alpha = 0.05 + l.strength * 0.10;   // 极淡
      ctx.strokeStyle = `rgba(130,170,230,${alpha})`;
      ctx.beginPath();
      ctx.moveTo(l.x, l.y);
      ctx.lineTo(l.ex, l.ey);
      ctx.stroke();
      // 末端小箭头，方向清晰
      const ang = Math.atan2(l.ey - l.y, l.ex - l.x);
      const ah = 3.2;
      ctx.beginPath();
      ctx.moveTo(l.ex, l.ey);
      ctx.lineTo(l.ex - ah * Math.cos(ang - 0.5), l.ey - ah * Math.sin(ang - 0.5));
      ctx.moveTo(l.ex, l.ey);
      ctx.lineTo(l.ex - ah * Math.cos(ang + 0.5), l.ey - ah * Math.sin(ang + 0.5));
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawBody(ctx, b, t, state) {
    if (b.type === 'planet') {
      // 震缩：半径抖动 + 红光。减少动效时去掉抖动（缩放属最易引发不适的动效），
      // 但保留红光——那是不带位移的状态提示，属于该保留的可读性反馈。
      const punch = (state && state.planetPunch) || 0;
      const jitter = (punch > 0 && !motionReduced(state)) ? (Math.sin(t * 30) * 0.08 * punch) : 0;
      const r = b.radius * (1 + jitter);
      // 受击红光
      if (punch > 0) {
        const grd = ctx.createRadialGradient(b.x, b.y, 4, b.x, b.y, r * 2.4);
        grd.addColorStop(0, '#ff9b9b');
        grd.addColorStop(0.4, '#ff5d5d');
        grd.addColorStop(1, 'rgba(150,30,30,0)');
        ctx.fillStyle = grd;
        ctx.beginPath();
        ctx.arc(b.x, b.y, r * 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
      const grd = ctx.createRadialGradient(b.x, b.y, 4, b.x, b.y, r * 2.4);
      grd.addColorStop(0, '#bfe0ff');
      grd.addColorStop(0.4, '#5b8fd6');
      grd.addColorStop(1, 'rgba(30,60,110,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(b.x, b.y, r * 2.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = punch > 0.4 ? '#ffb0b0' : '#dff0ff';
      ctx.beginPath();
      ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
      ctx.fill();
    } else if (b.type === 'blackhole') {
      // 玩家黑洞 fading 动画：半径收缩 + 紫色脉冲
      let r = b.radius;
      let alphaBoost = 0;
      if (b.fading && b.fadeLife != null) {
        // fadeLife 从 1.5 → 0，收缩
        const t = clamp01(b.fadeLife / 1.5);
        r = b.radius * (0.6 + 0.4 * t);          // 收缩到 60%
        alphaBoost = (1 - t) * 0.5;
      }
      // 剩余时间紫色脉冲（最后 5 秒）。剩余寿命由 game 按游戏时钟维护（M1），
      // 渲染端只读取，不再用墙钟换算。
      const remaining = Number.isFinite(b.lifeRemaining) ? Math.max(0, b.lifeRemaining) : 0;
      const pulse = remaining > 0 && remaining <= 5
        ? 0.3 + 0.3 * Math.abs(Math.sin(t * 12))
        : 0;

      ctx.fillStyle = '#0a0d18';
      ctx.beginPath();
      ctx.arc(b.x, b.y, r + 6, 0, Math.PI * 2);
      ctx.fill();
      const ring = ctx.createRadialGradient(b.x, b.y, r, b.x, b.y, r + 8);
      ring.addColorStop(0, `rgba(150,120,255,${0.9 + alphaBoost + pulse})`);
      ring.addColorStop(1, 'rgba(150,120,255,0)');
      ctx.strokeStyle = ring;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(b.x, b.y, r + 4, 0, Math.PI * 2);
      ctx.stroke();
    } else if (b.type === 'star') {
      const grd = ctx.createRadialGradient(b.x, b.y, 2, b.x, b.y, b.radius * 2);
      grd.addColorStop(0, '#fff3c4');
      grd.addColorStop(0.5, 'rgba(255,200,90,0.6)');
      grd.addColorStop(1, 'rgba(255,180,60,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius * 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffe9a8';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fill();
    } else if (b.type === 'asteroid') {
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.rotation || 0);
      ctx.fillStyle = '#8a96ad';
      ctx.strokeStyle = '#c2ccdf';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      const verts = b.vertices || [];
      for (let i = 0; i < verts.length; i++) {
        const a = (i / verts.length) * Math.PI * 2;
        const rr = b.radius * (verts[i] || 1);
        const px = Math.cos(a) * rr, py = Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    } else if (b.type === 'comet') {
      // 尾迹
      if (b.trail && b.trail.length > 1) {
        ctx.strokeStyle = 'rgba(255,200,120,0.5)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(b.trail[0].x, b.trail[0].y);
        for (let i = 1; i < b.trail.length; i++) ctx.lineTo(b.trail[i].x, b.trail[i].y);
        ctx.stroke();
      }
      const grd = ctx.createRadialGradient(b.x, b.y, 1, b.x, b.y, b.radius * 2.2);
      grd.addColorStop(0, '#fff');
      grd.addColorStop(0.4, 'rgba(255,190,90,0.8)');
      grd.addColorStop(1, 'rgba(255,150,60,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius * 2.2, 0, Math.PI * 2);
      ctx.fill();
    } else if (b.type === 'splitter' || b.type === 'splitChild') {
      // 分裂彗星 / 子体：彗星外观 + 横向分叉短线预示分裂
      if (b.trail && b.trail.length > 1) {
        ctx.strokeStyle = b.type === 'splitChild' ? 'rgba(255,220,160,0.4)' : 'rgba(255,200,120,0.5)';
        ctx.lineWidth = b.type === 'splitChild' ? 1.4 : 2;
        ctx.beginPath();
        ctx.moveTo(b.trail[0].x, b.trail[0].y);
        for (let i = 1; i < b.trail.length; i++) ctx.lineTo(b.trail[i].x, b.trail[i].y);
        ctx.stroke();
      }
      ctx.fillStyle = b.type === 'splitChild' ? '#ffe0a0' : '#fff3c4';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fill();
      if (b.type === 'splitter') {
        ctx.strokeStyle = 'rgba(255,200,120,0.8)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x + 10, b.y - 10);
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - 10, b.y + 10);
        ctx.stroke();
      }
    } else if (b.type === 'disturber') {
      // 引力干扰体：紫色核心 + 周期性扩散环（提示脉冲作用范围）
      const grd = ctx.createRadialGradient(b.x, b.y, 1, b.x, b.y, b.radius * 2);
      grd.addColorStop(0, '#f3d9ff');
      grd.addColorStop(0.45, 'rgba(160,90,230,0.75)');
      grd.addColorStop(1, 'rgba(80,30,130,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius * 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#3a1a5c';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fill();
      drawPulseRings(ctx, b, 0.5, 0.55);
    } else if (b.type === 'boss') {
      // Boss：暗紫核心 + 亮边描边，尺寸随剩余段数收缩（受击当帧描边转白）
      const hp = Number.isFinite(b.hp) ? b.hp : 1;
      const hpMax = Number.isFinite(b.hpMax) ? b.hpMax : Math.max(hp, 1);
      const ratio = Math.max(0.45, Math.min(1, hp / hpMax));
      const r = b.radius * (0.8 + 0.2 * ratio);
      const grd = ctx.createRadialGradient(b.x, b.y, 2, b.x, b.y, r * 1.7);
      grd.addColorStop(0, '#f0c8ff');
      grd.addColorStop(0.5, 'rgba(150,80,220,0.8)');
      grd.addColorStop(1, 'rgba(60,20,90,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(b.x, b.y, r * 1.7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#2a1240';
      ctx.beginPath();
      ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = b.hpDrop > 0 ? '#ffffff' : '#d9a6ff';
      ctx.lineWidth = 2.4;
      ctx.stroke();
    } else if (b.type === 'companion') {
      // 伴星：暖白核心 + 轨道环（场景静物）
      const grd = ctx.createRadialGradient(b.x, b.y, 2, b.x, b.y, b.radius * 2);
      grd.addColorStop(0, '#fff6d8');
      grd.addColorStop(0.5, 'rgba(255,214,140,0.55)');
      grd.addColorStop(1, 'rgba(255,190,90,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius * 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffeec2';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,226,138,0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius + 12, 0, Math.PI * 2);
      ctx.stroke();
    } else if (b.type === 'well' || b.type === 'gravityWell') {
      // 引力井（场景）/ 道具引力井：深蓝 vs 青蓝旋涡
      const isProp = b.type === 'gravityWell';
      const grd = ctx.createRadialGradient(b.x, b.y, 1, b.x, b.y, b.radius * 2.2);
      grd.addColorStop(0, isProp ? '#bff2ff' : '#9fd0ff');
      grd.addColorStop(0.5, isProp ? 'rgba(60,190,220,0.7)' : 'rgba(40,90,180,0.7)');
      grd.addColorStop(1, 'rgba(10,20,50,0)');
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius * 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#08122a';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = isProp ? 'rgba(140,240,255,0.8)' : 'rgba(120,180,255,0.6)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius + 5, 0, Math.PI * 2);
      ctx.stroke();
    } else if (b.type === 'obstacle') {
      // 乱流障碍：灰岩多边形（复用陨石顶点风格，更暗更静）
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.rotation || 0);
      ctx.fillStyle = '#5a6478';
      ctx.strokeStyle = '#8b95a8';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      const verts = b.vertices || [];
      for (let i = 0; i < verts.length; i++) {
        const a = (i / verts.length) * Math.PI * 2;
        const rr = b.radius * (verts[i] || 1);
        const px = Math.cos(a) * rr, py = Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    } else if (b.type === 'pulsar') {
      // 脉冲源：紫色同心脉冲
      ctx.fillStyle = '#2b1642';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fill();
      drawPulseRings(ctx, b, 0.45, 0.4);
    }
  }

  // 周期脉冲的可视化：按墙钟相位画 2 圈扩散环（纯表现，不影响物理与预测）
  function drawPulseRings(ctx, b, speed, alpha) {
    const R = physics.PULSE_RADIUS || 260;
    const now = performance.now() / 1000;
    ctx.strokeStyle = 'rgba(200,155,255,' + alpha + ')';
    ctx.lineWidth = 1.2;
    for (let k = 0; k < 2; k++) {
      const phase = (now * speed + k * 0.5) % 1;
      ctx.globalAlpha = (1 - phase) * 0.7;
      ctx.beginPath();
      ctx.arc(b.x, b.y, R * phase, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  function render(canvas, state) {
    resize(canvas);          // 尺寸/DPR 变化才真正重建（幂等，见 resize 内部判等）
    const ctx = contextOf(canvas);
    if (!ctx) return;                       // 上下文不可用（极端环境）时安全退出
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 背景
    ctx.fillStyle = '#05070d';
    ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);

    // 屏震（减少动效时整屏位移直接取消；震感的等价提示由母星红光与 HUD 血条告警承担）
    const reduced = motionReduced(state);
    ctx.save();
    if (state.shake > 0 && !reduced) {
      const s = state.shake;
      ctx.translate((Math.random() - 0.5) * s, (Math.random() - 0.5) * s);
    }

    // 引力场流线（绘制在背景之上、星体之下）
    drawField(ctx, state);

    // 预测轨迹 + 撞母星预警：两者由 predictorRenderer 内部那一次前向积分同时产出
    if ((state.showHint || state.showWarnings) && state.gameStarted && !state.gameOver
        && typeof predictorRenderer !== 'undefined' && predictorRenderer) {
      predictorRenderer.renderTrajectories(state);
    } else if (state.threatWarnings && state.threatWarnings.length) {
      state.threatWarnings.length = 0;      // 关闭开关/结算后清空，避免残影
    }

    // 星体
    for (const b of state.bodies) drawBody(ctx, b, performance.now() / 1000, state);

    // 选中光环（P1-B）：点选场上星体后的可操作提示。
    // 仅用独立 ctx 方法（禁止链式渐变）；选中目标已离场时直接跳过。
    const sel = state.selectedBody;
    if (sel && state.bodies.indexOf(sel) >= 0) {
      const t = performance.now() / 1000;
      const pulse = 0.5 + 0.5 * Math.sin(t * 7.85);        // 约 0.8s 周期
      const r = (sel.radius || 12) + 7 + pulse * 3;
      ctx.save();
      ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(59,155,255,' + (0.85 - pulse * 0.35).toFixed(2) + ')';
      ctx.lineWidth = 1.6 + pulse * 0.8;
      ctx.beginPath();
      ctx.arc(sel.x, sel.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      // 布局协同范围与加成（v1.11）：选中玩家星体时显示其协同判定半径与当前加成。
      // 只读 body 上的 synergy* 字段（由 physics 每步写入），不在此处做任何物理计算。
      if (sel.type === 'star' && Number.isFinite(sel.synergyMul) && sel.synergyBonus > 0
          && typeof physics !== 'undefined' && physics.SYNERGY_RADIUS) {
        const pct = Math.round(sel.synergyBonus * 100);
        const r2 = physics.SYNERGY_RADIUS;
        ctx.save();
        ctx.setLineDash([5, 5]);
        ctx.strokeStyle = 'rgba(111,227,155,0.45)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(sel.x, sel.y, r2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        const label = '协同 +' + pct + '%';
        const ly = sel.y - (sel.radius || 12) - 12;
        ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(5,7,13,0.85)';
        ctx.strokeText(label, sel.x, ly);
        ctx.fillStyle = '#6fe39b';
        ctx.fillText(label, sel.x, ly);
        ctx.restore();
      }
    }

    // 拖放预测线（先把 placingStars 注入当前系统，模拟其轨迹）
    const ps = window.__placingStars;
    if (ps && ps.length && state.showHint && state.gameStarted && !state.gameOver) {
      if (typeof predictorRenderer !== 'undefined' && predictorRenderer
          && predictorRenderer.drawPlacementPrediction) {
        predictorRenderer.drawPlacementPrediction(state, ps);
      }
    }

    // 布防预览（未提交星体）
    if (ps && ps.length) {
      for (const s of ps) {
        if (s.forbidden) {
          ctx.strokeStyle = 'rgba(255,90,90,0.85)';
          ctx.lineWidth = 2;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.radius || 14, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
          continue;
        }
        // 按档位选色
        let color = 'rgba(255,220,120,0.7)';
        if (s.type === 'blackhole') color = 'rgba(200,155,255,0.85)';
        else if (s.type === 'star') color = 'rgba(255,236,180,0.85)';
        else if (s.type === 'mid') color = 'rgba(180,200,230,0.7)';
        else if (s.type === 'small') color = 'rgba(150,170,200,0.7)';
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);

        // 拖拽方向箭头（投掷向量可视化）
        const dx = s.dragDx || 0, dy = s.dragDy || 0;
        const dragLen = Math.hypot(dx, dy);
        if (dragLen > 6) {
          // 力度按比例放大（与 placeStar 中 DRAG_SPEED_SCALE 一致感）
          const speedPx = Math.min(dragLen * 1.6, 420);
          const scale = speedPx / dragLen;
          const ex = s.x + dx * scale * 0.18;   // 视觉长度缩到 0.18 比例（避免过长）
          const ey = s.y + dy * scale * 0.18;
          const ang = Math.atan2(ey - s.y, ex - s.x);
          // 强度线：随距离加粗变亮
          const intensity = Math.min(dragLen / 80, 1);
          ctx.lineWidth = 1.6 + intensity * 2.2;
          ctx.strokeStyle = `rgba(255,255,255,${0.5 + intensity * 0.4})`;
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.lineTo(ex, ey);
          ctx.stroke();
          // 箭头三角
          const ah = 7 + intensity * 4;
          ctx.fillStyle = `rgba(255,255,255,${0.6 + intensity * 0.35})`;
          ctx.beginPath();
          ctx.moveTo(ex, ey);
          ctx.lineTo(ex - ah * Math.cos(ang - 0.45), ey - ah * Math.sin(ang - 0.45));
          ctx.lineTo(ex - ah * Math.cos(ang + 0.45), ey - ah * Math.sin(ang + 0.45));
          ctx.closePath();
          ctx.fill();
          // 力度数字（可选；保留简洁：注释掉以免抢眼）
        }
      }
    }

    // 撞母星预警（P0-3）：红色脉动光环 + 撞击倒计时 + 连向母星的细红虚线。
    // 画在星体之后，压在最上层；只读 state.threatWarnings（由 predictorRenderer 每帧写入），
    // 不加任何额外积分。ctx 调用全部为独立方法（避免链式渐变，兼容降级上下文）。
    if (state.showWarnings && state.gameStarted && !state.gameOver
        && state.threatWarnings && state.threatWarnings.length) {
      const planet = state.bodies[0];
      const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 160);
      for (const w of state.threatWarnings) {
        const rr = (w.radius || 8) + 9 + pulse * 4;
        ctx.save();
        ctx.setLineDash([]);
        ctx.strokeStyle = 'rgba(255,59,59,' + (0.85 - pulse * 0.40).toFixed(2) + ')';
        ctx.lineWidth = 1.6 + pulse * 1.4;
        ctx.beginPath();
        ctx.arc(w.x, w.y, rr, 0, Math.PI * 2);
        ctx.stroke();
        if (planet && Number.isFinite(w.hitTime) && w.hitTime > 0) {
          ctx.strokeStyle = 'rgba(255,59,59,0.32)';
          ctx.lineWidth = 1;
          ctx.setLineDash([6, 6]);
          ctx.beginPath();
          ctx.moveTo(w.x, w.y);
          ctx.lineTo(planet.x, planet.y);
          ctx.stroke();
          ctx.setLineDash([]);
          // 倒计时数字：等宽字体 + 深色描边，亮背景星体上依然清晰
          const label = w.hitTime.toFixed(1) + 's';
          const ly = w.y - rr - 3;
          ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'rgba(5,7,13,0.85)';
          ctx.strokeText(label, w.x, ly);
          ctx.fillStyle = '#ff8a7a';
          ctx.fillText(label, w.x, ly);
        }
        ctx.restore();
      }
    }

    // 道具释放预览（P2）：激活道具后跟随指针显示影响半径（虚线圆 + 极淡填充）
    const ap = window.__activeProp;
    if (ap && state.gameStarted && !state.gameOver && Number.isFinite(ap.x)) {
      const r = ap.id === 'repulseWave' ? 320 : (ap.id === 'stasis' ? 240 : 170);
      ctx.save();
      ctx.strokeStyle = 'rgba(140,240,255,0.7)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([7, 6]);
      ctx.beginPath();
      ctx.arc(ap.x, ap.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(140,240,255,0.06)';
      ctx.fill();
      ctx.restore();
    }

    // 冲击波环（从母星位置扩散）
    if (state.shockwaves && state.shockwaves.length) {
      for (const w of state.shockwaves) {
        const a = clamp01(w.life / w.maxLife);
        ctx.strokeStyle = w.color.replace(/[\d.]+\)$/g, (a * 0.85).toFixed(2) + ')');
        ctx.lineWidth = 2 + (1 - a) * 4;
        ctx.beginPath();
        ctx.arc(w.x, w.y, w.radius, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 粒子
    for (const p of state.particles) {
      const a = clamp01(p.life / (p.maxLife || 0.8));
      ctx.fillStyle = p.color || '#fff';
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.restore();

    // 屏闪（覆盖全屏），在 ctx.restore() 之后画，不受屏震影响。
    // state.flashes 由 game.addFlash() 写入（红=母星受击、紫=黑洞吞噬/消失）。
    // 减少动效时不再整屏闪烁（频闪是光敏性风险的主要来源）；受击/吞噬的反馈
    // 仍由母星红光、HUD 血条告警与局部冲击波/粒子承担，状态可见性不受影响。
    if (!reduced && state.flashes && state.flashes.length) {
      for (const f of state.flashes) {
        const a = clamp01(f.life / (f.maxLife || 0.3)) * (f.intensity || 1);
        ctx.fillStyle = String(f.color || 'rgba(255,80,90,0.35)')
          .replace(/[\d.]+\)$/g, (a * 0.35).toFixed(2) + ')');
        ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);
      }
    }
  }

  global.render = render;
  global.addEventListener('resize', function () {
    const c = document.getElementById('game');
    if (c) resize(c);
  });
})(typeof window !== 'undefined' ? window : globalThis);
