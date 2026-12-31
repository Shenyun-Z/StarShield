/*
 * audio.js —— 《星盾防线》音效模块（零依赖 · Web Audio）
 * 浏览器自动播放策略：必须在用户首次交互后才能创建/恢复 AudioContext。
 *   → 在 input.js 的 mousedown 里调用 audio.unlock() 解锁。
 * 导出（全局 window.audio）：
 *   audio.init() / audio.unlock() / audio.play(name)
 * 音效名：
 *   'place' 放置星体（清脆短促）
 *   'boom'  陨石撞毁（噪声爆破 + 低音）
 *   'suck'  黑洞吸入（下滑音）
 *   'hit'   撞击母星（沉闷重击）
 *   'flee'  安全飞出边界（轻盈 pip）
 */
(function (global) {
  'use strict';

  let ctx = null;
  let enabled = true;
  // v1.13：主音量（0~1）。所有合成音先汇入 master gain 再送 destination，
  // 这样调音量不需要重建 AudioContext，也不影响单个音效的包络。
  // 取值由设置面板驱动（持久化在 starshield_settings.volume，本模块只负责应用）。
  let master = null;
  let volume = 0.8;

  // 读取本地音效开关（file:// 下个别浏览器可能限制，try 兜底）
  try { enabled = localStorage.getItem('starshield_audio') !== 'off'; }
  catch (e) { enabled = true; }

  // 创建 AudioContext（仅一次）
  function init() {
    if (ctx || !enabled) return;
    try {
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) { enabled = false; return; }
      ctx = new AC();
    } catch (e) {
      enabled = false;
    }
  }

  // 在用户首次交互时调用：创建并 resume（解锁自动播放限制）
  function unlock() {
    init();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(function () {});
    }
  }

  // 主音量节点（懒创建；创建失败时安全退回直连 destination，绝不因音量而丢音）
  function ensureMaster() {
    if (!ctx) return null;
    if (!master) {
      try {
        master = ctx.createGain();
        master.gain.value = volume;
        master.connect(ctx.destination);
      } catch (e) {
        master = null;
      }
    } else {
      try { master.gain.value = volume; } catch (e) {}
    }
    return master;
  }
  function out() { return ensureMaster() || ctx.destination; }

  // 设置主音量（越界自动钳制）；返回实际生效值。ctx 未就绪时只记值，init 后自动应用。
  function setVolume(v) {
    const n = Number(v);
    if (Number.isFinite(n)) volume = Math.max(0, Math.min(1, n));
    ensureMaster();
    return volume;
  }
  function getVolume() { return volume; }

  // 基础合成音：振荡器 + 指数包络
  function tone(opts) {
    if (!enabled || !ctx) return;
    const t0 = ctx.currentTime;
    const dur = opts.dur || 0.2;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = opts.type || 'sine';
    o.frequency.setValueAtTime(opts.f0, t0);
    if (opts.f1 != null) o.frequency.exponentialRampToValueAtTime(Math.max(1, opts.f1), t0 + dur);
    const peak = opts.gain != null ? opts.gain : 0.2;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(peak, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(out());
    o.start(t0); o.stop(t0 + dur + 0.02);
  }

  // 噪声缓冲池（v1.21）。
  // 此前每次爆破都在主线程新建一份噪声，并把 sampleRate × dur 个采样点用 JS 填满：
  // 0.34s @44.1kHz ≈ 1.5 万点 / 59KB，实测填一次 0.13ms。高击杀率下同一帧可能触发
  // 数十次（实测 58 次 ≈ 7.2ms 主线程 + 3.3MB 垃圾），足以吃掉一整帧预算并触发 GC。
  // 现在同一时长只预生成 NOISE_VARIANTS 份、轮转复用。保留多个变体而非单份，是为了
  // 避免同帧多次叠加时同一段噪声同相相加（听感上会变成一记爆音，且响度翻倍）。
  const NOISE_VARIANTS = 4;
  const noisePools = new Map();   // 'sr:dur' -> { bufs, i }

  function noiseBuffer(dur) {
    const key = ctx.sampleRate + ':' + dur;
    let pool = noisePools.get(key);
    if (!pool) {
      const n = Math.max(1, Math.floor(ctx.sampleRate * dur));
      const bufs = [];
      for (let v = 0; v < NOISE_VARIANTS; v++) {
        const buf = ctx.createBuffer(1, n, ctx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n);
        bufs.push(buf);
      }
      pool = { bufs: bufs, i: 0 };
      noisePools.set(key, pool);
    }
    const buf = pool.bufs[pool.i % pool.bufs.length];
    pool.i += 1;
    return buf;
  }

  // 噪声爆破（用于撞击/重击质感）
  function noiseBurst(dur, gain) {
    if (!enabled || !ctx) return;
    const t0 = ctx.currentTime;
    const buf = noiseBuffer(dur);
    const src = ctx.createBufferSource(); src.buffer = buf;
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 1100;
    src.connect(f); f.connect(g); g.connect(out());
    src.start(t0); src.stop(t0 + dur);
  }

  // 音效开关：关闭时不创建/播放任何声音，状态本地持久化
  function setEnabled(on) {
    enabled = !!on;
    try { localStorage.setItem('starshield_audio', on ? 'on' : 'off'); }
    catch (e) {}
    if (on) init();                       // 重新开启时确保 AudioContext 就绪
  }

  function isEnabled() { return enabled; }

  // 清除进度时复位音效开关（v1.24）：与 clearAllProgress 的「存档已删除 → 内存同步复位」
  // 同一口径。只删存档键、不写回 'on'——写回会在刚清空的 localStorage 里留下一枚残留键。
  function clearPref() {
    enabled = true;
    try { localStorage.removeItem('starshield_audio'); } catch (e) {}
  }

  // 同名音效合并（v1.21）。
  // 同一帧里几十个天体被清掉时，同名音效会各自建节点并同时起播：既浪费音频线程，
  // 听感上也只是糊成一记爆音（多份 0.3 增益叠加直接削顶）。给每个音效名一个最小
  // 间隔，间隔内的重复触发直接丢弃——单次反馈本来就在听觉融合范围内。
  const MIN_GAP = {
    place: 0.025, boom: 0.045, hit: 0.060, suck: 0.050, split: 0.040,
    flee: 0.050, bossHit: 0.050, pulse: 0.060, prop: 0.060, stasis: 0.060,
    gameover: 0.200,
  };
  const DEFAULT_MIN_GAP = 0.030;
  const lastAt = Object.create(null);

  function play(name) {
    if (!enabled) return;
    init();
    if (!ctx) return;
    // 仅在 running 时做合并判断：未解锁/被挂起时 currentTime 不前进，
    // 若在此刻记时间戳，解锁后第一个音会被误判成"重复"而丢掉。
    if (ctx.state === 'running') {
      const gap = MIN_GAP[name] != null ? MIN_GAP[name] : DEFAULT_MIN_GAP;
      const t = ctx.currentTime;
      const prev = lastAt[name];
      if (prev != null && t - prev < gap) return;
      lastAt[name] = t;
    }
    switch (name) {
      case 'place': // 放置：短促清脆上滑
        tone({ type: 'triangle', f0: 520, f1: 760, dur: 0.10, gain: 0.16 });
        break;
      case 'boom': // 撞毁：噪声 + 低音下坠
        noiseBurst(0.34, 0.34);
        tone({ type: 'sine', f0: 190, f1: 55, dur: 0.34, gain: 0.24 });
        break;
      case 'suck': // 吸入：下滑锯齿
        tone({ type: 'sawtooth', f0: 620, f1: 120, dur: 0.42, gain: 0.17 });
        break;
      case 'hit': // 撞母星：沉闷重击
        noiseBurst(0.40, 0.40);
        tone({ type: 'square', f0: 110, f1: 38, dur: 0.44, gain: 0.28 });
        break;
      case 'flee': // 飞出：轻盈上滑 pip
        tone({ type: 'sine', f0: 880, f1: 1320, dur: 0.14, gain: 0.10 });
        break;
      case 'gameover': // 失败：低频持续下滑
        tone({ type: 'sawtooth', f0: 220, f1: 50, dur: 1.10, gain: 0.22 });
        noiseBurst(0.6, 0.18);
        break;
      case 'split': // 分裂彗星裂开：短促爆裂 + 上扬
        noiseBurst(0.18, 0.22);
        tone({ type: 'triangle', f0: 420, f1: 880, dur: 0.16, gain: 0.16 });
        break;
      case 'bossHit': // Boss 受击：低沉重击
        noiseBurst(0.28, 0.30);
        tone({ type: 'square', f0: 150, f1: 70, dur: 0.28, gain: 0.22 });
        break;
      case 'pulse': // 脉冲源扰动：低频短抖动
        tone({ type: 'sawtooth', f0: 90, f1: 60, dur: 0.22, gain: 0.12 });
        break;
      case 'prop': // 道具释放：上扬扫频
        tone({ type: 'sine', f0: 300, f1: 900, dur: 0.30, gain: 0.18 });
        break;
      case 'stasis': // 凝滞：下行柔和长音
        tone({ type: 'sine', f0: 700, f1: 220, dur: 0.45, gain: 0.14 });
        break;
      default:
        break;
    }
  }

  const audio = { init: init, unlock: unlock, play: play,
                  setEnabled: setEnabled, isEnabled: isEnabled,
                  setVolume: setVolume, getVolume: getVolume,
                  clearPref: clearPref };
  global.audio = audio;
})(typeof window !== 'undefined' ? window : globalThis);
