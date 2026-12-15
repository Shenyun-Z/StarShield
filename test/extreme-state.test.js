// 极端态上界测试（v1.21）：同帧大量清场时的「反馈通道」不设防问题。
// 背景：黑洞在单帧吞掉一批威胁 / 密集波次集中死亡时，视觉与听觉反馈都是「每个受害者
// 各来一份」——冲击波环、整屏屏闪、噪声爆破缓冲。粒子早在 M8 就有了 800 上限，
// 这三样没有。本套件锁定 v1.21 的三条上界：
//   ① 冲击波环 <= MAX_SHOCKWAVES，屏闪 <= MAX_FLASHES，且淘汰的是最旧的；
//   ② 噪声缓冲按时长池化复用，重复触发不再新建 AudioBuffer；
//   ③ 同名音效在最小间隔内合并，不因同帧重复触发而叠加起播。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra ? ' （' + extra + '）' : '')); ok = false; }
  else console.log('PASS: ' + name);
}

// ---------- ① 环与闪的上限（走真实 waves.js） ----------
function loadWaves() {
  const sandbox = {
    Math, Object, console, JSON, Array, Number, String, Map, isNaN,
    window: { innerWidth: 1280, innerHeight: 720 },
    document: { getElementById: () => null },
  };
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  // core.js 提供常量与 state；waves.js 提供 spawnShockwave / addFlash
  vm.runInContext(fs.readFileSync(path.join(root, 'js/core.js'), 'utf8'), sandbox, { filename: 'core.js' });
  vm.runInContext(fs.readFileSync(path.join(root, 'js/waves.js'), 'utf8'), sandbox, { filename: 'waves.js' });
  return sandbox;
}

const sandbox = loadWaves();
const SS = sandbox.window.SS;
assert('core 导出了 MAX_SHOCKWAVES / MAX_FLASHES',
  Number.isFinite(SS.MAX_SHOCKWAVES) && Number.isFinite(SS.MAX_FLASHES),
  'shock=' + SS.MAX_SHOCKWAVES + ' flash=' + SS.MAX_FLASHES);

const st = SS.state;
SS.spawnShockwave(10, 10, 50, 'rgba(255,0,0,0.8)', 0.4);
assert('单个冲击波环正常入列', st.shockwaves.length === 1);

for (let i = 0; i < 200; i++) SS.spawnShockwave(i, i, 60, 'rgba(255,0,0,0.8)', 0.4);
assert('冲击波环不超过上限', st.shockwaves.length === SS.MAX_SHOCKWAVES,
  'len=' + st.shockwaves.length);
assert('超限时保留的是最新一批（末个环坐标 = 最后一次调用）',
  st.shockwaves[st.shockwaves.length - 1].x === 199, 'lastX=' + st.shockwaves[st.shockwaves.length - 1].x);

for (let i = 0; i < 50; i++) SS.addFlash('rgba(255,80,90,0.35)', 1);
assert('屏闪不超过上限', st.flashes.length === SS.MAX_FLASHES, 'len=' + st.flashes.length);

// 上限不能过小：环终归要能同时承载「母星受击 + 黑洞吞噬 + 分裂」这类正常并发现象
assert('冲击波上限足以容纳正常并发（>=12）', SS.MAX_SHOCKWAVES >= 12, 'max=' + SS.MAX_SHOCKWAVES);
assert('屏闪上限足以容纳正常并发（>=3）', SS.MAX_FLASHES >= 3, 'max=' + SS.MAX_FLASHES);

// ---------- ②③ 音频池化与合并（走真实 audio.js + 假 AudioContext） ----------
function makeAudioEnv() {
  const stats = { buffers: 0, sources: 0, oscillators: 0, bufferIds: [], sourceBufs: [] };
  const ctx = {
    state: 'running',
    currentTime: 0,
    sampleRate: 44100,
    destination: {},
    resume() { return Promise.resolve(); },
    createBuffer(ch, n, sr) {
      stats.buffers += 1;
      const buf = {
        _id: stats.buffers, numberOfChannels: ch, length: n, sampleRate: sr,
        getChannelData() { return new Float32Array(n); },
      };
      stats.bufferIds.push(buf._id);
      return buf;
    },
    createBufferSource() {
      stats.sources += 1;
      const node = { buffer: null, connect() {}, start() {}, stop() {} };
      const self = node;
      Object.defineProperty(node, 'buffer', {
        get() { return self._b; },
        set(v) { self._b = v; if (v) stats.sourceBufs.push(v._id); },
      });
      return node;
    },
    createOscillator() {
      stats.oscillators += 1;
      return {
        type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {}, start() {}, stop() {},
      };
    },
    createGain() {
      return {
        gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    },
    createBiquadFilter() {
      return { type: '', frequency: { value: 0 }, connect() {} };
    },
  };
  const sandbox = {
    Math, Object, console, JSON, Array, Number, String, Map, isNaN,
    localStorage: { _d: {}, getItem(k) { return this._d[k] || null; }, setItem(k, v) { this._d[k] = v; } },
    AudioContext: function () { return ctx; },
    window: { innerWidth: 1280, innerHeight: 720 },
  };
  sandbox.global = sandbox;
  sandbox.window.AudioContext = sandbox.AudioContext;
  sandbox.window.localStorage = sandbox.localStorage;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/audio.js'), 'utf8'), sandbox, { filename: 'audio.js' });
  return { audio: sandbox.window.audio, ctx, stats };
}

// ② 缓冲池：首次使用生成固定份数，之后只复用
{
  const { audio, ctx, stats } = makeAudioEnv();
  audio.play('boom');
  const afterFirst = stats.buffers;
  assert('首次播放噪声音生成固定份数的缓冲', afterFirst >= 1 && afterFirst <= 8, 'buffers=' + afterFirst);

  for (let i = 0; i < 60; i++) {
    ctx.currentTime += 0.05;          // 越过最小间隔，确保每次都真的起播
    audio.play('boom');
  }
  assert('连续 60 次撞击不再新建 AudioBuffer（池化生效）',
    stats.buffers === afterFirst, 'buffers=' + stats.buffers + ' (首轮 ' + afterFirst + ')');
  assert('60 次撞击确实都起了播（不是被合并吞掉）', stats.sources >= 60, 'sources=' + stats.sources);

  const uniq = new Set(stats.sourceBufs);
  assert('复用来自有限个变体（避免同帧同相叠加）', uniq.size <= afterFirst, 'uniq=' + uniq.size);
  assert('变体数量 >= 2（单份会变成逐次同相同噪声）', uniq.size >= 2, 'uniq=' + uniq.size);

  // 其它时长（split 0.18 / bossHit 0.28 / hit 0.40 / gameover 0.60）各自建池，且同样只建一次
  const before = stats.buffers;
  audio.play('split'); ctx.currentTime += 0.2;
  audio.play('bossHit'); ctx.currentTime += 0.2;
  audio.play('hit'); ctx.currentTime += 0.2;
  audio.play('gameover'); ctx.currentTime += 0.3;
  const added = stats.buffers - before;
  assert('其它时长各自建池且不超过变体上限（4 档 × 4 变体）', added > 0 && added <= 16, 'added=' + added);
  const before2 = stats.buffers;
  for (let i = 0; i < 5; i++) { audio.play('hit'); ctx.currentTime += 0.2; }
  assert('第二遍触发其它时长不再建池', stats.buffers === before2, 'buffers=' + stats.buffers);
}

// ③ 合并：同一帧内的重复触发只起播一次
{
  const { audio, ctx, stats } = makeAudioEnv();
  ctx.currentTime = 5.0;
  for (let i = 0; i < 40; i++) audio.play('boom');
  assert('同一时刻 40 次撞击只起播 1 次', stats.sources === 1, 'sources=' + stats.sources);

  ctx.currentTime = 5.0 + 0.050;      // 越过 boom 的 45ms 间隔
  audio.play('boom');
  assert('间隔之后再次触发正常起播', stats.sources === 2, 'sources=' + stats.sources);

  ctx.currentTime = 5.0 + 0.055;      // 仍在 hit 的间隔内，但 hit 还没播过
  audio.play('hit');
  assert('不同音效名之间互不合并', stats.sources === 3, 'sources=' + stats.sources);
}

// ③' 挂起时不记时间戳：否则解锁后第一个音会被误判成「重复」而永久丢掉
{
  const { audio, ctx, stats } = makeAudioEnv();
  ctx.state = 'suspended';
  ctx.currentTime = 0;
  for (let i = 0; i < 5; i++) audio.play('boom');
  ctx.state = 'running';
  const before = stats.sources;
  audio.play('boom');
  assert('挂起期间不污染合并时间戳，解锁后首个音可见',
    stats.sources === before + 1, 'before=' + before + ' after=' + stats.sources);
}

if (!ok) process.exit(1);
console.log('=== 极端态上界（冲击波/屏闪/噪声池/音效合并）测试全部通过 ===');