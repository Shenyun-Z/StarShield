// 规则禁用项与 UI 禁用态联动（v1.23）
// 复现并守住一类"规则层已拒绝、界面却仍显示可点"的缺陷：
//   A. getBodyActionInfo：窗口「禁回收升级」修饰符下 canRecycle / canUpgrade 必须为 false 并给出原因，
//      与 recycleBody / upgradeBody 的拦截同源；专精互转不在禁止范围（不计入回收/升级，任务判定不变）
//   B. syncBodyPanel：升级 / 回收按钮按 info 置灰并写出原因；无修饰符 / 星能不足 / 满级 / 黑洞各分支文案
//   C. syncStarBarLock：「禁黑洞」时黑洞档位禁用；上一关选中黑洞进入禁黑洞关自动回退大行星并同步高亮
//   D. 开局横幅：修饰符（本局规则）在开局即列出，普通关不出现该行
const fs = require('fs');
const { GAME_FILES, loadFiles } = require('./helpers/sandbox');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');

const classSets = {};
function stubEl(id) {
  const classes = classSets[id] || (classSets[id] = {});
  return {
    id: id, textContent: '', innerHTML: '', style: {}, dataset: {}, disabled: false,
    classList: {
      add(c) { classes[c] = true; },
      remove(c) { delete classes[c]; },
      contains(c) { return !!classes[c]; },
    },
    appendChild() {}, addEventListener() {}, remove() {},
    getContext() { return new Proxy({}, { get: () => () => {} }); },
    querySelectorAll: () => [], querySelector: () => null,
    width: 1280, height: 720,
  };
}
const elCache = {};
function getEl(id) { return elCache[id] || (elCache[id] = stubEl(id)); }
// 星体栏 5 个档位按钮（index.html 的 .star-opt，v1.23 起带 id="star-<key>"）
const STAR_KEYS = ['small', 'mid', 'large', 'star', 'blackhole'];
const starOpts = STAR_KEYS.map(k => {
  const el = getEl('star-' + k);
  el.dataset.star = k;
  return el;
});
starOpts.forEach(el => { if (el.dataset.star === 'large') el.classList.add('selected'); });

const sandbox = {
  Math, Map, console, JSON, Array, Object, String, Number, isNaN, parseInt, parseFloat,
  performance: { now: () => Date.now() },
  window: { innerWidth: 1280, innerHeight: 720, addEventListener() {} },
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  requestAnimationFrame: () => 0,
  document: {
    readyState: 'loading',           // 不触发 input.js 的主循环自启动（本测试只加载 ui/hud.js）
    getElementById: (id) => getEl(id),
    querySelectorAll: (sel) => (sel === '.star-opt' ? starOpts : []),
    querySelector: () => null, addEventListener() {}, createElement: () => stubEl('tmp'),
  },
  localStorage: {
    _d: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null; },
    setItem(k, v) { this._d[k] = String(v); },
    removeItem(k) { delete this._d[k]; },
  },
};
sandbox.global = sandbox;
vm.createContext(sandbox);

function load(f) { vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), sandbox, { filename: f }); }
load('js/physics.js');
load('js/predictor.js');
load('js/predictorRenderer.js');
load('js/audio.js');
load('js/levels-campaign.js');
sandbox.localStorage.setItem('starshield_campaign_unlocked', '40');
sandbox.localStorage.setItem('starshield_challenge', '{"unlocked":40,"stars":{},"best":{}}');
load('js/render.js');
loadFiles(load, GAME_FILES);
const SS = sandbox.window.SS;
const game = sandbox.window.game;
sandbox.game = game;
sandbox.physics = sandbox.window.physics;
sandbox.audio = sandbox.window.audio;
load('js/ui/hud.js');
const UI = sandbox.window.SSUI;
UI.selStarType = 'large';            // 与 input.js 的初始选择一致（本测试不加载 input.js）

let ok = true;
function assert(name, cond, extra) {
  if (!cond) { console.error('FAIL: ' + name + (extra != null ? ' (' + extra + ')' : '')); ok = false; }
  else console.log('PASS: ' + name);
}

// 开挑战第 idx 关（关卡池为 40 个常规关），返回母星；budget 可选覆盖
function startChallenge(idx, budget) {
  const rv = game.startGame({ mode: 'challenge', levelIndex: idx });
  if (rv === false) throw new Error('startGame 失败：challenge#' + idx);
  if (budget != null) game.state.budget = budget;
  return game.state.bodies[0];
}
// 在母星右侧放一颗星体并返回它（位置避开禁放区；成功与否写进返回值）
function placeBeside(planet, type, spec) {
  const r = game.placeStar(type, { x: planet.x + 250, y: planet.y }, { spec: spec || 'gravity' });
  const body = game.state.bodies.filter(b => b.type === 'star' && b.placedType === type)[0] || null;
  return { r, body };
}

/* ============ A. getBodyActionInfo 与规则层同口径 ============ */
console.log('--- A. getBodyActionInfo 与规则层同口径 ---');
{
  // 挑战第 25 关（idx 24）：noProps + fastThreats + halfBudget + noBlackhole + noRecycle
  const planet = startChallenge(24, 2000);
  assert('挑战 idx 24 挂载 noRecycle + noBlackhole',
    game.state.modifiers.indexOf('noRecycle') >= 0 && game.state.modifiers.indexOf('noBlackhole') >= 0,
    JSON.stringify(game.state.modifiers));
  const { r, body } = placeBeside(planet, 'large');
  assert('禁回收关仍可正常放置星体', r.ok === true && !!body);
  const info = game.getBodyActionInfo(body);
  assert('noRecycle：canRecycle=false 且给出原因（修复前恒为 true）',
    info.canRecycle === false && info.recycleReason === '本关禁止回收', JSON.stringify(info));
  assert('noRecycle：星能够用也 canUpgrade=false 且给出原因',
    info.canUpgrade === false && info.upgradeReason === '本关禁止升级',
    'budget=' + game.state.budget + ' canUpgrade=' + info.canUpgrade + ' reason=' + info.upgradeReason);
  assert('noRecycle：仍保留升级目标与差价数据（供面板/提示复用）',
    info.upgradeName === '恒星' && info.upgradeDelta === 200, info.upgradeName + '/' + info.upgradeDelta);

  // 专精互转不属于「回收/升级」：noRecycle 下仍可互转（规则层 switchSpec 未拦截），且不计入任务判定
  assert('noRecycle：专精互转不受影响（canSwitch=true）', info.canSwitch === true);
  const beforeSw = game.state.budget;
  const sw = game.switchSpec(body, 'giant');
  assert('noRecycle：switchSpec 仍按差价成交',
    sw.ok === true && sw.delta === 60 && body.spec === 'giant' && game.state.budget === beforeSw - 60,
    JSON.stringify(sw) + ' budget=' + beforeSw + '->' + game.state.budget);
  const stats = game.getCurrentRunStats();
  assert('noRecycle：专精互转不计入回收/升级（额外任务判定仍可通过）',
    game.state.specSwitches === 1 && game.state.recycles === 0 && game.state.upgrades === 0
    && game.TASK_CHECKS.noRecycle(stats) === true);

  // 规则层拦截保持不变（防 UI 改动反向影响规则）
  assert('规则层不变：upgradeBody / recycleBody 仍拒绝并给出原因',
    game.upgradeBody(body).ok === false && game.upgradeBody(body).reason === '本关禁止升级'
    && game.recycleBody(body).ok === false && game.recycleBody(body).reason === '本关禁止回收');

  // 对照组：无 noRecycle 的挑战第 1 关（仅 noProps）
  const p0 = startChallenge(0, 2000);
  const b0 = placeBeside(p0, 'large');
  assert('对照（无禁用修饰符）：可放置', b0.r.ok === true && !!b0.body);
  const i0 = game.getBodyActionInfo(b0.body);
  assert('对照：canRecycle=true / recycleReason 为空 / canUpgrade=true / upgradeReason 为空',
    i0.canRecycle === true && i0.recycleReason === '' && i0.canUpgrade === true && i0.upgradeReason === '',
    JSON.stringify(i0));

  // 星能不足：canUpgrade=false，原因「星能不足」，但回收仍可点
  game.state.budget = 10;
  const iPoor = game.getBodyActionInfo(b0.body);
  assert('星能不足：canUpgrade=false + 原因「星能不足」，回收仍可用',
    iPoor.canUpgrade === false && iPoor.upgradeReason === '星能不足' && iPoor.canRecycle === true,
    iPoor.upgradeReason);

  // 满级恒星：已达最高档位
  const pStar = startChallenge(0, 5000);
  const bStar = placeBeside(pStar, 'star');
  const iMax = game.getBodyActionInfo(bStar.body);
  assert('满级恒星：canUpgrade=false + 原因「已达最高档位」',
    iMax.canUpgrade === false && iMax.upgradeReason === '已达最高档位', iMax.upgradeReason);

  // 黑洞：不可升级、不可切专精、可回收
  const pBH = startChallenge(0, 5000);
  const rBH = game.placeStar('blackhole', { x: pBH.x + 250, y: pBH.y }, {});
  const bh = game.state.bodies.filter(b => b.type === 'blackhole')[0];
  const iBH = game.getBodyActionInfo(bh);
  assert('黑洞：canUpgrade=false「黑洞不可升级」/ canSwitch=false「黑洞无专精」/ canRecycle=true',
    rBH.ok === true && iBH.canUpgrade === false && iBH.upgradeReason === '黑洞不可升级'
    && iBH.canSwitch === false && iBH.switchReason === '黑洞无专精' && iBH.canRecycle === true,
    JSON.stringify(iBH));
}

/* ============ B. syncBodyPanel：面板按钮置灰与文案 ============ */
console.log('--- B. syncBodyPanel：面板按钮置灰与文案 ---');
{
  const planet = startChallenge(24, 2000);
  const { body } = placeBeside(planet, 'large');
  game.selectBodyAt({ x: body.x, y: body.y });
  UI.syncBodyPanel();
  const up = getEl('bpUpgrade');
  const rc = getEl('bpRecycle');
  assert('禁回收升级关：面板可见且名称正确',
    getEl('bodyPanel').style.display === '' && getEl('bpName').textContent === '已选：大行星（引力型）',
    getEl('bpName').textContent);
  assert('禁回收升级关：bpUpgrade 置灰 + 文案「升级（本关禁止升级）」',
    up.disabled === true && up.textContent === '升级（本关禁止升级）',
    'disabled=' + up.disabled + ' text=' + up.textContent);
  assert('禁回收升级关：bpRecycle 置灰 + 文案「回收（本关禁止回收）」',
    rc.disabled === true && rc.textContent === '回收（本关禁止回收）',
    'disabled=' + rc.disabled + ' text=' + rc.textContent);

  // 换算到普通关：同一组 DOM 元素必须恢复可用（禁用态不残留）
  const p0 = startChallenge(0, 2000);
  const b0 = placeBeside(p0, 'large');
  game.selectBodyAt({ x: b0.body.x, y: b0.body.y });
  UI.syncBodyPanel();
  assert('普通关：bpUpgrade 恢复可用 + 文案「升级 → 恒星（-200）」',
    up.disabled === false && up.textContent === '升级 → 恒星（-200）',
    'disabled=' + up.disabled + ' text=' + up.textContent);
  assert('普通关：bpRecycle 恢复可用 + 文案「回收（+210）」',
    rc.disabled === false && rc.textContent === '回收（+210）',
    'disabled=' + rc.disabled + ' text=' + rc.textContent);

  // 星能不足：置灰且说明原因
  game.state.budget = 10;
  UI.syncBodyPanel();
  assert('星能不足：bpUpgrade 置灰 + 文案「升级（星能不足）」',
    up.disabled === true && up.textContent === '升级（星能不足）',
    'disabled=' + up.disabled + ' text=' + up.textContent);
}

/* ============ C. syncStarBarLock：禁黑洞档位锁定与选中回退 ============ */
console.log('--- C. syncStarBarLock：禁黑洞档位锁定与选中回退 ---');
{
  const bhBtn = getEl('star-blackhole');
  const lgBtn = getEl('star-large');
  // 挑战 idx 18：含 noBlackhole
  startChallenge(18, 2000);
  UI.syncStarBarLock();
  assert('禁黑洞关：黑洞档位按钮置灰，其它档位不受影响',
    bhBtn.disabled === true && lgBtn.disabled === false,
    'bh=' + bhBtn.disabled + ' large=' + lgBtn.disabled);

  // 普通关：解除禁用
  startChallenge(0, 2000);
  UI.syncStarBarLock();
  assert('普通关：黑洞档位恢复可选', bhBtn.disabled === false);

  // 上一关选了黑洞，进入禁黑洞关：自动回退到大行星并同步高亮
  UI.selStarType = 'blackhole';
  starOpts.forEach(el => { el.classList.remove('selected'); });
  bhBtn.classList.add('selected');
  startChallenge(18, 2000);
  UI.syncStarBarLock();
  assert('选中黑洞进入禁黑洞关：选择回退为大行星且高亮同步',
    UI.selStarType === 'large' && lgBtn.classList.contains('selected') && !bhBtn.classList.contains('selected'),
    'sel=' + UI.selStarType + ' largeSel=' + lgBtn.classList.contains('selected') + ' bhSel=' + bhBtn.classList.contains('selected'));
  assert('回退后专精参数预览有内容（syncSpecUI 已同步）',
    String(getEl('specPreview').textContent).indexOf('大行星') === 0, getEl('specPreview').textContent);

  // 菜单态（未开局）：不应保留任何锁定
  game.backToMenu();
  UI.syncStarBarLock();
  assert('返回菜单：黑洞档位解除禁用', bhBtn.disabled === false);
  UI.selStarType = 'large';
}

/* ============ D. 开局横幅：本局规则（修饰符）预先列出 ============ */
console.log('--- D. 开局横幅：本局规则 ---');
{
  startChallenge(24, 2000);
  const html = String(getEl('levelBanner').innerHTML);
  assert('挑战关开局横幅含「本局规则」行并列出 5 项修饰符',
    html.indexOf('本局规则：') >= 0 && html.indexOf('禁道具') >= 0 && html.indexOf('禁黑洞') >= 0
    && html.indexOf('禁回收升级') >= 0 && html.indexOf('来袭加速') >= 0 && html.indexOf('星能减半') >= 0,
    html.slice(0, 200));
  assert('不含未挂载的修饰符（禁减速）', html.indexOf('禁减速') < 0);

  game.startGame({ mode: 'campaign', levelIndex: 0 });
  const html0 = String(getEl('levelBanner').innerHTML);
  assert('闯关普通关（无修饰符）不出现「本局规则」行',
    html0.indexOf('本局规则') < 0 && html0.indexOf('目标：') >= 0);
}

console.log(ok ? '\n=== 规则禁用项与 UI 禁用态联动测试全部通过 ===' : '\n=== 规则禁用项与 UI 禁用态联动测试存在失败 ===');
process.exit(ok ? 0 : 1);