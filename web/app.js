/* ============================================================
   YGOCardSearch — 检索前端
   数据来自 data/cards.json（http）或 data/cards.js（file:// 兜底）
   ============================================================ */
'use strict';

/* ---------------------------------------------------------- 触摸支持 */
// 长按 → 右键菜单（手机长按等同桌面右键）
// 用法：addLongPress(document.querySelector('#poolList'), 500)
function addLongPress(el, delay = 500, moveTol = 10) {
  if (!el || el.__longPressBound) return;
  el.__longPressBound = true;
  let timer = null, sx = 0, sy = 0, fired = false;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return; // 桌面端 mouse 不用
    sx = e.clientX; sy = e.clientY; fired = false;
    timer = setTimeout(() => {
      if (fired) return;
      // 如果长按滚动已激活，跳过 contextmenu（避免冲突）
      if (el.__lpScrollActive) { fired = true; return; }
      fired = true;
      // 合成 contextmenu 事件
      const rect = el.getBoundingClientRect();
      const ev = new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true,
        clientX: sx, clientY: sy,
        button: 2, buttons: 2,
      });
      el.dispatchEvent(ev);
      // 触觉反馈
      if (navigator.vibrate) navigator.vibrate(15);
    }, delay);
  });
  el.addEventListener('pointermove', (e) => {
    if (!timer) return;
    if (Math.hypot(e.clientX - sx, e.clientY - sy) > moveTol) {
      clearTimeout(timer); timer = null;
    }
  });
  el.addEventListener('pointerup', () => { clearTimeout(timer); timer = null; });
  el.addEventListener('pointercancel', () => { clearTimeout(timer); timer = null; });
}

// 长按后拖动 = 滚动（手机无滚轮，长按+拖动模拟滚轮）
// 用法：addLongPressScroll(document.querySelector('#poolList'))
// 激活后 el.__lpScrollActive = true，addLongPress 检查此标记跳过 contextmenu（避免冲突）
function addLongPressScroll(el, delay = 400) {
  if (!el || el.__lpScrollBound) return;
  el.__lpScrollBound = true;
  let pressing = false, lastY = 0, timer = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    pressing = false;
    lastY = e.clientY;
    timer = setTimeout(() => {
      pressing = true;
      el.__lpScrollActive = true;
      if (navigator.vibrate) navigator.vibrate(10);
    }, delay);
  });
  el.addEventListener('pointermove', (e) => {
    if (!pressing) return;
    const dy = e.clientY - lastY;
    lastY = e.clientY;
    el.scrollTop += dy;
  });
  const end = () => { pressing = false; el.__lpScrollActive = false; clearTimeout(timer); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

/* ---------------------------------------------------------- 列索引 */
const I = {
  id: 0, name: 1, type: 2, atk: 3, dfn: 4, level: 5,
  scale: 6, race: 7, attr: 8, desc: 9, hasImg: 10, ot: 11,
  series: 12, cats: 13
};

/* ---------------------------------------------------------- 位域 */
const B = {
  MONSTER: 0x1, SPELL: 0x2, TRAP: 0x4,
  NORMAL: 0x10, EFFECT: 0x20, FUSION: 0x40, RITUAL: 0x80,
  SPIRIT: 0x200, UNION: 0x400, DUAL: 0x800, TUNER: 0x1000,
  SYNCHRO: 0x2000, TOKEN: 0x4000, QUICK: 0x10000, CONT: 0x20000,
  EQUIP: 0x40000, FIELD: 0x80000, COUNTER: 0x100000, FLIP: 0x200000,
  TOON: 0x400000, XYZ: 0x800000, PENDULUM: 0x1000000,
  SPSUMMON: 0x2000000, LINK: 0x4000000
};

const ATTR_LABEL = { 1: '地', 2: '水', 4: '炎', 8: '风', 16: '光', 32: '暗', 64: '神' };
const RACE_LABEL = {
  1: '战士', 2: '魔法师', 4: '天使', 8: '恶魔', 16: '不死', 32: '机械',
  64: '水族', 128: '炎族', 256: '岩石', 512: '鸟兽', 1024: '植物', 2048: '昆虫',
  4096: '雷', 8192: '龙', 16384: '兽', 32768: '兽战士', 65536: '恐龙',
  131072: '鱼', 262144: '海龙', 524288: '爬虫类', 1048576: '念动力',
  2097152: '幻神兽', 4194304: '创造神', 8388608: '幻龙',
  16777216: '电子界', 33554432: '幻想魔'
};

/* ---------------------------------------------------------- 全局状态 */
let META = null;
let ROWS = [];
let MAINS = null;          // Uint8Array: 0 怪兽 / 1 魔法 / 2 陷阱
let searchBlobs = null;    // 懒构建的小写搜索串
let collator = null, byId = null;
let seriesMap = null;      // id -> Set<「」里的系列名>，相似度用

let MODE = 'http';         // http | file
let PICS = '';

const LS = {
  fav: 'ygo.fav.v1',
  preset: 'ygo.preset.v1',
  presets: 'ygo.presets.v1',
  ui: 'ygo.ui.v1',
  branch: 'ygo.branch.v1'
};

let LS_BRANCH_LOADED = false;
function loadBranchPrefs() {
  if (LS_BRANCH_LOADED) return;
  LS_BRANCH_LOADED = true;
  try {
    const p = JSON.parse(localStorage.getItem(LS.branch) || 'null');
    if (p && p.autoDepth) autoDepth = Math.max(1, Math.min(5, Number(p.autoDepth) || 3));
  } catch (e) { }
}

const state = {
  q: '',
  mode: 'all',             // all: 全部词都要命中 / any: 任一
  fields: 'both',          // both | desc | name
  main: null,              // monster | spell | trap
  mcats: new Set(),
  scats: new Set(),
  tcats: new Set(),
  attrs: new Set(),
  races: new Set(),
  lvMin: null, lvMax: null,
  atkMin: null, atkMax: null,
  defMin: null, defMax: null,
  scaleMin: null, scaleMax: null,
  series: new Set(),      // 字段/系列名
  cats: new Set(),        // 效果分类
  ban: new Set(),         // 禁卡表：0 禁止 / 1 限制 / 2 准限制
  exclude: false,         // 排除模式：选中项取反
  combine: 'and',         // 维度间：and = 全满足 / or = 任一满足
  onlyImg: false,
  onlyFav: false,
  sort: 'id-asc'
};

const favorites = new Set();
let filtered = [];
let qTerms = [];           // 已小写的多词
let qSpaced = false;       // 输入里是否有空格（决定排名策略）
let qRegex = null;

/* ---------------------------------------------------------- DOM */
const $ = (s) => document.querySelector(s);
const el = {};
let cols = 1, rowsTotal = 0, ROW_H = 312, CELL_W = 164, PAD = 14, GAP = 12;

/* ===== 主题色自定义 ===== */
const THEME_LS = 'ygo.theme.color';
const THEME_FAVS_LS = 'ygo.theme.favs';
const DEFAULT_GOLD = '#c9a85d';
const DEFAULT_SWATCHES = ['#c9a85d','#5b9dff','#2fd6bb','#b06bff','#ff6b8a','#ff9f43'];
function hexToHsl(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  const r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0, s = 0, l = (mx + mn) / 2;
  if (d) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  return [h, s, l];
}
function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return '#' + [r, g, b].map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('');
}
function applyTheme(hex) {
  const [h, s] = hexToHsl(hex);
  const root = document.documentElement.style;
  if (hex === DEFAULT_GOLD) {
    // 恢复 CSS 原值，默认态零回归
    root.removeProperty('--gold'); root.removeProperty('--gold-2');
    root.removeProperty('--bg'); root.removeProperty('--bg-glow');
    ['--bg-raised','--panel','--panel-2','--panel-3','--line'].forEach(k => root.removeProperty(k));
  } else {
    root.setProperty('--gold', hex);  // 忠实使用所选色
    root.setProperty('--gold-2', hslToHex(h, Math.max(.45, Math.min(s, .85) * .85), .80));
    // 背景跟随主题色相：亮度/饱和度足够让色相肉眼可见，同时保证卡片可读
    root.setProperty('--bg', hslToHex(h, .42, .16));
    root.setProperty('--bg-glow', `color-mix(in srgb, ${hex} 34%, transparent)`);
    // 主要表面染上主题色相（混入原深灰），让换色在整个界面可见而非只在缝隙
    const mix = (base, pct) => `color-mix(in srgb, ${base} ${100 - pct}%, ${hex} ${pct}%)`;
    root.setProperty('--bg-raised', mix('#101319', 20));
    root.setProperty('--panel', mix('#141820', 26));
    root.setProperty('--panel-2', mix('#1a1f28', 28));
    root.setProperty('--panel-3', mix('#202631', 30));
    root.setProperty('--line', mix('#29303a', 28));
  }
  const goldNow = getComputedStyle(document.documentElement).getPropertyValue('--gold').trim() || hex;
  const prev = $('#themePreview'), code = $('#themeHex'), dot = $('#themeWheelDot');
  if (prev) prev.style.background = '';
  if (code) code.textContent = goldNow.toUpperCase();
  if (dot) {
    const ang = (h - 90) * Math.PI / 180, R = 71;
    dot.style.left = (85 + R * Math.cos(ang)) + 'px';
    dot.style.top = (85 + R * Math.sin(ang)) + 'px';
    dot.style.background = goldNow;
  }
}
function setTheme(hex) {
  applyTheme(hex);
  try { localStorage.setItem(THEME_LS, hex); } catch (e) { }
}
function loadSwatches() {
  try {
    const a = JSON.parse(localStorage.getItem(THEME_FAVS_LS) || 'null');
    return Array.isArray(a) && a.length ? a : DEFAULT_SWATCHES.slice();
  } catch (e) { return DEFAULT_SWATCHES.slice(); }
}
function renderSwatches() {
  const box = $('#themeSwatches'); if (!box) return;
  box.innerHTML = '';
  loadSwatches().forEach(c => {
    const b = document.createElement('button');
    b.dataset.color = c; b.style.background = c; b.title = c;
    b.addEventListener('click', () => setTheme(c));
    box.appendChild(b);
  });
}
function favCurrentTheme() {
  const hex = (getComputedStyle(document.documentElement).getPropertyValue('--gold').trim() || DEFAULT_GOLD).toUpperCase();
  const list = loadSwatches().map(c => c.toUpperCase());
  const i = list.indexOf(hex);
  if (i > 0) { list.splice(i, 1); list.unshift(hex); }       // 已收藏→提到第一个
  else if (i !== 0) { list.unshift(hex); list.length = Math.min(list.length, 6); }
  try { localStorage.setItem(THEME_FAVS_LS, JSON.stringify(list)); } catch (e) { }
  renderSwatches();
}
function bindTheme() {
  let saved = DEFAULT_GOLD;
  try { saved = localStorage.getItem(THEME_LS) || DEFAULT_GOLD; } catch (e) { }
  applyTheme(saved);
  renderSwatches();
  const pop = $('#themePop');
  $('#themeBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (pop) { pop.hidden = !pop.hidden; }
  });
  $('#themePopClose')?.addEventListener('click', () => { if (pop) pop.hidden = true; });
  $('#themeReset')?.addEventListener('click', () => setTheme(DEFAULT_GOLD));
  $('#themeFav')?.addEventListener('click', favCurrentTheme);
  // 太极白鱼/黑鱼：点白=白色主题，点黑=黑色主题
  document.querySelectorAll('[data-theme-preset]').forEach(b =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      setTheme(b.dataset.themePreset === 'white' ? '#e6e4dc' : '#3a3d44');
    }));
  const wheel = $('#themeWheel');
  wheel?.addEventListener('pointerdown', (e) => {
    if (e.target.closest('[data-theme-preset]')) return;  // 点太极鱼区不取色，交给鱼区处理
    const r = wheel.getBoundingClientRect();
    const dx = e.clientX - r.left - r.width / 2, dy = e.clientY - r.top - r.height / 2;
    const ang = (Math.atan2(dy, dx) * 180 / Math.PI + 90 + 360) % 360;
    setTheme(hslToHex(ang, .68, .60));
  });
  document.addEventListener('click', (e) => {
    if (pop && !pop.hidden && !pop.contains(e.target) && e.target.id !== 'themeBtn') pop.hidden = true;
  });
}


/* ============================================================
   配置引导（首次使用：文件路径 / 大模型 / 卡组目录）
   ============================================================ */
function setupStatus(id, msg, ok) {
  const el = $(id);
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'setup-status' + (msg ? (ok ? ' ok' : ' err') : '');
}

async function openSetup() {
  const ov = $('#setupOverlay');
  if (!ov) return;
  ov.style.zIndex = '6000';  // 首次无索引时 #boot(5000) 全屏压在上面，临时抬高引导页确保可见
  ov.classList.add('open');
  if (MODE === 'file') {
    setupStatus('#suPathStatus', '本地文件模式：路径/模型配置需通过服务版（启动.command）设置。', false);
    return;
  }
  const [cfg, ai] = await Promise.all([
    apiJSON('api/config') || {},
    apiJSON('api/ai/config') || {}
  ]);
  if ($('#suCdb')) $('#suCdb').value = cfg.cdb || '';
  if ($('#suPics')) $('#suPics').value = cfg.pics || '';
  if ($('#suRoot')) {
    let root = cfg.cdb || '';
    root = root.replace(/\/?cdb\/cards\.cdb$/i, '').replace(/\\cdb\\cards\.cdb$/i, '');
    $('#suRoot').value = root;
  }
  if ($('#suDeck')) $('#suDeck').value = cfg.deck || '';
  if ($('#suBase')) $('#suBase').value = ai.base_url || '';
  if ($('#suModel')) $('#suModel').value = ai.model || '';
  if ($('#suKey')) $('#suKey').placeholder = ai.has_key ? '已保存，留空则不修改' : 'sk-...';
  const parts = [];
  parts.push('卡库 ' + (cfg.cdbOk ? '✓' : '✗ 缺失') + ' ' + (cfg.cdb || '（默认）'));
  parts.push('卡图 ' + (cfg.picsOk ? '✓' : '✗ 缺失') + ' ' + (cfg.pics || '（默认）'));
  parts.push('卡组 ' + (cfg.deckOk ? '✓' : '✗ 缺失'));
  setupStatus('#suPathStatus', parts.join(' · '), !!(cfg.ready));
  const cmd = $('#suCmd');
  if (cmd) cmd.innerHTML = '重建索引命令（在本目录终端执行，或点「重新生成索引」）：<br>'
    + '<code>python3 build_data.py</code>';
}

function bindSetup() {
  const _closeSetup = () => { const ov = $('#setupOverlay'); ov?.classList.remove('open'); if (ov) ov.style.zIndex = ''; };
  $('#setupBtn')?.addEventListener('click', (e) => { e.stopPropagation(); openSetup(); });
  $('#setupClose')?.addEventListener('click', _closeSetup);
  $('#setupOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'setupOverlay') _closeSetup();
  });
  document.querySelectorAll('.setup-tab').forEach(tab =>
    tab.addEventListener('click', () => {
      document.querySelectorAll('.setup-tab').forEach(t => t.classList.toggle('on', t === tab));
      document.querySelectorAll('.setup-pane').forEach(p =>
        p.classList.toggle('on', p.dataset.pane === tab.dataset.step));
    }));
  $('#suRootApply')?.addEventListener('click', async () => {
    let root = ($('#suRoot')?.value || '').trim().replace(/[\\/]+$/, '');
    if (!root) { setupStatus('#suRootStatus', '请填写 ygopro2 根目录', false); return; }
    setupStatus('#suRootStatus', '正在配置路径…', true);
    const sep = root.includes('\\') ? '\\' : '/';
    const cdb = root + sep + 'cdb' + sep + 'cards.cdb';
    const pics = root + sep + 'picture' + sep + 'card';
    const deck = root + sep + 'deck';
    if ($('#suCdb')) $('#suCdb').value = cdb;
    if ($('#suPics')) $('#suPics').value = pics;
    if ($('#suDeck')) $('#suDeck').value = deck;
    const r = await apiJSON('api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cdb, pics, deck })
    });
    if (!r || !r.ok) { setupStatus('#suRootStatus', '路径未生效：' + ((r && r.msg) || '请确认填写的是 ygopro2 根目录'), false); return; }
    setupStatus('#suRootStatus', '✓ 卡库/卡图/卡组路径已保存，正在重建索引，请稍候…', true);
    const rb = await apiJSON('api/rebuild', { method: 'POST' });
    if (rb && rb.ok) setupStatus('#suRootStatus', '✓ 配置完成，索引已重建。刷新页面即可使用。', true);
    else setupStatus('#suRootStatus', '路径已保存，但索引重建失败：' + ((rb && rb.msg) || ''), false);
  });
  $('#suPathSave')?.addEventListener('click', async () => {
    const cdb = ($('#suCdb')?.value || '').trim();
    const pics = ($('#suPics')?.value || '').trim();
    if (!cdb && !pics) { setupStatus('#suPathStatus', '请填写卡库或卡图路径', false); return; }
    const body = {};
    if (cdb) body.cdb = cdb;
    if (pics) body.pics = pics;
    const r = await apiJSON('api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (r && r.ok) setupStatus('#suPathStatus', '✓ 已保存（卡图目录即时生效；卡库需重建索引）', true);
    else setupStatus('#suPathStatus', (r && r.msg) || '保存失败', false);
  });
  $('#suRebuild')?.addEventListener('click', async () => {
    setupStatus('#suPathStatus', '正在重建索引，请稍候…', true);
    const r = await apiJSON('api/rebuild', { method: 'POST' });
    if (r && r.ok) setupStatus('#suPathStatus', '✓ 索引已重建，请刷新页面', true);
    else setupStatus('#suPathStatus', (r && r.msg) || '重建失败，请手动执行命令', false);
  });
  $('#suAiSave')?.addEventListener('click', async () => {
    const body = {
      base_url: ($('#suBase')?.value || '').trim(),
      model: ($('#suModel')?.value || '').trim()
    };
    const key = ($('#suKey')?.value || '').trim();
    if (key) body.api_key = key;
    const r = await apiJSON('api/ai/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    setupStatus('#suAiStatus', (r && r.ok) ? '✓ 大模型配置已保存' : ((r && r.msg) || '保存失败'), !!(r && r.ok));
  });
  $('#suDeckSave')?.addEventListener('click', async () => {
    const deck = ($('#suDeck')?.value || '').trim();
    if (!deck) { setupStatus('#suDeckStatus', '请填写卡组目录', false); return; }
    const r = await apiJSON('api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deck })
    });
    setupStatus('#suDeckStatus', (r && r.ok) ? ('✓ 卡组目录已设为 ' + r.deck) : ((r && r.msg) || '保存失败'), !!(r && r.ok));
  });
  // 复制开源地址（exe/本地无 navigator.clipboard 时用 execCommand 兜底）
  $('#suCopyLink')?.addEventListener('click', async () => {
    const url = 'https://github.com/12dob/YGOCardSearch';
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url);
      else {
        const ta = document.createElement('textarea');
        ta.value = url; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
      }
      toast('⭐', '项目地址已复制，贴给朋友或去 GitHub 点个收藏吧');
    } catch (e) { toast('!', '复制失败，请手动复制下方地址'); }
  });
}


/* ============================================================
   启动
   ============================================================ */
/* ---------------- 主页自动更新（检测 GitHub 大版本 → ghproxy 下载到下载文件夹） ---------------- */
let _updInfo = null;
function _updPop(show, html) {
  const p = $('#updPop'); if (!p) return;
  p.hidden = !show;
  if (html != null) $('#updMsg').innerHTML = html;
}
async function _updCheck() {
  const btn = $('#updateBtn');
  try {
    const r = await apiJSON('api/update/check');
    if (!r || !r.ok) return;           // 无网络/无 Release 时静默，不打扰
    _updInfo = r;
    if (r.major) {
      btn.hidden = false;
      btn.querySelector('span:last-child').textContent = 'v' + r.remote + ' 可用';
      btn.title = `发现新大版本 v${r.remote}（当前 v${r.local}），点击从国内镜像下载。\n${r.notes || ''}`;
    }
  } catch (e) { /* 离线时静默 */ }
}
async function _updDownload() {
  const btn = $('#updateBtn');
  if (btn) btn.disabled = true;
  _updPop(true, '⬇ 正在从国内镜像下载最新版 <b>' + (_updInfo?.remote || '') + '</b> …');
  $('#updBar').style.width = '0%';
  $('#updPath').textContent = '';
  try {
    const r = await apiJSON('api/update/download', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: _updInfo?.remote, asset: _updInfo?.asset })
    });
    if (!r || !r.ok) throw new Error(r?.error || '下载任务启动失败');
    const tid = r.taskId;
    // 轮询进度
    const timer = setInterval(async () => {
      try {
        const s = await apiJSON('api/update/status?id=' + encodeURIComponent(tid));
        if (!s || !s.ok) return;
        const pct = s.total ? Math.min(100, Math.round(s.got * 100 / s.total)) : 0;
        $('#updBar').style.width = pct + '%';
        $('#updMsg').innerHTML = `⬇ 下载中 <b>${pct}%</b> （${(s.got / 1048576).toFixed(1)} MB）`;
        if (s.status === 'done') {
          clearInterval(timer);
          const path = s.result?.path || '';
          $('#updBar').style.width = '100%';
          $('#updPath').textContent = path;
          _updPop(true, '✅ <b>已下载完成！</b> 请打开「下载」文件夹，双击运行最新版 exe 即可使用。');
          try { if (window.Notification && Notification.permission === 'granted')
            new Notification('YGOCardSearch 已更新', { body: '最新版已下载到下载文件夹，去运行它吧' }); } catch (e) {}
          toast('✅', '已更新下载完成，去「下载」文件夹运行最新版');
          if (btn) { btn.hidden = true; btn.disabled = false; }
        } else if (s.status === 'error') {
          clearInterval(timer);
          _updPop(true, '❌ 下载失败：' + esc(s.result?.error || '未知错误') + '<br>可稍后重试或直接去 GitHub Releases 手动下载。');
          if (btn) btn.disabled = false;
        }
      } catch (e) { /* 轮询单次失败，继续 */ }
    }, 1200);
  } catch (e) {
    _updPop(true, '❌ ' + esc(e.message));
    if (btn) btn.disabled = false;
  }
}
function bindUpdate() {
  if (MODE !== 'http') return;
  $('#updateBtn')?.addEventListener('click', _updDownload);
  // 首次检查 + 每 10 分钟复查（不阻塞启动）
  setTimeout(_updCheck, 1200);
  setInterval(_updCheck, 600000);
  try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (e) {}
}

async function boot() {
  MODE = location.protocol === 'file:' ? 'file' : 'http';
  bindTheme();
  bindSetup();
  bindUpdate();
  loadFav();
  try {
    const data = await loadData();
    META = data.meta;
    ROWS = data.rows;
  } catch (e) {
    // 首次启动无索引是正常态：弹配置引导，让用户填卡库路径并重建索引。
    // 只有配置已就绪却仍读不到数据，才显示命令提示（源码运行场景）。
    let ready = true;
    if (MODE === 'http') {
      try { const cfg = await apiJSON('api/config'); ready = cfg && cfg.ready !== false; } catch (_) {}
    }
    if (!ready) {
      $('#boot').innerHTML = `<div class="big" style="font-size:38px">⚙️</div>
        <div class="msg">欢迎使用！请先配置卡库路径并重建索引。</div>
        <div class="msg" style="margin-top:8px"><button class="btn" id="bootSetupBtn" style="margin:auto">打开配置引导</button></div>`;
      $('#bootSetupBtn')?.addEventListener('click', () => openSetup());
      setTimeout(() => openSetup(), 300);
      return;
    }
    $('#boot').innerHTML = `<div class="big" style="font-size:38px">⚠️</div>
      <div class="msg">数据加载失败：${esc(e.message)}</div>
      <div class="msg">请先运行 <code>python3 build_data.py</code></div>`;
    return;
  }
  await loadBanlist();

  prep();
  cacheDom();
  loadDecks();
  buildSidebar();
  buildPoolFilterPanel();
  restorePreset();
  readHash();
  bindEvents();
  applyPresetToUI();
  refresh();
  watchManifest();

  const b = $('#boot');
  b.classList.add('hide');
  setTimeout(() => b.remove(), 340);

  // 首次使用 / 路径未就绪 → 自动弹出配置引导
  if (MODE === 'http') {
    const cfg = await apiJSON('api/config');
    if (cfg && cfg.ready === false) setTimeout(() => openSetup(), 420);
  }
}

async function loadData() {
  if (window.__YGODATA__) return window.__YGODATA__;

  // file:// 下 fetch 会被 CORS 拦，改走 <script> 注入（同源本地脚本不受限）
  if (MODE === 'file') {
    try { await loadScript('data/cards.js'); } catch (e) { /* fall through */ }
    if (window.__YGODATA__) return window.__YGODATA__;
    throw new Error('找不到 data/cards.js，请先运行 python3 build_data.py');
  }

  try {
    const r = await fetch('data/cards.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } catch (e) {
    throw new Error(`无法读取 data/cards.json (${e.message})`);
  }
}

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = res;
    s.onerror = () => rej(new Error('load fail: ' + src));
    document.head.appendChild(s);
  });
}

function prep() {
  PICS = META.source.pics;
  collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  MAINS = new Uint8Array(ROWS.length);
  byId = new Map();
  for (let i = 0; i < ROWS.length; i++) {
    const t = ROWS[i][I.type];
    MAINS[i] = (t & B.MONSTER) ? 0 : (t & B.SPELL) ? 1 : 2;
    byId.set(ROWS[i][I.id], i);
  }
  // 空 desc 补占位，避免搜索时 false
  for (let i = 0; i < ROWS.length; i++) if (!ROWS[i][I.desc]) ROWS[i][I.desc] = '';

  // 预计算效果文本里「」包裹的系列/字段名，供相似卡计算
  seriesMap = new Map();
  const arcRe = /「([^」]{1,40})」/g;
  for (let i = 0; i < ROWS.length; i++) {
    const d = ROWS[i][I.desc];
    if (!d || d.indexOf('「') === -1) { seriesMap.set(ROWS[i][I.id], null); continue; }
    const set = new Set();
    arcRe.lastIndex = 0;
    let m;
    while ((m = arcRe.exec(d))) set.add(m[1]);
    seriesMap.set(ROWS[i][I.id], set);
  }
}

function cacheDom() {
  el.app = document.body;
  el.q = $('#q');
  el.searchBox = $('.search-box');
  el.clear = $('.clear');
  el.smode = $('.smode');
  el.side = $('aside');
  el.sideScroll = $('.side-scroll');
  el.viewport = $('.viewport');
  el.sizer = $('.sizer');
  el.cards = $('.cards');
  el.count = $('.count');
  el.activeChips = $('.active-chips');
  el.sort = $('#sort');
  el.overlay = $('#overlay');
  el.modal = $('#modal');
  el.toasts = $('#toasts');
  el.lightbox = $('#lightbox');
  el.lbImg = $('#lbImg');
  el.favBtn = $('#favBtn');
  el.deckRail = $('#deckRail');
  el.railList = $('#railList');
  el.presetBtn = $('#presetBtn');
  el.combineBtn = $('#combineBtn');
  el.resizer = $('#resizer');
  el.excludeBtn = $('#excludeBtn');
  el.favCount = $('#favCount');
}

/* ============================================================
   侧栏
   ============================================================ */
function buildSidebar() {
  const m = META;
  const h = [];

  // 分类
  h.push(`<div class="grp" data-dim="main">
    <h3><span class="arrow">▾</span>卡片分类<button class="reset" data-reset="main">清除</button></h3>
    <div class="grp-body"><div class="chips" data-key="main">
      ${[['monster', '怪兽', m.mainCount.monster],
      ['spell', '魔法', m.mainCount.spell],
      ['trap', '陷阱', m.mainCount.trap]].map(([v, l, c]) =>
        `<button class="chip" data-v="${v}">${l}<span class="c">${num(c)}</span></button>`).join('')}
    </div></div></div>`);

  // 怪兽类别
  h.push(`<div class="grp" data-dim="mcat">
    <h3><span class="arrow">▾</span>怪兽类别<button class="reset" data-reset="mcat">清除</button></h3>
    <div class="grp-body"><div class="chips" data-key="mcats">
      ${m.monsterCats.map(([b, l, c]) =>
        `<button class="chip" data-v="${b}">${l}<span class="c">${num(c)}</span></button>`).join('')}
    </div></div></div>`);

  // 魔法类别
  h.push(`<div class="grp" data-dim="scat">
    <h3><span class="arrow">▾</span>魔法类别<button class="reset" data-reset="scat">清除</button></h3>
    <div class="grp-body"><div class="chips" data-key="scats">
      ${m.spellCats.map(([b, l, c]) =>
        `<button class="chip" data-v="${b}">${l}<span class="c">${num(c)}</span></button>`).join('')}
    </div></div></div>`);

  // 陷阱类别
  h.push(`<div class="grp" data-dim="tcat">
    <h3><span class="arrow">▾</span>陷阱类别<button class="reset" data-reset="tcat">清除</button></h3>
    <div class="grp-body"><div class="chips" data-key="tcats">
      ${m.trapCats.map(([b, l, c]) =>
        `<button class="chip" data-v="${b}">${l}<span class="c">${num(c)}</span></button>`).join('')}
    </div></div></div>`);

  // 属性
  // 禁卡表（数据来源 config/lflist.conf）
  const banCnt = { 0: 0, 1: 0, 2: 0 };
  for (const v of BAN.values()) banCnt[v] = (banCnt[v] || 0) + 1;
  if (BAN.size) {
    h.push(`<div class="grp" data-dim="ban">
      <h3><span class="arrow">▾</span>禁卡表 <span class="grp-note">${esc(BAN_META ? BAN_META.name : '')}</span><button class="reset" data-reset="ban">清除</button></h3>
      <div class="grp-body"><div class="chips" data-key="ban">
        ${[0, 1, 2].map(v =>
          `<button class="chip ban-chip b${v}" data-v="${v}">${BAN_LABEL[v]}<span class="c">${num(banCnt[v] || 0)}</span></button>`).join('')}
      </div></div></div>`);
  }

  h.push(`<div class="grp" data-dim="attr">
    <h3><span class="arrow">▾</span>属性<button class="reset" data-reset="attr">清除</button></h3>
    <div class="grp-body"><div class="chips" data-key="attrs">
      ${m.attrs.map(([c, l, n]) =>
        `<button class="chip at" data-code="${c}" data-v="${c}">${l}<span class="c">${num(n)}</span></button>`).join('')}
    </div></div></div>`);

  // 种族
  h.push(`<div class="grp" data-dim="race">
    <h3><span class="arrow">▾</span>种族<button class="reset" data-reset="race">清除</button></h3>
    <div class="grp-body"><div class="chips" data-key="races">
      ${m.races.map(([c, l, n]) =>
        `<button class="chip" data-v="${c}">${l}<span class="c">${num(n)}</span></button>`).join('')}
    </div></div></div>`);

  // 字段 / 系列（数据来源 config/strings.conf 的 !setname；580 个，带搜索框）
  h.push(`<div class="grp" data-dim="series">
    <h3><span class="arrow">▾</span>字段 / 系列<button class="reset" data-reset="series">清除</button></h3>
    <div class="grp-body">
      <input class="serch" id="seriesQ" type="search" placeholder="搜索系列名…" autocomplete="off">
      <div class="chips scrollable" data-key="series"></div>
    </div></div>`);

  // 效果分类（数据来源 script/c*.lua 的 SetCategory(CATEGORY_*)）
  h.push(`<div class="grp" data-dim="cats">
    <h3><span class="arrow">▾</span>效果分类<button class="reset" data-reset="cats">清除</button></h3>
    <div class="grp-body"><div class="chips" data-key="cats">
      ${m.cats.map(([n, c]) =>
        `<button class="chip" data-v="${esc(n)}">${esc(n)}<span class="c">${num(c)}</span></button>`).join('')}
    </div></div></div>`);

  // 等级
  const lvBtns = Array.from({ length: m.maxLevel || 13 }, (_, i) => i + 1)
    .map(n => `<button data-lv="${n}">${n}</button>`).join('');
  h.push(`<div class="grp" data-dim="lv">
    <h3><span class="arrow">▾</span>等级 / 阶级 / LINK<button class="reset" data-reset="lv">清除</button></h3>
    <div class="grp-body">
      <div class="lv-bar" data-key="lv">${lvBtns}</div>
      <div class="range" style="margin-top:7px">
        <input type="number" min="0" max="13" placeholder="最小" data-r="lvMin">
        <span class="sep">—</span>
        <input type="number" min="0" max="13" placeholder="最大" data-r="lvMax">
      </div>
    </div></div>`);

  // 攻击力 / 守备力
  h.push(`<div class="grp" data-dim="num">
    <h3><span class="arrow">▾</span>攻击力 / 守备力<button class="reset" data-reset="num">清除</button></h3>
    <div class="grp-body">
      <div class="range">
        <input type="number" placeholder="ATK≥" data-r="atkMin">
        <span class="sep">—</span>
        <input type="number" placeholder="ATK≤" data-r="atkMax">
      </div>
      <div class="range" style="margin-top:6px">
        <input type="number" placeholder="DEF≥" data-r="defMin">
        <span class="sep">—</span>
        <input type="number" placeholder="DEF≤" data-r="defMax">
      </div>
    </div></div>`);

  // 灵摆刻度
  h.push(`<div class="grp" data-dim="scale">
    <h3><span class="arrow">▾</span>灵摆刻度<button class="reset" data-reset="scale">清除</button></h3>
    <div class="grp-body">
      <div class="range">
        <input type="number" min="0" max="13" placeholder="刻度≥" data-r="scaleMin">
        <span class="sep">—</span>
        <input type="number" min="0" max="13" placeholder="刻度≤" data-r="scaleMax">
      </div>
    </div></div>`);

  // 其他
  h.push(`<div class="grp" data-dim="flag">
    <h3><span class="arrow">▾</span>其它<button class="reset" data-reset="flag">清除</button></h3>
    <div class="grp-body">
      <label class="switch-row"><input type="checkbox" data-f="onlyImg">只看有卡图</label>
      <label class="switch-row"><input type="checkbox" data-f="onlyFav">只看收藏（★）</label>
      <label class="switch-row"><input type="checkbox" data-f="hideNoImg" checked disabled style="opacity:.4">隐藏无图占位</label>
    </div></div>`);

  h.push(`<div class="grp">
    <h3 style="cursor:default">默认条件</h3>
    <div class="grp-body" style="display:flex;gap:6px;flex-wrap:wrap">
      <button class="btn" id="savePreset" style="height:28px;font-size:12px">设为默认</button>
      <button class="btn" id="clearPreset" style="height:28px;font-size:12px">取消默认</button>
    </div></div>`);

  el.sideScroll.innerHTML = h.join('');
  renderSeriesChips('');
  el.sideScroll.querySelector('#seriesQ').addEventListener('input', (e) => {
    renderSeriesChips(e.target.value.trim());
  });

  // 折叠
  el.sideScroll.querySelectorAll('.grp > h3').forEach(h3 => {
    h3.addEventListener('click', (e) => {
      if (e.target.closest('.reset')) return;
      h3.parentElement.classList.toggle('collapsed');
    });
  });

  // 分类 chip：全部委托到侧栏容器（DOM 重建也不会丢监听）
  const NUM_SETS = new Set(['mcats', 'scats', 'tcats', 'attrs', 'races', 'ban']);
  el.sideScroll.addEventListener('click', e => {
    const b = e.target.closest('.chip'); if (!b) return;
    const box = b.closest('[data-key]'); if (!box) return;
    const key = box.dataset.key;
    if (key === 'main') {
      state.main = state.main === b.dataset.v ? null : b.dataset.v;
    } else if (key === 'series') {
      const v = b.dataset.v;
      state.series.has(v) ? state.series.delete(v) : state.series.add(v);
    } else if (key === 'cats') {
      const v = b.dataset.v;
      state.cats.has(v) ? state.cats.delete(v) : state.cats.add(v);
    } else if (NUM_SETS.has(key)) {
      const v = Number(b.dataset.v);
      const set = state[key];
      if (!set) return;
      set.has(v) ? set.delete(v) : set.add(v);
    } else {
      return;
    }
    syncChips(); refresh();
  });

  // 等级按钮（多选）
  el.sideScroll.querySelector('[data-key="lv"]').addEventListener('click', e => {
    const b = e.target.closest('button[data-lv]'); if (!b) return;
    state.lvSet = state.lvSet || new Set();
    const v = Number(b.dataset.lv);
    state.lvSet.has(v) ? state.lvSet.delete(v) : state.lvSet.add(v);
    b.setAttribute('aria-pressed', state.lvSet.has(v));
    refresh();
  });

  // 数值输入
  el.sideScroll.querySelectorAll('input[data-r]').forEach(inp => {
    inp.addEventListener('input', () => {
      const k = inp.dataset.r;
      const v = inp.value.trim();
      state[k] = v === '' ? null : Number(v);
      refresh();
    });
  });

  // 开关
  el.sideScroll.querySelectorAll('input[data-f]').forEach(inp => {
    inp.addEventListener('change', () => {
      state[inp.dataset.f] = inp.checked;
      refresh();
    });
  });

  // 分组清除
  el.sideScroll.querySelectorAll('[data-reset]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const d = btn.dataset.reset;
      if (d === 'main') state.main = null;
      if (d === 'mcat') state.mcats.clear();
      if (d === 'scat') state.scats.clear();
      if (d === 'tcat') state.tcats.clear();
      if (d === 'attr') state.attrs.clear();
      if (d === 'race') state.races.clear();
      if (d === 'series') { state.series.clear(); }
      if (d === 'cats') { state.cats.clear(); }
      if (d === 'ban') { state.ban.clear(); }
      if (d === 'lv') { state.lvSet = new Set(); state.lvMin = state.lvMax = null; }
      if (d === 'num') { state.atkMin = state.atkMax = state.defMin = state.defMax = null; }
      if (d === 'scale') { state.scaleMin = state.scaleMax = null; }
      if (d === 'flag') { state.onlyImg = false; state.onlyFav = false; }
      applyPresetToUI(); syncChips(); refresh();
    });
  });

  // 默认条件（侧栏）
  $('#savePreset').addEventListener('click', () => {
    const nm = prompt('配置名称（同名覆盖）', activePreset()?.name || '我的配置');
    if (nm == null) return;
    const hit = saveAsPreset(nm);
    updateModeBtns();
    toast('⚙', '已保存配置：' + hit.name);
  });
  $('#clearPreset').addEventListener('click', () => {
    const st = loadPresetStore();
    st.activeId = null;
    savePresetStore(st);
    updateModeBtns();
    toast('·', '已取消默认配置');
  });
}

/* ---------------------------------------------------------- 系列 chip 渲染 */
function renderSeriesChips(filter) {
  const box = el.sideScroll.querySelector('[data-key="series"]');
  if (!box) return;
  const f = (filter || '').toLowerCase();
  const all = META.series;                       // [[name, count], ...] 已按数量降序
  const picked = [...state.series];

  let list = f ? all.filter(([n]) => n.toLowerCase().includes(f)) : all;
  // 已选中的永远置顶，避免搜索时"消失"
  const selRows = picked.map(n => {
    const hit = all.find(x => x[0] === n);
    return [n, hit ? hit[1] : 0];
  });
  list = list.filter(([n]) => !state.series.has(n));

  const LIMIT = f ? 300 : 40;
  const shown = list.slice(0, LIMIT);

  const html = [];
  for (const [n, c] of selRows) {
    html.push(`<button class="chip" data-v="${esc(n)}" aria-pressed="true">${esc(n)}<span class="c">${num(c)}</span></button>`);
  }
  for (const [n, c] of shown) {
    html.push(`<button class="chip" data-v="${esc(n)}">${esc(n)}<span class="c">${num(c)}</span></button>`);
  }
  if (list.length > LIMIT) {
    html.push(`<div class="more">还有 ${num(list.length - LIMIT)} 个，继续输入缩小范围</div>`);
  }
  if (!html.length) html.push(`<div class="more">没有匹配的系列</div>`);
  box.innerHTML = html.join('');
}

/* ============================================================
   查询解析：同义词归一 + 自动分词
   ============================================================ */

// 玩家口语 → 卡牌文本里的正式写法（左侧等价于右侧）
const SYN = {
  '加入手牌': '加入手卡', '加入手札': '加入手卡', '加手牌': '加入手卡',
  '加入手卡牌': '加入手卡', '拿回手牌': '加入手卡', '回收手牌': '加入手卡',
  '手牌': '手卡', '手札': '手卡',
  '送去墓场': '送去墓地', '送墓': '送去墓地', '进墓地': '送去墓地',
  '抽牌': '抽卡', '抽一张': '抽1张', '摸牌': '抽卡',
  '陷阱卡': '陷阱', '魔法卡': '魔法', '怪兽卡': '怪兽',
  '特召': '特殊召唤', '特招': '特殊召唤',
  '除外区': '除外', '移除': '除外',
  '卡组破坏': '卡组', '牌组': '卡组', '牌库': '卡组',
  '祭品': '解放', '献祭': '解放',
  '炸': '破坏', '炸卡': '破坏', '康': '无效',
  '堆墓': '送去墓地', '堆墓地': '送去墓地', '筛墓': '送去墓地',
  '滤牌': '抽卡', '过牌': '抽卡', '抽滤': '抽卡', '抽牌': '抽卡',
  '弹回手牌': '回到手卡', '弹回手卡': '回到手卡', '返回手牌': '回到手卡', '回到手牌': '回到手卡',
  'XYZ': '超量', 'xyz': '超量', '同步': '同调', 'link': '连接',
  '攻守': '攻击力', '打点': '攻击力',
  '康掉': '无效', 'counter': '无效',
  '检索': '加入手卡', '查找': '加入手卡'
};

// 分词词典（长的放前面，正向最大匹配）
const LEX = [
  '特殊召唤', '加入手卡', '送去墓地', '从卡组', '从墓地', '从手卡',
  '从额外卡组', '攻击力', '守备力', '表示形式', '效果无效', '通常陷阱',
  '通常魔法', '永续陷阱', '永续魔法', '反击陷阱', '装备魔法', '场地魔法',
  '速攻魔法', '仪式魔法', '仪式怪兽', '融合怪兽', '同调怪兽', '超量怪兽',
  '连接怪兽', '灵摆怪兽', '衍生物', '灵摆刻度', '魔法卡', '陷阱卡', '怪兽卡',
  '墓地', '手卡', '卡组', '场上', '除外', '破坏', '解放', '抽卡', '检索',
  '召唤', '反转', '特殊', '无效', '仪式', '融合', '同调', '超量', '连接',
  '灵摆', '装备', '场地', '速攻', '永续', '反击', '通常', '效果', '怪兽',
  '魔法', '陷阱', '攻击', '守备', '等级', '阶级', '种族', '属性'
];
// 同义词表的 key 也要能被整体切出来，否则"加入手牌"会被拆成"加入"+"手卡"
const LEX_SET = new Set([...LEX, ...Object.keys(SYN)]);
const LEX_SORTED = [...LEX_SET].sort((a, b) => b.length - a.length);

// 正向最大匹配分词（词典优先 + 虚词跳过；纯卡名回退 2-gram）
function segment(str) {
  const out = [];
  const L = str.length;
  // lexAhead[i]：从位置 i 起（含 i）往后是否还能匹配到任意词典词
  const lexAhead = new Array(L + 1).fill(false);
  for (let p = L - 1; p >= 0; p--) {
    let has = false;
    for (let len = Math.min(6, L - p); len >= 2; len--) {
      if (LEX_SET.has(str.substr(p, len))) { has = true; break; }
    }
    lexAhead[p] = has || lexAhead[p + 1];
  }
  const matchAt = (i) => {
    for (let len = Math.min(6, L - i); len >= 2; len--) {
      const sub = str.substr(i, len);
      if (LEX_SET.has(sub)) return sub;
    }
    return null;
  };
  let i = 0;
  while (i < L) {
    const hit = matchAt(i);
    if (hit) { out.push(hit); i += hit.length; continue; }
    // 后面还有词典词 → 当前字多为虚词/量词；但若本身是单字同义词（炸/康等）则保留映射
    if (lexAhead[i + 1]) {
      const ch = str.substr(i, 1);
      const syn = SYN[ch];
      if (syn && syn !== ch) out.push(syn);
      i += 1; continue;
    }
    // 后面没有词典词（纯卡名等）→ 保留 2-gram 模糊匹配能力
    if (L - i >= 2) { out.push(str.substr(i, 2)); i += 2; }
    else i += 1;
  }
  return out;
}

// 全角 → 半角
function toHalfWidth(s) {
  return s.replace(/[\uff01-\uff5e]/g, c =>
    String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');
}

/**
 * 把用户输入变成可匹配的词组：
 *   "墓地陷阱卡加入手牌" → ["墓地","陷阱","加入手卡"]
 *   "加入手牌"           → ["加入手卡"]
 */
function parseQuery(input) {
  let s = toHalfWidth(String(input || '')).trim();
  if (!s) return [];

  const rawParts = s.split(/\s+/).filter(Boolean);
  const words = [];

  for (const part of rawParts) {
    // 纯 ASCII/数字 或短词 → 不切
    if (/^[a-zA-Z0-9\-_\.]+$/.test(part) || part.length <= 3) {
      words.push(part);
    } else {
      // 先看整体是不是已知词（如"加入手牌"经同义映射就是 4 字）
      words.push(...segment(part));
    }
  }

  // 同义词归一 + 去重
  const out = [];
  const seen = new Set();
  for (let w of words) {
    w = w.toLowerCase();
    w = SYN[w] || w;
    if (w.length === 1 && /[的了和与或是在把被对为]/.test(w)) continue; // 丢弃虚词
    if (!w || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

/* ---------------------------------------------------------- 侧栏同步 */
function syncChips() {
  const q = (sel) => el.sideScroll.querySelector(sel);
  q('[data-key="main"]').querySelectorAll('.chip').forEach(b =>
    b.setAttribute('aria-pressed', state.main === b.dataset.v));
  const sets = [['mcats', state.mcats], ['scats', state.scats], ['tcats', state.tcats],
  ['attrs', state.attrs], ['races', state.races], ['ban', state.ban]];
  for (const [key, set] of sets) {
    q(`[data-key="${key}"]`).querySelectorAll('.chip').forEach(b =>
      b.setAttribute('aria-pressed', set.has(Number(b.dataset.v))));
  }
  // 系列是字符串键，且动态渲染 → 重绘一次
  renderSeriesChips(el.sideScroll.querySelector('#seriesQ').value.trim());
  q('[data-key="cats"]').querySelectorAll('.chip').forEach(b =>
    b.setAttribute('aria-pressed', state.cats.has(b.dataset.v)));
  const lvSet = state.lvSet || new Set();
  q('[data-key="lv"]').querySelectorAll('button[data-lv]').forEach(b =>
    b.setAttribute('aria-pressed', lvSet.has(Number(b.dataset.lv))));

  // 相关组显隐
  const isMon = state.main === 'monster', isSpell = state.main === 'spell', isTrap = state.main === 'trap';
  const show = (dim, on) => {
    const g = el.sideScroll.querySelector(`.grp[data-dim="${dim}"]`);
    if (g) g.style.display = on ? '' : 'none';
  };
  show('mcat', !state.main || isMon);
  show('scat', !state.main || isSpell);
  show('tcat', !state.main || isTrap);
  // 属性/种族始终显示：有 71 张「陷阱怪兽」也带属性/种族，能被筛出
  show('attr', true);
  show('race', true);
  show('lv', !state.main || isMon);
  show('scale', !state.main || isMon);
}

function updateModeBtns() {
  if (el.combineBtn) {
    el.combineBtn.textContent = state.combine === 'and' ? 'AND' : 'OR';
    el.combineBtn.classList.toggle('on', state.combine === 'or');
    el.combineBtn.title = state.combine === 'and'
      ? '维度之间：全部满足（点一下改成任一满足）'
      : '维度之间：任一满足（点一下改成全部满足）';
  }
  if (el.excludeBtn) {
    el.excludeBtn.classList.toggle('on', state.exclude);
    el.excludeBtn.title = state.exclude
      ? '排除模式：选中项表示"不要这些"'
      : '把选中项变成排除';
  }
  document.body.classList.toggle('negate', state.exclude);

  // 顶栏「默认」按钮：已有保存配置时高亮，并显示当前激活的配置名
  if (el.presetBtn) {
    const cur = activePreset();
    el.presetBtn.classList.toggle('on', !!cur);
    const label = el.presetBtn.querySelector('span:last-child');
    if (label) label.textContent = cur ? cur.name : '默认';
    el.presetBtn.title = cur
      ? `当前配置：${cur.name}（点击切换 / 另存）`
      : '把当前搜索词 + 筛选条件存成一套命名配置，下次打开自动套用';
  }
}

function applyPresetToUI() {
  updateModeBtns();
  const setVal = (sel, v) => { const e = el.sideScroll.querySelector(sel); if (e) e.value = v == null ? '' : v; };
  setVal('[data-r="lvMin"]', state.lvMin); setVal('[data-r="lvMax"]', state.lvMax);
  setVal('[data-r="atkMin"]', state.atkMin); setVal('[data-r="atkMax"]', state.atkMax);
  setVal('[data-r="defMin"]', state.defMin); setVal('[data-r="defMax"]', state.defMax);
  setVal('[data-r="scaleMin"]', state.scaleMin); setVal('[data-r="scaleMax"]', state.scaleMax);
  const setChk = (sel, v) => { const e = el.sideScroll.querySelector(sel); if (e) e.checked = !!v; };
  setChk('[data-f="onlyImg"]', state.onlyImg);
  setChk('[data-f="onlyFav"]', state.onlyFav);
}

/* ============================================================
   过滤
   ============================================================ */
function inRange(v, min, max) {
  if (min == null && max == null) return true;
  if (v == null) return false;
  if (min != null && v < min) return false;
  if (max != null && v > max) return false;
  return true;
}

const MAIN_ID = { monster: 0, spell: 1, trap: 2 };

/**
 * 维度过滤器。
 * 返回"已启用维度"的命中结果数组；skip 表示分面计数时忽略该维度。
 * 排除模式（state.exclude）在维度内部取反。
 * 维度间关系由 state.combine 决定：and = 全满足 / or = 任一满足。
 */
/**
 * 维度过滤器核心。读状态对象 st 的维度 + 搜索词 terms。
 * 主页传 (state, qTerms, state.mode, state.fields)，
 * 卡组池筛选传 (poolState, poolTerms, 'all', 'both')。
 */
function rowDims(r, skip, st, terms, mode, fields) {
  const t = r[I.type];
  const mi = MAINS[r.__i];
  const hits = [];
  const push = (v) => { if (v !== undefined) hits.push(v); };
  const neg = st.exclude;

  // 搜索词
  if (skip !== 'q' && terms.length) {
    const name = r[I.name] || '';
    const desc = r[I.desc] || '';
    let hay;
    if (fields === 'desc') hay = desc;
    else if (fields === 'name') hay = name;
    else hay = name + '\u0001' + desc;
    const low = hay.toLowerCase();
    push(mode === 'all'
      ? terms.every(k => low.indexOf(k) !== -1)
      : terms.some(k => low.indexOf(k) !== -1));
  }

  if (skip !== 'main' && st.main) push(mi === MAIN_ID[st.main]);

  if (skip !== 'mcat' && st.mcats.size) {
    let ok = false;
    if (mi === 0) for (const b of st.mcats) if (t & b) { ok = true; break; }
    push(neg ? !ok : ok);
  }

  if (skip !== 'scat' && st.scats.size) {
    const sub = t & (B.RITUAL | B.QUICK | B.CONT | B.EQUIP | B.FIELD);
    const ok = mi === 1 && st.scats.has(sub);
    push(neg ? !ok : ok);
  }

  if (skip !== 'tcat' && st.tcats.size) {
    const sub = t & (B.CONT | B.COUNTER);
    const ok = mi === 2 && st.tcats.has(sub);
    push(neg ? !ok : ok);
  }

  if (skip !== 'attr' && st.attrs.size) {
    const ok = st.attrs.has(r[I.attr]);
    push(neg ? !ok : ok);
  }

  if (skip !== 'race' && st.races.size) {
    const ok = st.races.has(r[I.race]);
    push(neg ? !ok : ok);
  }

  if (skip !== 'ban' && st.ban.size) {
    const b = banOf(r[I.id]);
    const ok = b >= 0 && st.ban.has(b);
    push(neg ? !ok : ok);
  }

  if (skip !== 'series' && st.series.size) {
    const arr = r[I.series];
    let ok = false;
    if (arr) for (let i = 0; i < arr.length; i++) {
      if (st.series.has(arr[i])) { ok = true; break; }
    }
    push(neg ? !ok : ok);
  }

  if (skip !== 'cats' && st.cats.size) {
    const arr = r[I.cats];
    let ok = false;
    if (arr) for (let i = 0; i < arr.length; i++) {
      if (st.cats.has(arr[i])) { ok = true; break; }
    }
    push(neg ? !ok : ok);
  }

  if (skip !== 'lv') {
    const lvSet = st.lvSet;
    if (lvSet && lvSet.size) {
      const ok = lvSet.has(r[I.level]);
      push(neg ? !ok : ok);
    }
    if (st.lvMin != null || st.lvMax != null) {
      const ok = inRange(r[I.level], st.lvMin, st.lvMax);
      push(neg ? !ok : ok);
    }
  }

  if (skip !== 'num') {
    if (st.atkMin != null || st.atkMax != null) {
      const ok = inRange(r[I.atk], st.atkMin, st.atkMax);
      push(neg ? !ok : ok);
    }
    if (st.defMin != null || st.defMax != null) {
      const ok = inRange(r[I.dfn], st.defMin, st.defMax);
      push(neg ? !ok : ok);
    }
  }

  if (skip !== 'scale' && (st.scaleMin != null || st.scaleMax != null)) {
    const sv = r[I.scale];
    const ok = sv != null && inRange(sv, st.scaleMin, st.scaleMax);
    push(neg ? !ok : ok);
  }

  if (skip !== 'flag') {
    if (st.onlyImg) push(r[I.hasImg] ? true : false);
    if (st.onlyFav) push(favorites.has(r[I.id]));
  }

  if (!hits.length) return true;
  if (st.combine === 'or') return hits.some(Boolean);
  return hits.every(Boolean);
}

// 主页：全局 state + 搜索词
function matchRow(r, skip) {
  return rowDims(r, skip, state, qTerms, state.mode, state.fields);
}

function doFilter() {
  const out = [];
  const scored = qTerms.length > 0;
  for (let i = 0; i < ROWS.length; i++) {
    const r = ROWS[i];
    r.__i = i;
    if (!matchRow(r, null)) continue;
    if (scored) r.__score = relevance(r);
    out.push(r);
  }
  sortRows(out);
  filtered = out;
}

/**
 * 相关度：
 *  - 无空格输入：看"单个效果/句子里命中了几个词"，取最大值（一句命中多词排最前）
 *  - 有空格输入：看"命中了几个不同的效果段 + 总命中词数"
 */
function relevance(r) {
  const desc = (r[I.desc] || '').toLowerCase();
  const name = (r[I.name] || '').toLowerCase();
  // 按效果段落切：①②③ / ● / 换行，都视为句子边界
  const segs = desc.split(/[\n\u2460-\u2473\u25cf\u246a-\u2473]+/).filter(Boolean);
  const all = [name, ...segs];

  let bestSeg = 0;      // 单段命中词数
  let bestCompact = 0;  // 该段命中词的紧凑度：命中词占句子长度比例
  let bestProx = 0;     // 同句内关键词靠得多近（0~1，越近越大）
  let hitSegs = 0;      // 命中词的效果段数
  let totalHits = 0;    // 总命中次数

  for (const seg of all) {
    let c = 0;
    for (const t of qTerms) if (seg.indexOf(t) !== -1) c++;
    if (c === 0) continue;
    hitSegs++; totalHits += c;
    if (c > bestSeg) {
      bestSeg = c;
      // 命中的关键词总长度 / 句子长度 → 越高说明这句话越是"专门讲这些词"
      const kwLen = qTerms.reduce((n, t) => n + (seg.indexOf(t) !== -1 ? t.length : 0), 0);
      bestCompact = kwLen / Math.max(1, seg.length);
    }
    // 同一句里两个关键词的间距：越近分越高（"手卡破坏"里手卡和破坏紧挨着 → 满分）
    if (qTerms.length > 1) {
      const pr = segProximity(seg, qTerms);
      if (pr.count >= 2 && pr.gap >= 0) {
        const v = 1 / (1 + pr.gap / 6);
        if (v > bestProx) bestProx = v;
      }
    }
  }

  const nameHits = qTerms.filter(t => name.indexOf(t) !== -1).length;

  if (!qSpaced) {
    // 无空格：单句命中词数为主 → 其次看词挨得多紧 → 再看句子紧凑度
    return bestSeg * 10000 + Math.round(bestProx * 4000)
      + Math.round(bestCompact * 300) + nameHits * 200;
  }
  // 有空格：命中的效果段数为主，同样奖励句内靠得近的结果
  return hitSegs * 1200 + totalHits * 120 + Math.round(bestProx * 2500)
    + Math.round(bestCompact * 200) + nameHits * 300;
}

/**
 * 同一句里所有命中词的最小覆盖窗口。
 * gap = 窗口长度 - 命中词总长度 → 0 表示几个词首尾紧贴。
 */
function segProximity(seg, terms) {
  const hits = [];
  for (const t of terms) {
    let p = seg.indexOf(t);
    while (p !== -1) {
      hits.push({ s: p, e: p + t.length, t });
      p = seg.indexOf(t, p + 1);
    }
  }
  if (hits.length < 2) return { count: hits.length, gap: -1, span: 0 };
  hits.sort((a, b) => a.s - b.s);
  const need = new Set(hits.map(h => h.t)).size;
  const cnt = new Map();
  let have = 0, bestGap = Infinity, bestSpan = 0;
  for (let l = 0, r = 0; r < hits.length; r++) {
    const c = hits[r].t;
    cnt.set(c, (cnt.get(c) || 0) + 1);
    if (cnt.get(c) === 1) have++;
    while (have === need && l <= r) {
      let lenSum = 0;
      const seen = new Set();
      for (let k = l; k <= r; k++) {
        if (seen.has(hits[k].t)) continue;
        seen.add(hits[k].t); lenSum += hits[k].t.length;
      }
      const span = hits[r].e - hits[l].s;
      const gap = Math.max(0, span - lenSum);
      if (gap < bestGap) { bestGap = gap; bestSpan = span; }
      const lc = hits[l].t;
      const n2 = cnt.get(lc) - 1;
      cnt.set(lc, n2);
      if (n2 === 0) have--;
      l++;
    }
  }
  return { count: need, gap: bestGap === Infinity ? -1 : bestGap, span: bestSpan };
}

function sortRows(a) {
  const s = state.sort;
  // 有搜索词且用默认排序时，按相关度排
  if (qTerms.length && s === 'id-asc') {
    a.sort((x, y) => (y.__score || 0) - (x.__score || 0) || x[I.id] - y[I.id]);
    return;
  }
  if (s === 'id-asc') return;                       // 数据本身按 id 升序
  if (s === 'id-desc') { a.reverse(); return; }
  if (s === 'name') { a.sort((x, y) => collator.compare(x[I.name], y[I.name])); return; }
  if (s === 'atk-desc') { a.sort((x, y) => y[I.atk] - x[I.atk]); return; }
  if (s === 'atk-asc') { a.sort((x, y) => x[I.atk] - y[I.atk]); return; }
  if (s === 'def-desc') { a.sort((x, y) => y[I.dfn] - x[I.dfn]); return; }
  if (s === 'lv-desc') { a.sort((x, y) => y[I.level] - x[I.level] || y[I.atk] - x[I.atk]); return; }
}

/* ============================================================
   刷新（分面计数 + 渲染）
   ============================================================ */
let rafPending = false;

function refresh() {
  qTerms = parseQuery(state.q);
  qSpaced = /\s/.test(state.q.trim());   // 是否用空格分了词
  doFilter();
  updateCounts();
  updateActiveChips();
  layout();
  viewportTop();
  render();
  writeHash();
}

let refreshTimer = null;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 110);
}

/* 分面计数：忽略自身维度重算，让"选了一个后还能剩多少"实时可见 */
function updateCounts() {
  // 只在没有其它维度约束时才有意义？直接全算，代价可接受
  const dims = ['main', 'mcat', 'scat', 'tcat', 'ban', 'attr', 'race', 'lv'];
  const acc = {};
  for (const d of dims) acc[d] = Object.create(null);

  const needMain = true;
  for (let i = 0; i < ROWS.length; i++) {
    const r = ROWS[i];
    for (const d of dims) {
      if (!matchRow(r, d)) continue;
      const mi = MAINS[i];
      if (d === 'main') acc.main[mi] = (acc.main[mi] || 0) + 1;
      else if (d === 'mcat') {
        if (mi !== 0) continue;
        for (const [bit] of META.monsterCats) {
          if (r[I.type] & bit) acc.mcat[bit] = (acc.mcat[bit] || 0) + 1;
        }
      } else if (d === 'scat') {
        if (mi !== 1) continue;
        const sub = r[I.type] & (B.RITUAL | B.QUICK | B.CONT | B.EQUIP | B.FIELD);
        acc.scat[sub] = (acc.scat[sub] || 0) + 1;
      } else if (d === 'tcat') {
        if (mi !== 2) continue;
        const sub = r[I.type] & (B.CONT | B.COUNTER);
        acc.tcat[sub] = (acc.tcat[sub] || 0) + 1;
      } else if (d === 'ban') {
        const b = banOf(r[I.id]);
        if (b >= 0) acc.ban[b] = (acc.ban[b] || 0) + 1;
      } else if (d === 'attr') {
        acc.attr[r[I.attr]] = (acc.attr[r[I.attr]] || 0) + 1;
      } else if (d === 'race') {
        acc.race[r[I.race]] = (acc.race[r[I.race]] || 0) + 1;
      } else if (d === 'lv') {
        acc.lv[r[I.level]] = (acc.lv[r[I.level]] || 0) + 1;
      }
    }
  }

  const setC = (sel, code, n) => {
    const b = el.sideScroll.querySelector(`${sel}[data-v="${code}"]`);
    if (!b) return;
    const span = b.querySelector('.c');
    if (span) span.textContent = num(n);
    b.classList.toggle('empty', n === 0);
  };
  const mainMap = { monster: 0, spell: 1, trap: 2 };
  for (const k of Object.keys(mainMap)) {
    const b = el.sideScroll.querySelector(`[data-key="main"] .chip[data-v="${k}"]`);
    if (!b) continue;
    const n = acc.main[mainMap[k]] || 0;
    const c = b.querySelector('.c'); if (c) c.textContent = num(n);
    b.classList.toggle('empty', n === 0);
  }
  for (const [bit] of META.monsterCats) setC('[data-key="mcats"] .chip', bit, acc.mcat[bit] || 0);
  for (const [sub] of META.spellCats) setC('[data-key="scats"] .chip', sub, acc.scat[sub] || 0);
  for (const [sub] of META.trapCats) setC('[data-key="tcats"] .chip', sub, acc.tcat[sub] || 0);
  for (const [code] of META.attrs) setC('[data-key="attrs"] .chip', code, acc.attr[code] || 0);
  for (const v of [0, 1, 2]) {
    const b = el.sideScroll.querySelector(`[data-key="ban"] .chip[data-v="${v}"]`);
    if (!b) continue;
    const c = b.querySelector('.c'); if (c) c.textContent = num(acc.ban[v] || 0);
    b.classList.toggle('empty', !(acc.ban[v] || 0));
  }
  for (const [code] of META.races) setC('[data-key="races"] .chip', code, acc.race[code] || 0);
  el.sideScroll.querySelectorAll('[data-key="lv"] button[data-lv]').forEach(b => {
    const n = acc.lv[Number(b.dataset.lv)] || 0;
    b.disabled = n === 0;
    b.title = n ? `${n} 张` : '无';
  });
}

function updateActiveChips() {
  const parts = [];
  const add = (label, onReset) => parts.push({ label, onReset });
  if (state.q) add(`“${state.q}”`, () => { state.q = ''; el.q.value = ''; el.searchBox.classList.remove('has-val'); });
  if (state.main) add({ monster: '怪兽', spell: '魔法', trap: '陷阱' }[state.main], () => state.main = null);
  for (const b of state.mcats) { const l = labelOf(META.monsterCats, b); add(l, () => state.mcats.delete(b)); }
  for (const b of state.scats) { const l = labelOf(META.spellCats, b); add(l, () => state.scats.delete(b)); }
  for (const b of state.tcats) { const l = labelOf(META.trapCats, b); add(l, () => state.tcats.delete(b)); }
  for (const c of state.attrs) add('属性' + ATTR_LABEL[c], () => state.attrs.delete(c));
  for (const c of state.races) add(RACE_LABEL[c], () => state.races.delete(c));
  if (state.lvSet) for (const n of state.lvSet) add(`等级${n}`, () => state.lvSet.delete(n));
  if (state.lvMin != null || state.lvMax != null) add(`等级 ${state.lvMin ?? ''}–${state.lvMax ?? ''}`, () => { state.lvMin = state.lvMax = null; });
  if (state.atkMin != null || state.atkMax != null) add(`ATK ${state.atkMin ?? ''}–${state.atkMax ?? ''}`, () => { state.atkMin = state.atkMax = null; });
  if (state.defMin != null || state.defMax != null) add(`DEF ${state.defMin ?? ''}–${state.defMax ?? ''}`, () => { state.defMin = state.defMax = null; });
  if (state.scaleMin != null || state.scaleMax != null) add(`刻度 ${state.scaleMin ?? ''}–${state.scaleMax ?? ''}`, () => { state.scaleMin = state.scaleMax = null; });
  for (const n of state.series) add('字段:' + n, () => state.series.delete(n));
  for (const v of state.ban) add('禁卡表:' + BAN_LABEL[v], () => state.ban.delete(v));
  for (const n of state.cats) add('分类:' + n, () => state.cats.delete(n));
  if (state.onlyImg) add('有卡图', () => state.onlyImg = false);
  if (state.onlyFav) add('收藏', () => state.onlyFav = false);

  el.count.innerHTML = `<b>${num(filtered.length)}</b> 张`;
  el.activeChips.innerHTML = parts.length
    ? parts.map((p, i) => `<span class="achip"><b>${esc(p.label)}</b><button data-ci="${i}">×</button></span>`).join('')
      + `<button class="btn" id="clearAll" style="height:22px;font-size:11px;padding:0 8px">全部清除</button>`
    : '';

  el.activeChips.querySelectorAll('[data-ci]').forEach(b => {
    b.addEventListener('click', () => {
      parts[Number(b.dataset.ci)].onReset();
      applyPresetToUI(); syncChips(); refresh();
    });
  });
  const ca = $('#clearAll');
  if (ca) ca.addEventListener('click', resetAll);
}

function resetAll() {
  state.q = '';
  el.q.value = '';
  el.searchBox.classList.remove('has-val');
  state.main = null;
  state.mcats.clear(); state.scats.clear(); state.tcats.clear();
  state.attrs.clear(); state.races.clear();
  state.series.clear(); state.cats.clear(); state.ban.clear();
  state.lvSet = new Set();
  state.lvMin = state.lvMax = null;
  state.atkMin = state.atkMax = state.defMin = state.defMax = null;
  state.scaleMin = state.scaleMax = null;
  state.onlyImg = false; state.onlyFav = false;
  applyPresetToUI(); syncChips(); refresh();
}

function labelOf(list, code) {
  const f = list.find(x => x[0] === code);
  return f ? f[1] : String(code);
}

/* ============================================================
   布局 + 虚拟滚动
   ============================================================ */
function measureCell() {
  const cs = getComputedStyle(document.documentElement);
  CELL_W = parseInt(cs.getPropertyValue('--cell-w'), 10) || 164;
  ROW_H = Math.round(CELL_W * 580 / 400) + 74;
}

function layout() {
  measureCell();
  const w = el.viewport.clientWidth;
  cols = Math.max(1, Math.floor((w - PAD * 2 + GAP) / (CELL_W + GAP)));
  rowsTotal = Math.ceil(filtered.length / cols);
  el.sizer.style.height = (rowsTotal * ROW_H + PAD * 2) + 'px';
}

function viewportTop() {
  el.viewport.scrollTop = 0;
}

function render() {
  if (!filtered.length) {
    el.cards.innerHTML = `<div class="empty-state">
      <div class="big">🃏</div>
      <div>没有匹配的卡片</div>
      <div style="font-size:12px">试着去掉一两个条件，或者换个关键词</div>
    </div>`;
    return;
  }

  const st = el.viewport.scrollTop;
  const vh = el.viewport.clientHeight;
  const r0 = Math.max(0, Math.floor((st - PAD) / ROW_H) - 1);
  const r1 = Math.min(rowsTotal, Math.ceil((st + vh - PAD) / ROW_H) + 1);

  const html = [];
  for (let r = r0; r < r1; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (idx >= filtered.length) break;
      html.push(cardHTML(filtered[idx], r, c, idx));
    }
  }
  el.cards.innerHTML = html.join('');
}

function onScroll() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    render();
  });
}

/* ---------------------------------------------------------- 卡片 HTML */
function cardHTML(r, row, col, idx) {
  const id = r[I.id], name = r[I.name], t = r[I.type];
  const x = PAD + col * (CELL_W + GAP);
  const y = PAD + row * ROW_H;
  const fav = favorites.has(id);

  const snip = qTerms.length ? snippet(r[I.desc], qTerms) : '';

  return `<div class="card${fav ? ' fav' : ''}" data-id="${id}" data-idx="${idx}"
    draggable="true" style="transform:translate3d(${x}px,${y}px,0)">
    <div class="thumb">
      ${r[I.hasImg]
      ? `<img src="${imgURL(id)}" decoding="async" alt=""
             onload="this.classList.add('fadein')" onerror="this.remove()">`
      : `<div class="noimg">无卡图<br>${id}</div>`}
      ${banBadgeHTML(id)}
      ${snip ? `<div class="snip">${snip}</div>` : ''}
    </div>
    <div class="cname" data-act="open" title="${esc(name)}">${nameHTML(name, r[I.series], qTerms)}</div>
    ${starsHTML(r)}
    <div class="cinfo">${cinfoHTML(r)}</div>
  </div>`;
}

function favPill(id, fav) {
  return `<button class="fav-pill${fav ? ' on' : ''}" data-act="fav" data-id="${id}"
    title="${fav ? '取消收藏' : '加入收藏'}">${fav ? '★ 已收藏' : '☆ 收藏'}</button>`;
}

function starsHTML(r) {
  const t = r[I.type], lv = r[I.level], sc = r[I.scale];
  const id = r[I.id];
  const fav = favorites.has(id);

  if (!(t & B.MONSTER)) {
    const cls = (t & B.SPELL) ? 'ct-spell' : 'ct-trap';
    return `<div class="stars plain">
      <span class="st ctype ${cls}">${spellTrapTypeLabel(t)}</span>
      ${favPill(id, fav)}
    </div>`;
  }

  const isLink = !!(t & B.LINK), isXyz = !!(t & B.XYZ);
  const n = Math.max(0, Math.min(lv, 13));
  let out = '';
  if (isLink) {
    out = `<span class="st" style="color:#f0705a">LINK-${n}</span>`;
  } else if (isXyz) {
    out = `<span class="st" style="color:#b07cff">✦</span><span class="n">${n}阶</span>`;
  } else {
    if (n <= 10) out = '<span class="st">' + '★'.repeat(n) + '</span>' +
      `<span class="n">${n}</span>`;
    else out = `<span class="st">★×${n}</span>`;
  }
  return `<div class="stars${isXyz ? ' rank' : ''}">
    ${out}
    ${sc != null ? `<span class="scale">刻${sc}</span>` : ''}
    ${favPill(id, fav)}
  </div>`;
}

/** 魔法/陷阱的具体类型全名：场地魔法 / 速攻魔法 / 反击陷阱 … */
function spellTrapTypeLabel(t) {
  if (t & B.SPELL) {
    if (t & B.RITUAL) return '仪式魔法';
    if (t & B.QUICK) return '速攻魔法';
    if (t & B.CONT) return '永续魔法';
    if (t & B.EQUIP) return '装备魔法';
    if (t & B.FIELD) return '场地魔法';
    return '通常魔法';
  }
  if (t & B.COUNTER) return '反击陷阱';
  if (t & B.CONT) return '永续陷阱';
  return '通常陷阱';
}

function subLabel(t) {
  if (t & B.SPELL) {
    if (t & B.RITUAL) return '仪式';
    if (t & B.QUICK) return '速攻';
    if (t & B.CONT) return '永续';
    if (t & B.EQUIP) return '装备';
    if (t & B.FIELD) return '场地';
    return '通常';
  }
  if (t & B.CONT) return '永续';
  if (t & B.COUNTER) return '反击';
  return '通常';
}

function cinfoHTML(r) {
  const t = r[I.type];
  if (t & B.MONSTER) {
    const atk = r[I.atk] === -2 ? '?' : r[I.atk];
    const dfn = r[I.dfn] === -2 ? '?' : r[I.dfn];
    const isLink = !!(t & B.LINK);
    const atkCls = (typeof atk === 'number' && atk >= 2500) ? 'stat big' : 'stat';
    return `<span class="${atkCls}">${atk}</span>
      <span style="opacity:.4">/</span>
      <span class="stat">${isLink ? '—' : dfn}</span>
      ${raceBadgeHTML(r)}`;
  }
  // 魔法/陷阱的类型已经在星星行显示过一次，这里不再重复；
  // 只有「陷阱怪兽」这类带种族的卡才需要占这一行
  return raceBadgeHTML(r);
}

/** 种族徽章：按种族着色，搜索结果里一眼可见 */
function raceBadgeHTML(r) {
  const code = r[I.race];
  const label = RACE_LABEL[code];
  if (!label) return '';
  const on = state.races.has(code) ? ' on' : '';
  return `<span class="race-badge${on}" data-race="${code}" title="种族：${label}">${label}</span>`;
}

/* 摘要片段：取关键词上下文 */
function snippet(text, terms) {
  if (!text) return '';
  const low = text.toLowerCase();
  let pos = -1;
  for (const k of terms) { const p = low.indexOf(k); if (p !== -1 && (pos === -1 || p < pos)) pos = p; }
  if (pos === -1) return '';
  const s = Math.max(0, pos - 18);
  const frag = (s > 0 ? '…' : '') + text.slice(s, s + 58) + (text.length > s + 58 ? '…' : '');
  return hlPlain(frag, terms);
}

/* ---------------------------------------------------------- 图片 */
function imgURL(id) {
  if (MODE === 'http') return 'img/' + id + '.jpg';
  return 'file://' + encodeURI(PICS + '/' + id + '.jpg');
}

/* ============================================================
   卡组数据层
   ============================================================ */
const DECK_LS = 'ygo.decks.v1';
let decks = { version: 1, decks: [], activeId: null };

// 内置银河眼演示：任何浏览器首次打开主页即自动拥有，无需手动导入
const GALAXY_DEMO = {
  id: 'galaxy_demo', name: '银河眼(演示)',
  main: {'7477101':1,'10045474':3,'13332685':3,'14558127':2,'18176525':3,
    '19899073':1,'20295753':1,'23153227':3,'23434538':1,'27204311':1,
    '40543231':3,'42141493':3,'45171524':1,'49721684':1,'55397172':1,
    '57995165':3,'77098449':1,'81560239':3,'82782870':1,'94220427':1,
    '95492061':3,'97639441':1},
  extra: {'3685372':1,'20145685':1,'28331069':1,'32559361':1,'39030163':3,
    '49678559':1,'63746411':1,'67630394':1,'68396121':1,'76290637':1,
    '85747929':1,'92517928':1,'93854893':1},
  side: {}, bench: {main:{}, extra:{}, side:{}}, updated: Date.now()
};
const GALAXY_CANVAS = {
  nodes: [
    {uid:1,cardId:97639441,name:'光子跳跃者',x:80,y:200},
    {uid:2,cardId:77098449,name:'银河波动',x:330,y:120},
    {uid:3,cardId:23153227,name:'七皇升格',x:330,y:300},
    {uid:4,cardId:94220427,name:'升阶魔法-紧急型混沌之力',x:580,y:300},
    {uid:5,cardId:39030163,name:'银河眼重铠光子龙',x:830,y:300},
    {uid:6,cardId:68396121,name:'混沌No.107 超银河眼时空龙',x:1080,y:210},
    {uid:7,cardId:85747929,name:'银河光子龙',x:830,y:80}
  ],
  edges: [
    {uid:11,from:1,to:2,kws:['送去墓地','检索']},
    {uid:12,from:3,to:4,kws:['检索','升阶魔法']},
    {uid:13,from:4,to:6,kws:['升阶','混沌No.']},
    {uid:14,from:5,to:6,kws:['重叠超量','8阶→9阶']},
    {uid:15,from:7,to:5,kws:['超量召唤','8阶']},
    {uid:16,from:2,to:6,kws:['每次超量500伤害']}
  ],
  seq: 20, zoom: 1,
  note: '目标：T1 做出混沌No.107 清场 + 银河波动削血 FTK。请按 6 步验证：流程是否成立、伤害够不够、哪些卡可替代、废件变化。'
};

function newDeckId() { return 'dk_' + Math.random().toString(36).slice(2, 9); }

function loadDecks() {
  try {
    const d = JSON.parse(localStorage.getItem(DECK_LS) || 'null');
    if (d && Array.isArray(d.decks) && d.decks.length) decks = d;
  } catch (e) { /* ignore */ }
  if (!decks.decks.length) {
    const id = newDeckId();
    decks.decks.push({ id, name: '默认卡组', main: {}, extra: {}, side: {}, updated: Date.now() });
    decks.activeId = id;
    saveDecks();
  }
  if (!decks.activeId || !decks.decks.some(d => d.id === decks.activeId)) {
    decks.activeId = decks.decks[0].id;
  }
  // 演示卡组缺失时自动补入并选中；画布一并写入，刷新主页即可见
  if (!decks.decks.some(d => d.id === GALAXY_DEMO.id)) {
    decks.decks.push(JSON.parse(JSON.stringify(GALAXY_DEMO)));
    decks.activeId = GALAXY_DEMO.id;
    saveDecks();
  }
  try {
    if (!localStorage.getItem('ygo.deckflow.v1:' + GALAXY_DEMO.id))
      localStorage.setItem('ygo.deckflow.v1:' + GALAXY_DEMO.id, JSON.stringify(GALAXY_CANVAS));
  } catch (e) { }
}

function saveDecks() {
  try { localStorage.setItem(DECK_LS, JSON.stringify(decks)); } catch (e) { }
}

function deckById(id) { return decks.decks.find(d => d.id === id); }

function deckCount(d) {
  const n = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  return { main: n(d.main), extra: n(d.extra), side: n(d.side) };
}

/** 额外怪兽：融合/同调/超量/连接/灵摆（这些才能进额外卡组） */
const EXTRA_BITS = B.FUSION | B.SYNCHRO | B.XYZ | B.LINK | B.PENDULUM;
function isExtraMonster(cardId) {
  const ri = byId.get(cardId);
  if (ri == null) return false;
  const t = ROWS[ri][I.type];
  return !!(t & B.MONSTER) && !!(t & EXTRA_BITS);
}
/** 卡进主卡组还是额外卡组 */
function zoneOfCard(cardId) {
  return isExtraMonster(cardId) ? 'extra' : 'main';
}

/** 同名卡在三区里的总数（OCG 规则：合计最多 3） */
function countOfCard(deck, cardId) {
  return (deck.main[cardId] || 0) + (deck.extra[cardId] || 0) + (deck.side[cardId] || 0);
}

function addCardToDeck(deckId, cardId, opts) {
  const quiet = opts && opts.quiet;
  const d = deckById(deckId);
  if (!d) return false;

  const n = countOfCard(d, cardId);
  if (n >= 3) { if (!quiet) toast('!', '同名卡最多 3 张'); return false; }

  const zone = zoneOfCard(cardId);
  const c = deckCount(d);
  if (zone === 'extra' && c.extra >= 15) { if (!quiet) toast('!', '额外卡组已满 15 张'); return false; }
  if (zone === 'main' && c.main >= 60) { if (!quiet) toast('!', '主卡组已满 60 张'); return false; }

  d[zone][cardId] = (d[zone][cardId] || 0) + 1;
  d.updated = Date.now();
  saveDecks();
  renderDeckRail();
  if (typeof refreshDeckEditorIfOpen === 'function') refreshDeckEditorIfOpen();

  if (!quiet) {
    const ri = byId.get(cardId);
    const nm = ri != null ? ROWS[ri][I.name] : cardId;
    toast('＋', `${nm} → ${d.name}（${countOfCard(d, cardId)}/3）`);
  }
  return true;
}

/** 从卡池把卡加到「指定卡组」的「指定区」 */
function addCardToDeckTo(deckId, cardId, zone) {
  const d = deckById(deckId);
  if (!d) return false;
  if (zone === 'extra' && !isExtraMonster(cardId)) {
    toast('!', '额外卡组只能加入融合/同调/超量/连接/灵摆怪兽');
    return false;
  }
  const [lo, hi] = ZONE_CAP[zone] || [0, 60];
  if (deckCount(d)[zone] >= hi) { toast('!', `「${d.name}」${ZONE_LABEL[zone]}已满 ${hi} 张`); return false; }
  if ((d[zone][cardId] || 0) >= 3) { toast('!', `「${d.name}」同名卡最多 3 张`); return false; }
  d[zone][cardId] = (d[zone][cardId] || 0) + 1;
  d.updated = Date.now();
  saveDecks(); renderDeckRail(); renderDeckEditor();
  const ri = byId.get(cardId);
  toast('＋', `${ri != null ? ROWS[ri][I.name] : cardId} → 「${d.name}」${ZONE_LABEL[zone]}`);
  return true;
}

/** 把卡移进替补区（不写入 ydk） */
function moveCardToBench(deckId, cardId, fromZone, benchZone, toDeckId, fromBench) {
  const d = deckById(deckId);
  const target = toDeckId ? deckById(toDeckId) : d;
  if (!d || !target) return false;
  if (!target.bench) target.bench = { main: {}, extra: {}, side: {} };
  if (!target.bench[benchZone]) target.bench[benchZone] = {};

  if (fromBench) {
    // 替补区之间移动
    if (!d.bench || !d.bench[fromZone] || !d.bench[fromZone][cardId]) return false;
    if (deckId === toDeckId && fromZone === benchZone) return false;
    d.bench[fromZone][cardId]--;
    if (d.bench[fromZone][cardId] <= 0) delete d.bench[fromZone][cardId];
  } else {
    if (!d[fromZone] || !d[fromZone][cardId]) return false;
    d[fromZone][cardId]--;
    if (d[fromZone][cardId] <= 0) delete d[fromZone][cardId];
  }
  target.bench[benchZone][cardId] = (target.bench[benchZone][cardId] || 0) + 1;
  d.updated = target.updated = Date.now();
  saveDecks();
  renderDeckRail();
  renderDeckEditor();
  const ri = byId.get(cardId);
  toast('⇩', `${ri != null ? ROWS[ri][I.name] : cardId} → 替补（不写入 ydk）`);
  return true;
}

/** 从替补区移回正式区 */
function moveBenchToZone(deckId, cardId, benchZone, toZone, toDeckId) {
  const d = deckById(deckId);
  const target = toDeckId ? deckById(toDeckId) : d;
  if (!d || !target) return false;
  if (toZone === 'extra' && !isExtraMonster(cardId)) {
    toast('!', '额外卡组只能加入融合/同调/超量/连接/灵摆怪兽');
    return false;
  }
  if (!d.bench || !d.bench[benchZone] || !d.bench[benchZone][cardId]) return false;
  if ((target[toZone][cardId] || 0) >= 3) {
    toast('!', `「${target.name}」的${ZONE_LABEL[toZone]}同名卡最多 3 张`);
    return false;
  }
  const [lo, hi] = ZONE_CAP[toZone];
  if (deckCount(target)[toZone] >= hi) {
    toast('!', `「${target.name}」的${ZONE_LABEL[toZone]}已满 ${hi} 张`);
    return false;
  }
  d.bench[benchZone][cardId]--;
  if (d.bench[benchZone][cardId] <= 0) delete d.bench[benchZone][cardId];
  target[toZone][cardId] = (target[toZone][cardId] || 0) + 1;
  d.updated = target.updated = Date.now();
  saveDecks();
  renderDeckRail();
  renderDeckEditor();
  const ri = byId.get(cardId);
  toast('⇧', `${ri != null ? ROWS[ri][I.name] : cardId} → ${ZONE_LABEL[toZone]}`);
  return true;
}

/** 把一张卡从一个区移到另一个区（跨区拖放） */
function moveCardToZone(deckId, cardId, fromZone, toZone, toDeckId) {
  const d = deckById(deckId);
  const target = toDeckId ? deckById(toDeckId) : d;
  if (!d || !target) return false;
  if (deckId === toDeckId && fromZone === toZone) return false;
  if (toZone === 'extra' && !isExtraMonster(cardId)) {
    toast('!', '额外卡组只能加入融合/同调/超量/连接/灵摆怪兽');
    return false;
  }
  if (!d[fromZone] || !d[fromZone][cardId]) return false;

  // 目标区同名卡上限
  if ((target[toZone][cardId] || 0) >= 3) {
    toast('!', `「${target.name}」的${ZONE_LABEL[toZone]}同名卡最多 3 张`);
    return false;
  }
  // 目标区总容量
  const cnt = deckCount(target);
  const [lo, hi] = ZONE_CAP[toZone];
  if (cnt[toZone] >= hi) {
    toast('!', `「${target.name}」的${ZONE_LABEL[toZone]}已满 ${hi} 张`);
    return false;
  }

  d[fromZone][cardId]--;
  if (d[fromZone][cardId] <= 0) delete d[fromZone][cardId];
  target[toZone][cardId] = (target[toZone][cardId] || 0) + 1;
  d.updated = target.updated = Date.now();
  saveDecks();
  renderDeckRail();
  renderDeckEditor();
  const ri = byId.get(cardId);
  const nm = ri != null ? ROWS[ri][I.name] : cardId;
  const same = (deckId === toDeckId);
  toast('⇄', `${nm}：${same ? '' : '「'+d.name+'」→「'+target.name+'」 '}${ZONE_LABEL[fromZone]} → ${ZONE_LABEL[toZone]}`);
  return true;
}

function removeCardFromDeck(deckId, cardId, zone) {
  const d = deckById(deckId);
  if (!d) return false;
  const z = zone || zoneOfCard(cardId);
  if (!d[z][cardId]) {
    // 兜底：三个区里找到再删
    for (const k of ['main', 'extra', 'side']) {
      if (d[k][cardId]) { d[k][cardId]--; if (!d[k][cardId]) delete d[k][cardId]; saveDecks(); renderDeckRail(); return true; }
    }
    return false;
  }
  d[z][cardId]--;
  if (!d[z][cardId]) delete d[z][cardId];
  d.updated = Date.now();
  saveDecks();
  renderDeckRail();
  if (typeof refreshDeckEditorIfOpen === 'function') refreshDeckEditorIfOpen();
  return true;
}

/* ============================================================
   右侧卡组栏
   ============================================================ */
function renderDeckRail() {
  if (!el.railList) return;
  el.railList.innerHTML = decks.decks.map(d => {
    const c = deckCount(d);
    const on = d.id === decks.activeId;
    return `<div class="rail-deck${on ? ' active' : ''}" data-deck="${d.id}"
      title="点击编辑 · 把卡片拖到这里加入">
      <div class="rd-name">${esc(d.name)}${d.imported ? '<span class="rd-imp" title="从 ydk 导入">导入</span>' : ''}</div>
      <div class="rd-stat"><b>${c.main}</b><span>/${c.extra}/${c.side}</span></div>
    </div>`;
  }).join('');
}

function bindDeckRail() {
  if (!el.deckRail) return;

  // 收缩 / 展开
  $('#railToggle').addEventListener('click', () => {
    const col = el.deckRail.classList.toggle('collapsed');
    $('#railToggle').textContent = col ? '⟨' : '⟩';
    try {
      localStorage.setItem(LS.ui, JSON.stringify({
        ...(JSON.parse(localStorage.getItem(LS.ui) || '{}')), railCollapsed: col
      }));
    } catch (e) { }
    setTimeout(() => { layout(); render(); }, 200);
  });

  // 恢复上次的收缩状态
  try {
    const ui = JSON.parse(localStorage.getItem(LS.ui) || '{}');
    if (ui.railCollapsed) {
      el.deckRail.classList.add('collapsed');
      $('#railToggle').textContent = '⟨';
    }
  } catch (e) { }

  // 新建卡组
  $('#railNew').addEventListener('click', () => {
    const name = prompt('新卡组名称：', '卡组 ' + (decks.decks.length + 1));
    if (!name) return;
    const id = newDeckId();
    decks.decks.push({ id, name: name.trim().slice(0, 24), main: {}, extra: {}, side: {}, updated: Date.now() });
    decks.activeId = id;
    saveDecks();
    renderDeckRail();
    toast('＋', '已新建：' + name.trim());
  });

  // 点卡组 → 打开编辑器
  el.railList.addEventListener('click', (e) => {
    const it = e.target.closest('.rail-deck');
    if (!it) return;
    openDeckEditor(it.dataset.deck);
  });

  // 拖放目标
  el.railList.addEventListener('dragover', (e) => {
    const it = e.target.closest('.rail-deck');
    if (!it) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    it.classList.add('drop-hover');
  });
  el.railList.addEventListener('dragleave', (e) => {
    const it = e.target.closest('.rail-deck');
    if (it) it.classList.remove('drop-hover');
  });
  el.railList.addEventListener('drop', (e) => {
    const it = e.target.closest('.rail-deck');
    if (!it) return;
    e.preventDefault();
    it.classList.remove('drop-hover');
    const id = Number(e.dataTransfer.getData('text/plain'));
    if (!id) return;
    addCardToDeck(it.dataset.deck, id);
  });
}


/* ============================================================
   卡组编辑器
   ============================================================ */
let curDeckId = null;
let curCompareId = null;   // 同时编辑的第二套卡组
let poolTerms = [];
let poolRows = [];

/** 卡组池独立筛选状态（与主页 state 维度一致，但不污染主页） */
const poolState = {
  main: null, mcats: new Set(), scats: new Set(), tcats: new Set(),
  attrs: new Set(), races: new Set(), series: new Set(), cats: new Set(),
  ban: new Set(), lvSet: new Set(),
  lvMin: null, lvMax: null, atkMin: null, atkMax: null, defMin: null, defMax: null,
  scaleMin: null, scaleMax: null,
  exclude: false, combine: 'and', onlyImg: false, onlyFav: false
};
/** 卡组池：用 poolState + poolTerms 过滤（同主页维度） */
function poolMatchRow(r, skip) { return rowDims(r, skip, poolState, poolTerms, 'all', 'both'); }
function poolHasFilter() {
  const s = poolState;
  return !!(s.main || s.mcats.size || s.scats.size || s.tcats.size || s.attrs.size ||
    s.races.size || s.series.size || s.cats.size || s.ban.size || s.lvSet.size ||
    s.lvMin != null || s.lvMax != null || s.atkMin != null || s.atkMax != null ||
    s.defMin != null || s.defMax != null || s.scaleMin != null || s.scaleMax != null ||
    s.onlyImg || s.onlyFav);
}
/** 已激活的筛选维度数（按钮徽章） */
function poolFilterActiveCount() {
  const s = poolState; let n = 0;
  if (s.main) n++;
  n += s.mcats.size + s.scats.size + s.tcats.size + s.attrs.size + s.races.size +
       s.series.size + s.cats.size + s.ban.size + s.lvSet.size;
  if (s.lvMin != null || s.lvMax != null) n++;
  if (s.atkMin != null || s.atkMax != null) n++;
  if (s.defMin != null || s.defMax != null) n++;
  if (s.scaleMin != null || s.scaleMax != null) n++;
  if (s.onlyImg) n++; if (s.onlyFav) n++;
  return n;
}
function syncPoolFilterBadge() {
  const b = $('#poolFilterBadge');
  const n = poolFilterActiveCount();
  if (b) { b.textContent = String(n); b.style.display = n ? '' : 'none'; }
}

/* ============================================================
   卡组池筛选面板（维度与主页一致，独立状态 poolState）
   ============================================================ */
function buildPoolFilterPanel() {
  const P = $('#poolFilterPanel');
  if (!P) return;
  const m = META;
  const grp = (dim, title, body, collapsed) =>
    `<div class="grp${collapsed ? ' collapsed' : ''}" data-pdim="${dim}">
       <h3><span class="arrow">▾</span>${title}<button class="reset" data-preset="${dim}">清除</button></h3>
       <div class="grp-body">${body}</div>     </div>`;
  const chipRow = (key, items, cls) =>
    `<div class="chips${key === 'series' || key === 'cats' ? ' scrollable' : ''}" data-pkey="${key}">` +
    items.map(([v, l, c]) =>
      `<button class="chip ${cls || ''}" data-v="${key === 'cats' ? esc(v) : v}">${l}<span class="c">${c != null ? num(c) : ''}</span></button>`).join('') + `</div>`;

  const banCnt = { 0: 0, 1: 0, 2: 0 };
  for (const v of BAN.values()) banCnt[v] = (banCnt[v] || 0) + 1;
  const banGrp = BAN.size
    ? grp('ban', `禁卡表 <span class="grp-note">${esc(BAN_META ? BAN_META.name : '')}</span>`,
      `<div class="chips" data-pkey="ban">` +
      [0, 1, 2].map(v => `<button class="chip ban-chip b${v}" data-v="${v}">${BAN_LABEL[v]}<span class="c">${num(banCnt[v] || 0)}</span></button>`).join('') + `</div>`, true)
    : '';
  const lvBtns = Array.from({ length: m.maxLevel || 13 }, (_, i) => i + 1)
    .map(n => `<button data-plv="${n}">${n}</button>`).join('');

  P.innerHTML =
    `<div class="pool-filter-top">
       <label class="pf-combo"><input type="radio" name="pfCombine" value="and" checked>全满足(AND)</label>
       <label class="pf-combo"><input type="radio" name="pfCombine" value="or">任一(OR)</label>
       <label class="pf-excl"><input type="checkbox" id="pfExclude">排除选中</label>
     </div>` +
    grp('main', '卡片分类', chipRow('main', [[ 'monster', '怪兽', m.mainCount.monster], ['spell', '魔法', m.mainCount.spell], ['trap', '陷阱', m.mainCount.trap]]), false) +
    grp('attr', '属性', chipRow('attrs', m.attrs, 'at'), false) +
    grp('race', '种族', chipRow('races', m.races), false) +
    grp('mcat', '怪兽类别', chipRow('mcats', m.monsterCats), true) +
    grp('scat', '魔法类别', chipRow('scats', m.spellCats), true) +
    grp('tcat', '陷阱类别', chipRow('tcats', m.trapCats), true) +
    banGrp +
    grp('series', '字段 / 系列', `<input class="serch" id="poolSeriesQ" type="search" placeholder="搜索系列名…" autocomplete="off"><div class="chips scrollable" data-pkey="series"></div>`, true) +
    grp('cats', '效果分类', chipRow('cats', m.cats), true) +
    grp('lv', '等级 / 阶级 / LINK', `<div class="lv-bar" data-pkey="lv">${lvBtns}</div>
       <div class="range" style="margin-top:7px"><input type="number" min="0" max="13" placeholder="最小" data-pr="lvMin"><span class="sep">—</span><input type="number" min="0" max="13" placeholder="最大" data-pr="lvMax"></div>`, true) +
    grp('num', '攻击力 / 守备力', `<div class="range"><input type="number" placeholder="ATK≥" data-pr="atkMin"><span class="sep">—</span><input type="number" placeholder="ATK≤" data-pr="atkMax"></div>
       <div class="range" style="margin-top:6px"><input type="number" placeholder="DEF≥" data-pr="defMin"><span class="sep">—</span><input type="number" placeholder="DEF≤" data-pr="defMax"></div>`, true) +
    grp('scale', '灵摆刻度', `<div class="range"><input type="number" min="0" max="13" placeholder="刻度≥" data-pr="scaleMin"><span class="sep">—</span><input type="number" min="0" max="13" placeholder="刻度≤" data-pr="scaleMax"></div>`, true) +
    grp('flag', '其它', `<label class="switch-row"><input type="checkbox" data-pf="onlyImg">只看有卡图</label>
       <label class="switch-row"><input type="checkbox" data-pf="onlyFav">只看收藏（★）</label>`, true) +
    `<div class="pool-filter-foot"><button class="btn" id="pfClearAll">清除全部筛选</button></div>`;

  // 面板内系列 chips 的渲染（复用 renderSeriesChips 逻辑但写 poolState.series）
  const renderPoolSeries = (filter) => {
    const box = P.querySelector('[data-pkey="series"]');
    if (!box) return;
    const f = (filter || '').toLowerCase();
    const all = m.series;
    const picked = [...poolState.series];
    let list = f ? all.filter(([n]) => n.toLowerCase().includes(f)) : all;
    const selRows = picked.map(n => { const hit = all.find(x => x[0] === n); return [n, hit ? hit[1] : 0]; });
    list = list.filter(([n]) => !poolState.series.has(n));
    const LIMIT = f ? 300 : 30;
    const shown = list.slice(0, LIMIT);
    const html = [];
    for (const [n, c] of selRows) html.push(`<button class="chip" data-v="${esc(n)}" aria-pressed="true">${esc(n)}<span class="c">${num(c)}</span></button>`);
    for (const [n, c] of shown) html.push(`<button class="chip" data-v="${esc(n)}">${esc(n)}<span class="c">${num(c)}</span></button>`);
    if (list.length > LIMIT) html.push(`<div class="more">还有 ${num(list.length - LIMIT)} 个</div>`);
    if (!html.length) html.push(`<div class="more">没有匹配的系列</div>`);
    box.innerHTML = html.join('');
  };
  P.__renderPoolSeries = renderPoolSeries;
  renderPoolSeries('');
  P.dataset.built = '1';
  bindPoolFilter();
}

function bindPoolFilter() {
  const P = $('#poolFilterPanel');
  if (!P || P.dataset.bound) return;
  P.dataset.bound = '1';
  const apply = () => { syncPoolFilterBadge(); searchPool($('#poolQ')?.value || ''); };

  // 折叠分组
  P.querySelectorAll('.grp > h3').forEach(h3 => {
    h3.addEventListener('click', (e) => {
      if (e.target.closest('.reset')) return;
      h3.parentElement.classList.toggle('collapsed');
    });
  });

  // 芯片委托
  const NUM_SETS = new Set(['mcats', 'scats', 'tcats', 'attrs', 'races', 'ban']);
  P.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (b) {
      const box = b.closest('[data-pkey]'); if (!box) return;
      const key = box.dataset.pkey;
      if (key === 'main') {
        poolState.main = poolState.main === b.dataset.v ? null : b.dataset.v;
        b.setAttribute('aria-pressed', poolState.main === b.dataset.v);
      } else if (key === 'series') {
        const v = b.dataset.v;
        poolState.series.has(v) ? poolState.series.delete(v) : poolState.series.add(v);
        P.__renderPoolSeries($('#poolSeriesQ')?.value || '');
      } else if (key === 'cats') {
        const v = b.dataset.v;
        poolState.cats.has(v) ? poolState.cats.delete(v) : poolState.cats.add(v);
        b.setAttribute('aria-pressed', poolState.cats.has(v));
      } else if (NUM_SETS.has(key)) {
        const v = Number(b.dataset.v);
        const set = poolState[key];
        if (!set) return;
        set.has(v) ? set.delete(v) : set.add(v);
        b.setAttribute('aria-pressed', set.has(v));
      } else return;
      apply(); return;
    }
    const lv = e.target.closest('button[data-plv]');
    if (lv) {
      const v = Number(lv.dataset.plv);
      poolState.lvSet.has(v) ? poolState.lvSet.delete(v) : poolState.lvSet.add(v);
      lv.setAttribute('aria-pressed', poolState.lvSet.has(v));
      apply(); return;
    }
    const rst = e.target.closest('[data-preset]');
    if (rst) {
      const dim = rst.dataset.preset;
      const map = { main: ['main'], mcat: ['mcats'], scat: ['scats'], tcat: ['tcats'],
        ban: ['ban'], attr: ['attrs'], race: ['races'], series: ['series'], cats: ['cats'],
        lv: ['lvSet', 'lvMin', 'lvMax'], num: ['atkMin', 'atkMax', 'defMin', 'defMax'],
        scale: ['scaleMin', 'scaleMax'], flag: ['onlyImg', 'onlyFav'] };
      (map[dim] || []).forEach(k => {
        if (k === 'main') poolState.main = null;
        else if (poolState[k]) poolState[k].clear();
        else poolState[k] = null;
      });
      P.querySelectorAll('.chip[aria-pressed="true"], button[data-plv][aria-pressed="true"]')
        .forEach(el => el.setAttribute('aria-pressed', 'false'));
      P.querySelectorAll('input[data-pr]').forEach(i => i.value = '');
      P.querySelectorAll('input[data-pf]').forEach(i => i.checked = false);
      if (dim === 'series') P.__renderPoolSeries($('#poolSeriesQ')?.value || '');
      apply(); return;
    }
  });

  // 数值输入
  P.querySelectorAll('input[data-pr]').forEach(inp => {
    inp.addEventListener('input', () => {
      const k = inp.dataset.pr;
      poolState[k] = inp.value.trim() === '' ? null : Number(inp.value);
      apply();
    });
  });
  // 开关
  P.querySelectorAll('input[data-pf]').forEach(inp => {
    inp.addEventListener('change', () => { poolState[inp.dataset.pf] = inp.checked; apply(); });
  });
  // AND / OR / 排除
  P.querySelectorAll('input[name="pfCombine"]').forEach(r => {
    r.addEventListener('change', () => { if (r.checked) { poolState.combine = r.value; apply(); } });
  });
  P.querySelector('#pfExclude')?.addEventListener('change', (e) => { poolState.exclude = e.target.checked; apply(); });
  P.querySelector('#pfClearAll')?.addEventListener('click', () => {
    Object.assign(poolState, { main: null, lvMin: null, lvMax: null, atkMin: null, atkMax: null, defMin: null, defMax: null, scaleMin: null, scaleMax: null, exclude: false, combine: 'and', onlyImg: false, onlyFav: false });
    ['mcats', 'scats', 'tcats', 'attrs', 'races', 'series', 'cats', 'ban', 'lvSet'].forEach(k => poolState[k].clear());
    P.querySelectorAll('[aria-pressed="true"]').forEach(el => el.setAttribute('aria-pressed', 'false'));
    P.querySelectorAll('input[data-pr]').forEach(i => i.value = '');
    P.querySelectorAll('input[data-pf]').forEach(i => i.checked = false);
    P.querySelector('#pfExclude').checked = false;
    P.querySelectorAll('input[name="pfCombine"]').forEach(r => r.checked = r.value === 'and');
    P.__renderPoolSeries($('#poolSeriesQ')?.value || '');
    apply();
  });
  // 系列搜索框
  P.querySelector('#poolSeriesQ')?.addEventListener('input', (e) => P.__renderPoolSeries(e.target.value.trim()));
}

function togglePoolFilter(force) {
  const P = $('#poolFilterPanel');
  if (!P) return;
  if (!P.dataset.built) { buildPoolFilterPanel(); P.dataset.built = '1'; }
  P.hidden = !(force != null ? force : P.hidden);
}


const ZONE_LABEL = { main: '主卡组', extra: '额外卡组', side: '副卡组' };
const ZONE_CAP = { main: [40, 60], extra: [0, 15], side: [0, 15] };

function openDeckEditor(deckId) {
  const d = deckById(deckId);
  if (!d) return;
  curDeckId = deckId;
  // 默认双卡组模式：自动挑另一套做右侧对照
  if (!curCompareId || curCompareId === deckId || !deckById(curCompareId)) {
    const other = decks.decks.find(x => x.id !== deckId);
    curCompareId = other ? other.id : null;
  }
  decks.activeId = deckId;
  saveDecks();
  renderDeckRail();

  $('#deckOverlay').classList.add('open');
  document.body.style.overflow = 'hidden';
  renderDeckEditor();
  searchPool('');
  setTimeout(() => $('#poolQ').focus(), 60);
}

function closeDeckEditor() {
  $('#deckOverlay').classList.remove('open');
  document.body.style.overflow = '';
  curDeckId = null;
}

function refreshDeckEditorIfOpen() {
  if (curDeckId && $('#deckOverlay').classList.contains('open')) renderDeckEditor();
}

function renderDeckEditor() {
  const d1 = deckById(curDeckId);
  if (!d1) return;
  const c = deckCount(d1);

  // 统计条默认不显示（改为各区标题里的 n/hi）
  const statEl = $('#dkStats');
  if (statEl) statEl.innerHTML = '';

  // 两侧下拉：A = 当前卡组，B = 对照卡组
  const fill = (sel, curId) => {
    if (!sel) return;
    sel.innerHTML = decks.decks.map(x =>
      `<option value="${x.id}"${x.id === curId ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
  };
  fill($('#dkDeckSelA'), curDeckId);
  fill($('#dkDeckSelB'), curCompareId);
  renderDeckColumn('#deckColA', d1, 'A');
  const d2 = curCompareId ? deckById(curCompareId) : null;
  if (d2) {
    renderDeckColumn('#deckColB', d2, 'B');
  } else {
    $('#deckColB').innerHTML = '<div class="deck-col-empty">在上方选一套卡组<br>即可左右同时编辑</div>';
  }

  renderPool();
}

/** 渲染一列（一套卡组的主/额外/副三区） */
function renderDeckColumn(colSel, d, side) {
  const col = $(colSel);
  if (!col || !d) return;
  // 内容没变就完全不碰 DOM（尤其是不重建 img），避免拖放后的图片重解码卡顿
  const sig = ['main', 'extra', 'side'].map(z => {
    const o = d[z] || {};
    return z + ':' + Object.keys(o).sort().map(id => id + 'x' + o[id]).join('_');
  }).join('|') + '|b:' + ['main', 'extra', 'side'].map(z => {
    const o = (d.bench && d.bench[z]) || {};
    return z + ':' + Object.keys(o).sort().map(id => id + 'x' + o[id]).join('_');
  }).join('_') + '|n:' + d.name;
  if (col.dataset.sig === sig && col.children.length) return;
  const hadStructure = !!col.querySelector('.zone');
  // 旧签名：记录上次渲染的「卡片 id 集合」（不含数量），判断结构是否真的变了
  const oldIds = col.dataset.cardIds || '';
  const newIds = ['main', 'extra', 'side'].map(z => {
    const o = d[z] || {};
    return z + ':' + Object.keys(o).map(Number).sort((a, b) => a - b).join(',');
  }).join('|') + '|b:' + ['main', 'extra', 'side'].map(z => {
    const o = (d.bench && d.bench[z]) || {};
    return z + ':' + Object.keys(o).map(Number).sort((a, b) => a - b).join(',');
  }).join('_') + '|n:' + d.name;
  // 结构没变（只是数量 ±）→ 只更新 dz-n 和区标题计数，img DOM 全部保留
  if (hadStructure && oldIds === newIds) {
    ['main', 'extra', 'side'].forEach(zone => {
      const zoneEl = col.querySelector(`.zone[data-zone="${zone}"]`);
      if (!zoneEl) return;
      const obj = d[zone] || {};
      zoneEl.querySelectorAll('.dz-card:not(.bench-card)').forEach(el => {
        const n = obj[Number(el.dataset.id)] || 0;
        const badge = el.querySelector('.dz-n');
        if (badge && badge.textContent !== String(n)) badge.textContent = String(n);
        el.classList.toggle('over3', n > 3);
      });
      const bench = (d.bench && d.bench[zone]) || {};
      zoneEl.querySelectorAll('.dz-card.bench-card').forEach(el => {
        const n = bench[Number(el.dataset.id)] || 0;
        const badge = el.querySelector('.dz-n');
        if (badge && badge.textContent !== String(n)) badge.textContent = String(n);
      });
      const total = Object.values(obj).reduce((a, b) => a + b, 0);
      const [lo, hi] = ZONE_CAP[zone];
      const bad = (lo > 0 && total < lo) || total > hi;
      const cnt = zoneEl.querySelector('.zone-h b');
      if (cnt) { cnt.textContent = total + '/' + hi; cnt.classList.toggle('bad', bad); }
    });
    col.dataset.sig = sig;
    return;
  }
  // 结构真变了（新增/删除卡种）→ 才重建整列
  col.dataset.cardIds = newIds;
  col.dataset.sig = sig;
  col.innerHTML = ['main', 'extra', 'side'].map(zone => {
    const obj = d[zone] || {};
    const ids = Object.keys(obj).map(Number).sort((a, b) => a - b);
    const total = ids.reduce((s, id) => s + obj[id], 0);
    const [lo, hi] = ZONE_CAP[zone];
    const bad = (lo > 0 && total < lo) || total > hi;
    const cards = ids.map(id => {
      const ri = byId.get(id);
      const nm = ri != null ? ROWS[ri][I.name] : String(id);
      const n = obj[id];
      return `<div class="dz-card${n > 3 ? ' over3' : ''}" data-id="${id}" data-zone="${zone}"
        data-side="${side}" draggable="true"
        title="${esc(nm)} · ${n} 张（点击减少 · 拖到其它区/另一套可移动）">
        <img src="${imgURL(id)}" alt="" loading="lazy" onerror="this.style.opacity=.15">
        <span class="dz-n">${n}</span>
      </div>`;
    }).join('');
    // 替补区：放临时卡，不写入 ydk
    const bench = (d.bench && d.bench[zone]) || {};
    const benchIds = Object.keys(bench).map(Number).sort((a, b) => a - b);
    const benchCards = benchIds.map(id => {
      const ri = byId.get(id);
      const nm = ri != null ? ROWS[ri][I.name] : String(id);
      return `<div class="dz-card bench-card" data-id="${id}" data-zone="${zone}" data-bench="1"
        data-side="${side}" draggable="true" title="${esc(nm)} · 替补（不写入 ydk，点击移除）">
        <img src="${imgURL(id)}" alt="" loading="lazy" onerror="this.style.opacity=.15">
        <span class="dz-n">${bench[id]}</span>
      </div>`;
    }).join('');

    return `<div class="zone" data-zone="${zone}" data-side="${side}">
      <div class="zone-h">${side === 'B' ? 'Ⓑ ' : 'Ⓐ '}${ZONE_LABEL[zone]}<span class="zone-hint">＋ 拖入卡片</span><b class="${bad ? 'bad' : ''}">${total}/${hi}</b></div>
      <div class="zone-cards">${cards || `<div class="zone-empty">空</div>`}</div>
      <div class="zone-bench" data-bench-zone="${zone}" data-side="${side}" title="拖卡到这里暂存（不写入 ydk）">
        <span class="zb-label">替补 · 不写入 ydk</span>
        <div class="zb-cards">${benchCards}</div>
      </div>
    </div>`;
  }).join('');
}

/* ---------------- 轻量拖拽影像（避免浏览器截取含 img 的复杂 DOM 造成卡顿） ---------------- */
const _dragGhostCache = new Map();
function dragGhost(label, color) {
  const key = (label || '') + '|' + (color || '');
  if (_dragGhostCache.has(key)) return _dragGhostCache.get(key);
  const c = document.createElement('canvas');
  c.width = 96; c.height = 132;
  const x = c.getContext('2d');
  x.fillStyle = color || 'rgba(23,28,35,.96)';
  x.strokeStyle = '#c9a85d'; x.lineWidth = 3;
  x.beginPath();
  if (x.roundRect) { x.roundRect(2, 2, 92, 128, 10); } else { x.rect(2, 2, 92, 128); }
  x.fill(); x.stroke();
  x.fillStyle = '#f0e2be';
  x.font = 'bold 13px sans-serif';
  x.textAlign = 'center'; x.textBaseline = 'middle';
  const str = String(label || '卡');
  const line = (t, yy) => x.fillText(t, 48, yy, 84);
  if (str.length > 6) { line(str.slice(0, 6), 58); line(str.slice(6, 12), 80); }
  else line(str, 66);
  _dragGhostCache.set(key, c);
  return c;
}

/* ---------------- 卡池搜索 ---------------- */
let poolCtxId = null;
let ctxSide = 'A';
let switchSide = 'A';
let importTargetDeckId = null;
let ctxBench = false;
let returnToDeckOnClose = false;   // 画布是否从卡组编辑器打开的
let deckPoolQuerySave = '';        // 关编辑器前记住卡池搜索词
let deckReturnId = null;           // 关编辑器前记住当前卡组 id
let dfEffectReturnOnClose = false; // 画布是否从卡组展开图打开的（关闭后回到展开图）
let dfEffectReturnDeckId = null;   // 展开图对应的卡组 id

/** 从卡组界面打开卡片详情：关掉编辑器避免遮罩叠加，关闭画布后自动回到卡组 */
function openCardFromDeck(id) {
  returnToDeckOnClose = true;
  deckReturnId = curDeckId;
  deckPoolQuerySave = $('#poolQ')?.value || '';
  closeDeckEditor();
  baseCardId = id; curCardId = id; modalHistory = [];
  openById(id);
}

/** 从卡组展开图（deck-flow）双击节点打开效果画布；展开图保持打开，关闭画布后自动回到展开图 */
function openEffectFromDf(cardId) {
  if (cardId == null) return;
  closeDfKwPop();
  dfEffectReturnOnClose = true;
  dfEffectReturnDeckId = dfDeckId || curDeckId;
  returnToDeckOnClose = false;   // 避免关闭后误回卡组编辑器
  baseCardId = cardId; curCardId = cardId; modalHistory = [];
  openById(cardId);
}
function showCardFromPool(id) { openCardFromDeck(id); }
function searchPool(q) {
  poolTerms = parseQuery(q);
  const out = [];
  if (!poolTerms.length && !poolHasFilter()) {
    // 空搜索且无筛选：显示当前主列表的前 80 张
    for (let i = 0; i < Math.min(80, filtered.length); i++) out.push(filtered[i]);
  } else {
    for (let i = 0; i < ROWS.length && out.length < 120; i++) {
      const r = ROWS[i];
      r.__i = i;
      if (!poolMatchRow(r, null)) continue;
      out.push(r);
    }
  }
  poolRows = out;
  renderPool();
}

/* 属性颜色（怪兽）/ 魔法绿 / 陷阱红 */
const ATTR_COLOR = {
  1: '#c9974f',   // 地
  2: '#5fa8dd',   // 水
  4: '#e0674c',   // 炎
  8: '#63b872',   // 风
  16: '#e3cb63',  // 光
  32: '#b98ee0',  // 暗
  64: '#d9a441',  // 神
};
function poolTagColor(r) {
  const t = r[I.type] | 0;
  if (t & B.MONSTER) {
    const a = r[I.attr] | 0;
    for (const bit in ATTR_COLOR) if (a & Number(bit)) return ATTR_COLOR[bit];
    return '#8d95a0';
  }
  return (t & B.SPELL) ? '#5cbb7d' : '#e0705f';
}

let lastPoolSig = '';
/** 卡名渲染：把「字段/系列」那段包成高亮（<em class="pc-field">），其余普通；
 *  terms 非空时同时保留搜索词 <mark> 高亮。卡池与主页列表共用。 */
function nameHTML(name, series, terms) {
  name = name || '';
  const t = terms || [];
  const sers = (series || []).filter(Boolean);
  if (!sers.length) return hlPlain(name, t);
  const hits = [];
  for (const s of sers) {
    let i = name.indexOf(s);
    while (i !== -1) { hits.push([i, i + s.length]); i = name.indexOf(s, i + s.length); }
  }
  if (!hits.length) return hlPlain(name, t);
  hits.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const h of hits) {
    const last = merged[merged.length - 1];
    if (last && h[0] < last[1]) last[1] = Math.max(last[1], h[1]);
    else merged.push([h[0], h[1]]);
  }
  let out = '', pos = 0;
  for (const [s, e] of merged) {
    if (s > pos) out += hlPlain(name.slice(pos, s), t);
    out += '<em class="pc-field">' + hlPlain(name.slice(s, e), t) + '</em>';
    pos = e;
  }
  return out + hlPlain(name.slice(pos), t);
}
/** 卡池列表用的小标签：怪兽→种族；魔法→「场地魔法卡」这类；陷阱→「反击陷阱卡」 */
function poolTypeTag(r) {
  const t = r[I.type] | 0;
  if (t & B.MONSTER) {
    const race = r[I.race] | 0;
    const names = [];
    for (const bit in RACE_LABEL) if (race & Number(bit)) names.push(RACE_LABEL[bit]);
    const attr = r[I.attr] | 0;
    const attrs = [];
    for (const bit in ATTR_LABEL) if (attr & Number(bit)) attrs.push(ATTR_LABEL[bit]);
    const raceStr = names.join('·') || '怪兽';
    return attrs.length ? raceStr + '·' + attrs.join('·') : raceStr;
  }
  if (t & B.SPELL) {
    const sub = t & (B.RITUAL | B.QUICK | B.CONT | B.EQUIP | B.FIELD);
    const label = sub & B.RITUAL ? '仪式' : sub & B.QUICK ? '速攻'
      : sub & B.CONT ? '永续' : sub & B.EQUIP ? '装备' : sub & B.FIELD ? '场地' : '通常';
    return label + '魔法卡';
  }
  return (t & B.CONT ? '永续' : t & B.COUNTER ? '反击' : '通常') + '陷阱卡';
}

function renderPool() {
  const box = $('#poolList');
  if (!box) return;
  const d = deckById(curDeckId);
  if (!d) return;
  if (!poolRows.length) {
    if (lastPoolSig !== 'empty') {
      box.innerHTML = `<div class="pool-more">没有匹配的卡</div>`;
      lastPoolSig = 'empty';
    }
    return;
  }
  const sig = poolRows.map(r => r[I.id]).join(',');
  // 搜索结果没变 → 只更新数量角标，绝不重建 img（避免拖放后 1 秒的图片重解码卡顿）
  if (sig === lastPoolSig && box.querySelector('.pool-card')) {
    box.querySelectorAll('.pool-card').forEach(el => {
      const n = countOfCard(d, Number(el.dataset.id));
      const badge = el.querySelector('.pc-n');
      if (!badge) return;
      if (badge.textContent !== (n ? String(n) : '')) badge.textContent = n ? String(n) : '';
      badge.classList.toggle('full', n >= 3);
    });
    return;
  }
  lastPoolSig = sig;
  box.innerHTML = poolRows.slice(0, 120).map(r => {
    const id = r[I.id];
    const n = countOfCard(d, id);
    const ser = r[I.series] || [];
    const serTip = ser.length ? '［' + ser.join(' / ') + '］' : '';
    return `<div class="pool-card" data-id="${id}" draggable="true" title="${esc(serTip + r[I.name])}（点击查看 · 双击加入 · 可拖到卡组）">
      <img src="${imgURL(id)}" alt="" loading="lazy" onerror="this.style.opacity=.2">
      <span class="pc-name">${nameHTML(r[I.name], r[I.series], [])}<i class="pc-type" style="color:${poolTagColor(r)}">${esc(poolTypeTag(r))}</i></span>
      <span class="pc-n${n >= 3 ? ' full' : ''}">${n ? n : ''}</span>
    </div>`;
  }).join('') + (poolRows.length > 120 ? `<div class="pool-more">仅显示前 120 张，请缩小搜索范围</div>` : '');
}

/* ---------------- 导出 ydk ---------------- */
function ydkText(d) {
  const pad = (id) => String(id).padStart(8, '0');
  const lines = ['#created by YGOCardSearch', '#main'];
  const push = (obj) => {
    const ids = Object.keys(obj).map(Number).sort((a, b) => a - b);
    for (const id of ids) for (let i = 0; i < obj[id]; i++) lines.push(pad(id));
  };
  push(d.main);
  lines.push('#extra');
  push(d.extra);
  lines.push('!side');
  push(d.side);
  return lines.join('\n');
}

function safeYdkName(name) { return (name || 'deck').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) + '.ydk'; }

function exportYdk(deckId) {
  const d = deckById(deckId || curDeckId);
  if (!d) return;
  const blob = new Blob([ydkText(d)], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = safeYdkName(d.name);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('↓', '已导出 ' + a.download);
}

/** 写回到 YGOPro2 的 deck 目录 */
async function saveDeckToDir(deckId) {
  const d = deckById(deckId || curDeckId);
  if (!d) return;
  if (MODE === 'file') {
    // 兜底：直接下载
    exportYdk(d.id);
    toast('!', '本地文件模式不能直接写目录，已改为下载');
    return;
  }
  const name = safeYdkName(d.name);
  try {
    const r = await apiJSON('api/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, content: ydkText(d) })
    });
    if (r && r.ok) toast('✓', '已写入卡组目录：' + name);
    else toast('!', (r && r.msg) || '写入失败');
  } catch (e) { toast('!', '写入失败'); }
}

/* ---------------- ydk 解析 / 导入 / 复制 ---------------- */

/** 解析 ydk 文本 → {main:{id:n}, extra:{}, side:{}} */
function parseYdk(text) {
  const out = { main: {}, extra: {}, side: {} };
  let zone = 'main';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line[0] === '#') {
      const h = line.toLowerCase();
      if (h.indexOf('#main') === 0) zone = 'main';
      else if (h.indexOf('#extra') === 0) zone = 'extra';
      continue;
    }
    if (line[0] === '!') {
      if (line.toLowerCase().indexOf('!side') === 0) zone = 'side';
      continue;
    }
    if (/^\d{1,10}$/.test(line)) {
      const id = Number(line);
      if (!byId.has(id)) continue;        // 库里没有的卡跳过
      out[zone][id] = (out[zone][id] || 0) + 1;
    }
  }
  return out;
}

/** 把解析结果装进指定卡组（merge=true 则追加） */
function applyYdk(deckId, parsed, name, merge) {
  const d = deckById(deckId);
  if (!d) return;
  if (!merge) { d.main = {}; d.extra = {}; d.side = {}; }
  const caps = { main: 60, extra: 15, side: 15 };
  for (const z of ['main', 'extra', 'side']) {
    for (const [id, n] of Object.entries(parsed[z])) {
      // ydk 里同名可能超过 3，按规则截到 3
      const room = 3 - countOfCard(d, Number(id));
      if (room <= 0) continue;
      // 追加时也要遵守分区上限
      const zoneRoom = caps[z] - deckCount(d)[z];
      if (zoneRoom <= 0) continue;
      d[z][id] = (d[z][id] || 0) + Math.min(n, room, zoneRoom);
    }
  }
  if (name && !merge) d.name = name.slice(0, 24);
  d.imported = true;
  d.updated = Date.now();
  saveDecks();
  renderDeckRail();
  if (curDeckId === deckId) renderDeckEditor();
  const c = deckCount(d);
  toast('↓', `${merge ? '追加' : '导入'}「${d.name}」 主${c.main}/额外${c.extra}/副${c.side}`);
}

/** 按模式导入：new=新建卡组 / append=追加到当前 / replace=覆盖当前 */
function importYdk(parsed, suggestedName, mode) {
  let target = importTargetDeckId || curDeckId;
  if (mode === 'new') {
    // 新建卡组，用文件名命名，重名自动加序号
    let nm = (suggestedName || '导入卡组').slice(0, 24);
    if (decks.decks.some(d => d.name === nm)) {
      let k = 2;
      while (decks.decks.some(d => d.name === nm + ' ' + k)) k++;
      nm = nm + ' ' + k;
    }
    target = newDeckId();
    decks.decks.push({ id: target, name: nm, main: {}, extra: {}, side: {}, imported: true, updated: Date.now() });
    decks.activeId = target;
    // 覆盖模式才用文件名改现有卡组名
    applyYdk(target, parsed, null, false);
  } else if (mode === 'replace') {
    applyYdk(target, parsed, suggestedName, false);
  } else {
    applyYdk(target, parsed, null, true);
  }
  renderDeckRail();
  // 切到目标卡组
  if (target !== curDeckId && deckById(target)) {
    openDeckEditor(target);
  }
}

function currentImpMode() {
  const el = document.querySelector('input[name="impMode"]:checked');
  return el ? el.value : 'new';
}

/** 复制卡组 */
function copyDeck(deckId) {
  const src = deckById(deckId);
  if (!src) return;
  const id = newDeckId();
  let nm = src.name.replace(/\s*副本(?:\s*\d+)?$/, '') + ' 副本';
  if (decks.decks.some(d => d.name === nm)) {
    let k = 2;
    while (decks.decks.some(d => d.name === nm + ' ' + k)) k++;
    nm = nm + ' ' + k;
  }
  decks.decks.push({
    id, name: nm,
    main: { ...src.main }, extra: { ...src.extra }, side: { ...src.side },
    imported: false,
    updated: Date.now()
  });
  decks.activeId = id;
  saveDecks();
  renderDeckRail();
  toast('⧉', '已复制为「' + nm + '」');
}

/* ---------------- 导入弹窗 ---------------- */
let impDir = '';
let impOnFile = null;   // 选文件后回调用来导入

async function apiJSON(url, opts) {
  try {
    const r = await fetch(url, opts);
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}

async function openImport() {
  $('#importOverlay').classList.add('open');
  const st = $('#impStatus');
  st.textContent = '正在读取目录…';

  const cfg = await apiJSON('api/config');
  impDir = cfg && cfg.deck ? cfg.deck : '';
  $('#impDir').value = impDir;

  if (MODE === 'file') {
    st.textContent = '本地文件模式：无法自动列目录，请用「选本地文件」或「粘贴文本」。';
    $('#impFiles').innerHTML = '<div class="imp-empty">双击 index.html 模式下不能列目录。建议用「启动.command」运行服务版。</div>';
    return;
  }
  const data = await apiJSON('api/decks');
  if (!data) { st.textContent = '读取失败，请确认用 serve.py 启动。'; return; }
  if (!data.ok) { st.textContent = '目录不存在：' + data.dir; return; }
  impDir = data.dir;
  $('#impDir').value = impDir;
  st.textContent = `${data.dir} · ${data.files.length} 个 ydk 文件`;
  $('#impFiles').innerHTML = data.files.length
    ? data.files.map(f => `<div class="imp-file" data-name="${esc(f.name)}">
        <span>🃏 ${esc(f.name)}</span>
        <span class="imp-size">${(f.size / 1024).toFixed(1)}K</span>
        <button class="btn" data-act="impload" data-name="${esc(f.name)}">导入</button>
      </div>`).join('')
    : '<div class="imp-empty">目录里没有 .ydk 文件</div>';
}

function closeImport() { $('#importOverlay').classList.remove('open'); }

function bindImport() {
  $('#impClose').addEventListener('click', closeImport);
  $('#importOverlay').addEventListener('click', (e) => {
    if (e.target.id === 'importOverlay') closeImport();
  });

  // 目录路径应用
  $('#impDirSave').addEventListener('click', async () => {
    const v = $('#impDir').value.trim();
    if (!v) return;
    const r = await apiJSON('api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deck: v })
    });
    if (r && r.ok) { toast('✓', '卡组目录已设为 ' + r.deck); openImport(); }
    else toast('!', (r && r.msg) || '设置失败');
  });

  // tab 切换
  document.querySelectorAll('[data-itab]').forEach(b => {
    b.addEventListener('click', () => {
      document.querySelectorAll('[data-itab]').forEach(x => x.classList.toggle('on', x === b));
      const t = b.dataset.itab;
      $('#impFiles').style.display = t === 'files' ? '' : 'none';
      $('#impPaste').style.display = t === 'paste' ? '' : 'none';
      $('#impLocal').style.display = t === 'local' ? '' : 'none';
    });
  });

  // 文件列表里的导入
  $('#impFiles').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act="impload"]');
    if (!b) return;
    const name = b.dataset.name;
    let text;
    if (MODE === 'file') return;
    try { text = await (await fetch('api/deck/' + encodeURIComponent(name))).text(); }
    catch (err) { toast('!', '读取失败'); return; }
    const parsed = parseYdk(text);
    const nm = name.replace(/\.ydk$/i, '');
    importYdk(parsed, nm, currentImpMode());
    closeImport();
  });

  // 粘贴
  $('#impPasteGo').addEventListener('click', () => {
    const text = $('#impText').value;
    if (!text.trim()) { toast('!', '先粘贴 ydk 内容'); return; }
    importYdk(parseYdk(text), '粘贴卡组', currentImpMode());
    closeImport();
  });

  // 本地文件
  $('#impFile').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      importYdk(parseYdk(rd.result), f.name.replace(/\.ydk$/i, ''), currentImpMode());
      closeImport();
    };
    rd.readAsText(f, 'utf-8');
  });
}

/* ---------------- 卡组卡片右键菜单 ---------------- */
let ctxCardId = null, ctxZone = null;

function bindDeckContext() {
  const menu = $('#deckCtx');
  if (!menu) return;

  $('#deckZones').addEventListener('contextmenu', (e) => {
    const it = e.target.closest('.dz-card');
    if (!it) return;
    e.preventDefault();
    e.stopPropagation();
    ctxCardId = Number(it.dataset.id);
    ctxZone = it.dataset.zone;
    ctxSide = it.dataset.side || 'A';
    ctxBench = it.dataset.bench === '1';
    const dk = ctxSide === 'B' ? curCompareId : curDeckId;
    if (!dk) return;
    let cnt = 0;
    if (ctxBench) {
      const d = deckById(dk);
      cnt = (d && d.bench && d.bench[ctxZone] && d.bench[ctxZone][ctxCardId]) || 0;
    } else {
      const d = deckById(dk);
      cnt = (d && d[ctxZone] && d[ctxZone][ctxCardId]) || 0;
    }
    const delBtn = menu.querySelector('[data-cx="del"]');
    if (delBtn) delBtn.textContent = `− 删除一张（当前 ${cnt}）`;
    const addBtn = menu.querySelector('[data-cx="add"]');
    if (addBtn) addBtn.style.display = ctxBench ? 'none' : '';
    menu.style.left = Math.min(e.clientX, window.innerWidth - 190) + 'px';
    menu.style.top = Math.min(e.clientY, window.innerHeight - 150) + 'px';
    menu.style.display = 'block';
  });

  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cx]');
    if (!b) return;
    const act = b.dataset.cx;
    menu.style.display = 'none';
    const dk = (ctxSide === 'B' ? curCompareId : curDeckId);
    if (!dk) return;

    // 替补区的卡：只有删除
    if (ctxBench) {
      const d = deckById(dk);
      if (!d || !d.bench || !d.bench[ctxZone]) return;
      const cur = d.bench[ctxZone][ctxCardId] || 0;
      if (!cur) return;
      if (act === 'del') {
        d.bench[ctxZone][ctxCardId] = cur - 1;
        if (d.bench[ctxZone][ctxCardId] <= 0) delete d.bench[ctxZone][ctxCardId];
      } else if (act === 'all') {
        delete d.bench[ctxZone][ctxCardId];
      } else {
        return;
      }
      d.updated = Date.now();
      saveDecks(); renderDeckRail(); renderDeckEditor();
      toast('⌫', '已从替补移除');
      return;
    }

    if (act === 'add') addCardToDeck(dk, ctxCardId);
    else if (act === 'del') removeCardFromDeck(dk, ctxCardId, ctxZone);
    else if (act === 'all') {
      const d = deckById(dk);
      if (!d) return;
      const n = d[ctxZone][ctxCardId] || 0;
      if (!n) return;
      delete d[ctxZone][ctxCardId];
      d.updated = Date.now();
      saveDecks(); renderDeckRail(); renderDeckEditor();
      toast('⌫', '已移除 ' + n + ' 张');
    } else if (act === 'open') {
      const id = ctxCardId;
      closeDeckEditor();
      baseCardId = id; curCardId = id; modalHistory = [];
      openById(id);
    }
  });

  // 点外面关掉
  document.addEventListener('click', (e) => {
    if (menu.style.display === 'block' && !menu.contains(e.target)) menu.style.display = 'none';
  });
}

/* ---------------- 卡组切换 ---------------- */
function openSwitch(side) {
  switchSide = side || 'A';
  const list = $('#switchList');
  const cur = switchSide === 'B' ? curCompareId : curDeckId;
  list.innerHTML = decks.decks.map(d => {
    const c = deckCount(d);
    const on = d.id === cur;
    return `<div class="switch-item${on ? ' on' : ''}" data-deck="${d.id}">
      <div class="si-name">${esc(d.name)}${d.imported ? '<span class="rd-imp">导入</span>' : ''}</div>
      <div class="si-stat">主 ${c.main} · 额外 ${c.extra} · 副 ${c.side}</div>
      ${on ? '<span class="si-cur">当前</span>' : ''}
    </div>`;
  }).join('');
  $('#switchOverlay').classList.add('open');
}

function bindSwitch() {
  const ov = $('#switchOverlay');
  $('#swClose')?.addEventListener('click', () => ov.classList.remove('open'));
  ov.addEventListener('click', (e) => {
    if (e.target === ov) { ov.classList.remove('open'); return; }
    const it = e.target.closest('.switch-item');
    if (!it) return;
    const id = it.dataset.deck;
    ov.classList.remove('open');
    if (switchSide === 'B') {
      if (id === curDeckId) { toast('!', '这一套已经在左边了'); return; }
      curCompareId = id;
      renderDeckEditor();
      toast('✓', '右侧卡组：' + (deckById(id)?.name || ''));
    } else {
      if (id === curDeckId) return;
      if (id === curCompareId) curCompareId = null;
      openDeckEditor(id);
    }
  });
}

/* ---------------- 编辑器事件 ---------------- */
function bindDeckEditor() {
  const ov = $('#deckOverlay');

  $('#dkClose').addEventListener('click', closeDeckEditor);
  ov.addEventListener('click', (e) => { if (e.target === ov) closeDeckEditor(); });

  // 跨区/跨卡组拖放
  // 点替补卡 → 移除
  $('#deckZones').addEventListener('click', (e) => {
    const c = e.target.closest('.bench-card');
    if (!c) return;
    const d = deckById(curDeckId);
    if (!d || !d.bench) return;
    const zone = c.dataset.zone, id = Number(c.dataset.id);
    if (!d.bench[zone] || !d.bench[zone][id]) return;
    d.bench[zone][id]--;
    if (d.bench[zone][id] <= 0) delete d.bench[zone][id];
    d.updated = Date.now();
    saveDecks();
    renderDeckEditor();
  });

  $('#deckZones').addEventListener('dragstart', (e) => {
    const c = e.target.closest('.dz-card');
    if (!c) return;
    e.dataTransfer.setData('text/plain', JSON.stringify({
      id: Number(c.dataset.id), zone: c.dataset.zone, side: c.dataset.side || 'A',
      bench: c.dataset.bench === '1' ? 1 : 0
    }));
    e.dataTransfer.effectAllowed = 'move';
    const nm = c.getAttribute('title')?.split(' · ')[0] || '';
    if (e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(dragGhost(nm, 'rgba(23,28,35,.96)'), 48, 66);
    c.classList.add('drag-source');
  });
  $('#deckZones').addEventListener('dragend', (e) => {
    const c = e.target.closest('.dz-card');
    if (c) c.classList.remove('drag-source');
    $('#deckZones').querySelectorAll('.zone').forEach(z => z.classList.remove('drag-over'));
  });
  $('#deckZones').addEventListener('dragover', (e) => {
    const z = e.target.closest('.zone');
    if (!z) return;
    e.preventDefault();
    // dropEffect 必须落在 effectAllowed 允许的集合内，否则浏览器直接拒绝 drop
    const allow = e.dataTransfer.effectAllowed;
    e.dataTransfer.dropEffect = allow === 'copy' || allow === 'copyMove' ? 'copy' : 'move';
    z.classList.add('drag-over');
  });
  $('#deckZones').addEventListener('dragleave', (e) => {
    const z = e.target.closest('.zone');
    if (z && !z.contains(e.relatedTarget)) z.classList.remove('drag-over');
  });
  $('#deckZones').addEventListener('drop', (e) => {
    const zoneEl = e.target.closest('.zone');
    if (!zoneEl) return;
    e.preventDefault();
    zoneEl.classList.remove('drag-over');
    let data;
    try { data = JSON.parse(e.dataTransfer.getData('text/plain') || '{}'); } catch (_) { return; }
    if (!data.id) return;

    const toSide = zoneEl.dataset.side || 'A';
    const toDeck = toSide === 'B' ? curCompareId : curDeckId;
    if (!toDeck) { toast('!', '右侧还没有选卡组'); return; }
    const toZone = zoneEl.dataset.zone;
    const benchEl = e.target.closest('.zone-bench');

    // ① 从卡池拖进来
    if (data.fromPool) {
      if (benchEl) {
        const d = deckById(toDeck);
        if (!d.bench) d.bench = { main: {}, extra: {}, side: {} };
        if (!d.bench[toZone]) d.bench[toZone] = {};
        d.bench[toZone][data.id] = (d.bench[toZone][data.id] || 0) + 1;
        d.updated = Date.now();
        saveDecks(); renderDeckRail(); renderDeckEditor();
        const ri = byId.get(data.id);
        toast('⇩', `${ri != null ? ROWS[ri][I.name] : data.id} → 「${d.name}」替补`);
      } else {
        addCardToDeckTo(toDeck, data.id, toZone);
      }
      return;
    }

    const fromSide = data.side || 'A';
    const fromDeck = fromSide === 'B' ? curCompareId : curDeckId;
    if (!fromDeck) return;

    // ② 替补 → 替补 / 替补 → 正式
    if (data.bench) {
      if (benchEl) {
        moveCardToBench(fromDeck, data.id, data.zone, toZone, toDeck, true);
      } else {
        moveBenchToZone(fromDeck, data.id, data.zone, toZone, toDeck);
      }
      return;
    }

    // ③ 正式 → 替补
    if (benchEl) {
      moveCardToBench(fromDeck, data.id, data.zone, toZone, toDeck, false);
      return;
    }

    // ④ 正式 → 正式（同组内换区 / 跨卡组）
    if (fromDeck === toDeck && data.zone === toZone) return;
    moveCardToZone(fromDeck, data.id, data.zone, toZone, toDeck);
  });

  // 两列的下拉：A 切当前卡组，B 切对照卡组
  $('#deckZones').addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-side]');
    if (!sel) return;
    const id = sel.value;
    if (!id) return;
    if (sel.dataset.side === 'B') {
      if (id === curDeckId) { toast('!', '这一套已经在左边了'); renderDeckEditor(); return; }
      curCompareId = id;
      renderDeckEditor();
      toast('✓', '右侧卡组：' + (deckById(id)?.name || ''));
    } else {
      if (id === curDeckId) return;
      if (id === curCompareId) curCompareId = null;
      openDeckEditor(id);
    }
  });

  // 每列的编辑按钮（两套卡组各自一套功能）
  $('#deckZones').addEventListener('click', async (e) => {
    const b = e.target.closest('.dc-btn');
    if (!b) return;
    e.stopPropagation();
    const side = b.dataset.side === 'B' ? 'B' : 'A';
    const deckId = side === 'B' ? curCompareId : curDeckId;
    const act = b.dataset.act;
    if (!deckId) { toast('!', '这一列还没有选卡组'); return; }
    const d = deckById(deckId);
    if (!d) return;

    if (act === 'rename') {
      const nm = prompt('重命名卡组：', d.name);
      if (nm == null) return;
      const clean = nm.trim().slice(0, 24);
      if (!clean) { toast('!', '名字不能为空'); return; }
      if (decks.decks.some(x => x.id !== d.id && x.name === clean)) {
        toast('!', '已有同名卡组'); return;
      }
      d.name = clean; d.updated = Date.now();
      saveDecks(); renderDeckRail(); renderDeckEditor();
      toast('✓', '已重命名为「' + clean + '」');
      return;
    }
    if (act === 'switch') { openSwitch(side); return; }
    if (act === 'save' || act === 'savedir') { await saveDeckToDir(deckId); return; }
    if (act === 'export') { exportYdk(deckId); return; }
    if (act === 'flow') { openDeckFlow(deckId); return; }
    if (act === 'import') {
      importTargetDeckId = deckId;
      openImport();
      return;
    }
    if (act === 'copy') { copyDeck(deckId); return; }
    if (act === 'clear') {
      if (!confirm('清空「' + d.name + '」的所有卡片？')) return;
      d.main = {}; d.extra = {}; d.side = {}; d.bench = { main: {}, extra: {}, side: {} };
      d.updated = Date.now();
      saveDecks(); renderDeckRail(); renderDeckEditor();
      toast('⌫', '已清空「' + d.name + '」');
      return;
    }
    if (act === 'del') {
      if (decks.decks.length <= 1) { toast('!', '至少保留一个卡组'); return; }
      if (!confirm('删除卡组「' + d.name + '」？')) return;
      decks.decks = decks.decks.filter(x => x.id !== d.id);
      if (curDeckId === d.id) curDeckId = decks.decks[0].id;
      if (curCompareId === d.id) curCompareId = decks.decks.find(x => x.id !== curDeckId)?.id || null;
      decks.activeId = curDeckId;
      saveDecks(); renderDeckRail(); renderDeckEditor();
      toast('🗑', '已删除「' + d.name + '」');
      return;
    }
  });

  // 卡池：左键查看效果；右键菜单（加入卡组 / 查看效果）
  $('#poolList').addEventListener('click', (e) => {
    const it = e.target.closest('.pool-card');
    if (!it) return;
    showCardFromPool(Number(it.dataset.id));
  });
  // 卡池卡拖拽 → 可拖到 A/B 任意卡组区
  $('#poolList').addEventListener('dragstart', (e) => {
    const it = e.target.closest('.pool-card');
    if (!it) return;
    e.dataTransfer.setData('text/plain', JSON.stringify({
      id: Number(it.dataset.id), fromPool: 1
    }));
    e.dataTransfer.effectAllowed = 'copy';
    const nm = it.querySelector('.pc-name')?.textContent || it.getAttribute('title') || '';
    if (e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(dragGhost(nm, 'rgba(20,26,33,.96)'), 48, 66);
    it.classList.add('dragging');
  });
  $('#poolList').addEventListener('dragend', (e) => {
    const it = e.target.closest('.pool-card');
    if (it) it.classList.remove('dragging');
    $('#deckZones').querySelectorAll('.zone').forEach(z => z.classList.remove('drag-over'));
  });

  // 双击卡池卡片 → 直接加入当前卡组
  $('#poolList').addEventListener('dblclick', (e) => {
    const it = e.target.closest('.pool-card');
    if (!it) return;
    addCardToDeck(curDeckId, Number(it.dataset.id));
  });
  $('#poolList').addEventListener('contextmenu', (e) => {
    const it = e.target.closest('.pool-card');
    if (!it) return;
    e.preventDefault();
    poolCtxId = Number(it.dataset.id);
    const menu = $('#poolCtx');
    menu.style.left = Math.min(e.clientX, window.innerWidth - 180) + 'px';
    menu.style.top = Math.min(e.clientY, window.innerHeight - 90) + 'px';
    menu.style.display = 'block';
  });

  // 卡池右键菜单事件
addLongPress($('#poolList'));
  $('#poolCtx').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pc]');
    if (!b) return;
    $('#poolCtx').style.display = 'none';
    if (b.dataset.pc === 'add') addCardToDeck(curDeckId, poolCtxId);
    else if (b.dataset.pc === 'open') showCardFromPool(poolCtxId);
    else if (b.dataset.pc === 'flow') dfAddFromPool(poolCtxId);
  });
  document.addEventListener('click', (e) => {
    const menu = $('#poolCtx');
    if (menu && menu.style.display === 'block' && !menu.contains(e.target)) menu.style.display = 'none';
  });

  // 搜索框
  let pt = null;
  $('#poolQ').addEventListener('input', (e) => {
    clearTimeout(pt);
    const v = e.target.value;
    pt = setTimeout(() => searchPool(v), 160);
  });

  // 筛选面板按钮
  $('#poolFilterBtn')?.addEventListener('click', () => togglePoolFilter());
  // 点面板外关闭筛选面板
  document.addEventListener('click', (e) => {
    const P = $('#poolFilterPanel');
    if (P && !P.hidden && !P.contains(e.target) && !e.target.closest('#poolFilterBtn')) P.hidden = true;
  }, true);

  // 卡组卡片：左键查看卡片（不直接改数量）；右键弹菜单
addLongPress($('#deckZones'));
  $('#deckZones').addEventListener('click', (e) => {
    const it = e.target.closest('.dz-card');
    if (!it) return;
    const id = Number(it.dataset.id);
    openCardFromDeck(id);
  });

  bindDeckContext();

  // 导出/保存/导入/复制/清空/删除 都改到每列的 .dc-btn 委托里
}

/* ---------------- 弹窗里的「加入卡组」 ---------------- */
function showDeckChooser(btn, cardId) {
  document.querySelectorAll('.deck-chooser').forEach(x => x.remove());
  const box = document.createElement('div');
  box.className = 'deck-chooser';
  box.innerHTML = decks.decks.map(d => {
    const c = deckCount(d);
    return `<button data-deck="${d.id}">${esc(d.name)}<span>${c.main}/${c.extra}/${c.side}</span></button>`;
  }).join('') + `<button data-newdeck="1">＋ 新建卡组</button>`;

  btn.parentElement.appendChild(box);

  box.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    e.stopPropagation();
    if (b.dataset.newdeck) {
      const name = prompt('新卡组名称：', '卡组 ' + (decks.decks.length + 1));
      if (!name) { box.remove(); return; }
      const id = newDeckId();
      decks.decks.push({ id, name: name.trim().slice(0, 24), main: {}, extra: {}, side: {}, updated: Date.now() });
      decks.activeId = id;
      saveDecks(); renderDeckRail();
      addCardToDeck(id, cardId);
    } else {
      addCardToDeck(b.dataset.deck, cardId);
    }
    box.remove();
  });

  // 点外面关掉
  setTimeout(() => {
    document.addEventListener('click', function once(ev) {
      if (!box.contains(ev.target)) { box.remove(); document.removeEventListener('click', once); }
    });
  }, 0);
}

/* ============================================================
   收藏
   ============================================================ */
function loadFav() {
  try {
    const a = JSON.parse(localStorage.getItem(LS.fav) || '[]');
    if (Array.isArray(a)) a.forEach(x => favorites.add(Number(x)));
  } catch (e) { /* ignore */ }
  updateFavBadge();
}

function saveFav() {
  try { localStorage.setItem(LS.fav, JSON.stringify([...favorites])); } catch (e) { }
  updateFavBadge();
}

function updateFavBadge() {
  if (el.favCount) el.favCount.textContent = favorites.size;
}

function toggleFav(id, cardEl) {
  const had = favorites.has(id);
  if (had) {
    favorites.delete(id);
    toast('·', '已取消收藏');
  } else {
    favorites.add(id);
    toast('★', '已收藏');
  }
  saveFav();

  // 闪光反馈
  const target = cardEl || el.cards.querySelector(`.card[data-id="${id}"]`);
  if (target) {
    target.classList.remove('flash', 'flash-out');
    void target.offsetWidth;
    target.classList.add(had ? 'flash-out' : 'flash');
    target.classList.toggle('fav', !had);
    const pill = target.querySelector('.fav-pill');
    if (pill) {
      pill.classList.toggle('on', !had);
      pill.innerHTML = had ? '☆ 收藏' : '★ 已收藏';
      pill.title = had ? '加入收藏' : '取消收藏';
    }
    setTimeout(() => target.classList.remove('flash', 'flash-out'), 700);
  }

  // 只看收藏模式下需要即时刷新
  if (state.onlyFav) refreshSoon();
}

/* ============================================================
   禁卡表（data/banlist.json，由 build_banlist.py 从 lflist.conf 生成）
   ============================================================ */
let BAN = new Map();      // id -> 0 禁止 / 1 限制 / 2 准限制
let BAN_META = null;

async function loadBanlist() {
  let obj = null;
  try {
    if (MODE === 'http') {
      const r = await fetch('data/banlist.json', { cache: 'no-cache' });
      if (r.ok) obj = await r.json();
    }
  } catch (e) { /* ignore */ }
  if (!obj && MODE === 'file') {
    try { await loadScript('data/banlist.js'); obj = window.__YGOBAN__ || null; } catch (e) { }
  }
  if (!obj) return;
  BAN_META = obj.meta || null;
  BAN = new Map();
  (obj.forbidden || []).forEach(id => BAN.set(id, 0));
  (obj.limited || []).forEach(id => BAN.set(id, 1));
  (obj.semi || []).forEach(id => BAN.set(id, 2));
}

const BAN_LABEL = { 0: '禁止', 1: '限制', 2: '准限制' };
const BAN_COUNT = { 0: '禁×0', 1: '限×1', 2: '准×2' };  // 可投入张数
function banOf(id) { return BAN.has(id) ? BAN.get(id) : -1; }
function banBadgeHTML(id, big) {
  const b = banOf(id);
  if (b < 0) return '';
  return `<span class="ban-mark b${b}${big ? ' big' : ''}" title="禁卡表：${BAN_LABEL[b]}（卡组可投入 ${b} 张）">${BAN_COUNT[b]}</span>`;
}

/* ============================================================
   详情弹窗
   ============================================================ */
/* ---------------------------------------------------------- 相似卡 */
function bigrams(str) {
  const out = new Set();
  const clean = String(str || '').replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '');
  for (let i = 0; i < clean.length - 1; i++) out.add(clean.substr(i, 2));
  return out;
}

/** 卡牌文本 2-gram 缓存（全量扫描时很吃 CPU，缓存一次就好） */
let __gramCache = null;
function gramOf(o) {
  if (!__gramCache) __gramCache = new Map();
  const id = o[I.id];
  let g = __gramCache.get(id);
  if (!g) { g = bigrams(o[I.desc]); __gramCache.set(id, g); }
  return g;
}

/**
 * 两级排序：
 *  粗筛：共享效果分类 / 种族 / 属性 / 主类型 / 「」系列
 *  精排：效果文本 2-gram Jaccard
 */
function similarCards(r, limit = 10) {
  const curCats = new Set(r[I.cats] || []);
  const curSeries = seriesMap.get(r[I.id]) || null;
  const curRace = r[I.race], curAttr = r[I.attr];
  const curIsMon = (r[I.type] & B.MONSTER) ? 1 : 0;
  const curSub = subLabel(r[I.type]);

  const cand = [];
  for (let i = 0; i < ROWS.length; i++) {
    const o = ROWS[i];
    if (o[I.id] === r[I.id]) continue;
    let sc = 0;

    const oc = o[I.cats];
    if (oc && oc.length) for (let k = 0; k < oc.length; k++) if (curCats.has(oc[k])) sc += 4;

    const os = seriesMap.get(o[I.id]);
    if (os && curSeries) for (const x of os) if (curSeries.has(x)) sc += 8;

    if (curRace && o[I.race] === curRace) sc += 3;
    if (curAttr && o[I.attr] === curAttr) sc += 3;

    const oIsMon = (o[I.type] & B.MONSTER) ? 1 : 0;
    if (oIsMon === curIsMon) sc += 1;
    // 魔陷没有种族/属性，靠"同主类型 + 同子类型"也能入围，否则永远过不了阈值
    if (!curIsMon && oIsMon === 0 && subLabel(o[I.type]) === curSub) sc += 2;

    if (sc >= 3) cand.push([sc, o]);
  }

  cand.sort((a, b) => b[0] - a[0]);
  const top = cand.slice(0, 420);

  // 精排：效果文本 2-gram 相似度
  const cb = bigrams(r[I.desc]);
  const scored = top.map(([sc, o]) => {
    const ob = gramOf(o);
    let inter = 0;
    for (const g of ob) if (cb.has(g)) inter++;
    const union = cb.size + ob.size - inter;
    const jac = union > 0 ? inter / union : 0;
    return [jac * 120 + sc, o];
  });
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, limit).map(x => x[1]);
}

let modalIdx = -1;
let curCardId = null;
let modalHistory = [];
// 对照面板：点某个效果的相似卡 → 追加一张卡的完整区域（原卡 + N 张对照卡）
let compareCards = [];   // 兼容旧引用
let branchTree = [];         // 分线树：根节点数组，节点可递归嵌套
let autoDepth = 3;           // 自动展开到第几级（默认 3，第 4 级起需手动点）
let brSetOpen = false;       // 卡面「分线设置」面板是否展开
const MAX_BRANCH_DEPTH = 8;  // 手点展开的硬上限，防无限递归
const MAX_NODES = 80;        // 单个画布最多这么多分线，防止 5 级展开把页面搞死
let relGroups = [];          // 兼容旧引用
let baseCardId = null;   // 原卡 id
let expandedCompare = new Set();  // 展开显示完整效果的对照卡 id
let zoomFactor = 1;               // 用户滚轮系数
let fitZoom = 1;                  // 自动适应系数（卡片多超出时 <1）
const ZOOM_MIN = 0.2, ZOOM_MAX = 8;

/** 层级纵深：第 n 张对照卡的基础缩放 */
function depthZoom(depth) {
  return Math.max(0.5, 1 - depth * 0.1);
}

/** 效果编号拆分：按 ①②③ 切，并识别【灵摆】/【怪兽效果】段落作前缀 */
function splitEffects(desc) {
  if (!desc) return [];
  const re = /[\u2460-\u2473\u2776-\u2793]/g;
  const all = [];
  let m;
  while ((m = re.exec(desc))) all.push({ idx: m.index, ch: m[0] });
  if (!all.length) return [];

  // “这个卡名的①②的效果1回合各能使用1次”这类引用不是效果段：
  // 只把编号后面紧跟冒号（①：）的位置当真正的段起点；一个都没有则退回全量
  const real = all.filter(x => /^[：:]/.test(desc.slice(x.idx + 1, x.idx + 2)));
  const marks = real.length ? real : all;

  // 段落标题位置 → 前缀名
  const sections = [];
  const tagRe = /【([^】]{1,12})】/g;
  while ((m = tagRe.exec(desc))) {
    const lb = m[1];
    if (/灵摆/.test(lb)) sections.push({ pos: m.index, pre: '灵摆' });
    else if (/怪兽.*效果|效果.*怪兽/.test(lb)) sections.push({ pos: m.index, pre: '怪兽' });
  }
  const preAt = (pos) => {
    let pre = '';
    for (const s of sections) if (s.pos < pos) pre = s.pre;
    return pre;
  };

  const out = [];
  const head = desc.slice(0, marks[0].idx).trim();
  if (head) out.push({ ch: '◆', label: '说明', text: head, pre: true });
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].idx;
    const end = i + 1 < marks.length ? marks[i + 1].idx : desc.length;
    let text = desc.slice(start, end).trim();
    // 段内若含【怪兽效果】等标题，去掉标题文字本身
    text = text.replace(/【[^】]{1,12}】/g, '').trim();
    // 段首编号（含①②合并写法）从正文里剥掉，避免按钮旁边重复出现
    const lead = (text.match(/^[\u2460-\u2473\u2776-\u2793]+/) || [''])[0];
    const body = text.replace(/^[\u2460-\u2473\u2776-\u2793]+[：:]?\s*/, '').trim();
    // 光剩一个编号的伪段（引用说明渗进来）直接丢
    if (!body) continue;
    const pre = preAt(start);
    out.push({
      ch: lead || marks[i].ch,
      label: (pre ? pre : '') + (lead || marks[i].ch),
      text: body, pre: false
    });
  }
  return out;
}

const EFF_KW = ['加入手卡', '特殊召唤', '送去墓地', '破坏', '除外', '抽卡', '无效',
  '解放', '从卡组', '从墓地', '从手卡', '从额外卡组', '以对象', '才能发动',
  '攻击力', '守备力', '表示形式', '反转', '放置', '连锁', '自己场上', '对方',
  '一只', '这张卡', '选出', '回到', '变成'];

/* ------------------------------------------------------------------
   效果关键词提取（给“单个效果找相似卡”用）
   思路跟关键词搜索一致：先把效果文本切成术语，再看候选卡的同一句里
   命中几个——同句命中 ≥ 2 个不同关键词才算“真的相关”。
------------------------------------------------------------------ */
const EFF_KW_LEX = [
  // 动作
  '特殊召唤', '加入手卡', '送去墓地', '从卡组', '从墓地', '从手卡', '从额外卡组',
  '攻击力', '守备力', '表示形式', '效果无效', '战斗破坏', '效果破坏',
  '不能攻击', '不能发动', '不能特殊召唤', '不能解放', '不能被破坏',
  '控制权', '指示物', '衍生物', '灵摆刻度',
  '洗牌', '翻开', '公开', '盖放', '放置', '丢弃', '弃置', '返回', '回到',
  '抽卡', '检索', '除外', '破坏', '解放', '召唤', '反转', '无效', '连锁',
  '同调', '超量', '连接', '灵摆', '融合', '仪式', '装备',
  '墓地', '手卡', '卡组', '场上', '额外卡组',
  '伤害', '回复', '送去', '回到手卡', '回到卡组',
];
// 太泛的词（几乎每张卡都有）不能当区分依据
const EFF_STOP = new Set([
  '效果', '怪兽', '魔法', '陷阱', '发动', '攻击', '守备', '等级', '阶级',
  '种族', '属性', '这张卡', '自己', '对方', '场合', '时候', '回合', '一次',
  '可以', '进行', '作为', '特殊', '送去', '回到',
]);

/** 从一段效果文本里抽出关键词（已归一、已去子串、已去停用词） */
function effectKeywords(text) {
  let s = String(text || '').toLowerCase();
  if (!s) return [];
  // 量化归一：「抽1张卡」「抽两2张」都归成「抽卡」，否则词典永远切不出来
  s = s.replace(/抽\s*[\d一两二三四五六七八九十]+\s*张(?:卡)?/g, '抽卡');
  const hit = [];
  for (let i = 0; i < EFF_KW_LEX.length; i++) {
    const w = EFF_KW_LEX[i];
    if (s.indexOf(w) === -1) continue;
    const v = SYN[w] || w;
    if (v.length < 2 || EFF_STOP.has(v)) continue;
    hit.push(v);
  }
  // 长词优先：命中「特殊召唤」就不要「召唤」
  hit.sort((a, b) => b.length - a.length);
  const kept = [];
  for (const w of hit) {
    if (kept.some(k => k.includes(w))) continue;
    kept.push(w);
  }
  return kept;
}

/**
 * 针对"单个效果"找相似卡：
 *   粗筛 = 特征词 + 「」系列命中
 *   精排 = 该效果文本的 2-gram 被候选卡覆盖的比例
 */
/* 同一段效果文本反复算相似卡很浪费：打开→铺二级→再次渲染都会重算，缓存一下 */
const __simCache = new Map();
function cacheSim(k, v) {
  if (__simCache.size > 800) __simCache.clear();
  __simCache.set(k, v);
  return v;
}

function similarByEffect(effText, excludeId, limit, moreExclude) {
  const skip = new Set(moreExclude || []);
  skip.add(excludeId);
  const ck = excludeId + '|' + limit + '|' + (moreExclude ? moreExclude.length : 0) + '|' + effText;
  const cached = __simCache.get(ck);
  if (cached) return cached;

  const kws = effectKeywords(effText);
  const arcs = [];
  const re = /「([^」]{1,40})」/g;
  let m;
  while ((m = re.exec(effText))) arcs.push(m[1]);

  // ── 主路径：和关键词搜索同构——看候选卡「同一句里」命中几个不同关键词
  //    同句命中 < 2 个直接排除（只沾一个词不算相关）
  if (kws.length >= 2) {
    const cand = [];
    for (let i = 0; i < ROWS.length; i++) {
      const o = ROWS[i];
      if (skip.has(o[I.id])) continue;
      const d = o[I.desc];
      if (!d) continue;

      // 快速预筛：全文至少命中 2 个不同关键词，才值得按句细算
      let quick = 0;
      for (let k = 0; k < kws.length; k++) {
        if (d.indexOf(kws[k]) !== -1) quick++;
        if (quick >= 2) break;
      }
      if (quick < 2) continue;

      // 按效果段落切句，逐句算命中词数，取最高的那句
      const segs = d.split(/[\n\u2460-\u2473\u25cf\u246a-\u2473]+/).filter(Boolean);
      let best = 0;
      for (let s = 0; s < segs.length; s++) {
        const low = segs[s].toLowerCase();
        let c = 0;
        for (let k = 0; k < kws.length; k++) if (low.indexOf(kws[k]) !== -1) c++;
        if (c > best) best = c;
      }
      if (best < 2) continue;

      // 「」系列命中只在已满足同句 2 词的卡上额外加分
      let arcHit = 0;
      for (let k = 0; k < arcs.length; k++) if (d.indexOf(arcs[k]) !== -1) arcHit++;
      cand.push([best * 100 + arcHit * 30, o]);
    }

    if (cand.length) {
      cand.sort((a, b) => b[0] - a[0]);
      const top = cand.slice(0, 300);
      // 同句命中数相同时，用 2-gram 覆盖率辅助（捕捉同义改写）
      const cb0 = bigrams(effText);
      const scored = top.map(([sc, o]) => {
        const ob = gramOf(o);
        let inter = 0;
        for (const g of cb0) if (ob.has(g)) inter++;
        const cover = cb0.size ? inter / cb0.size : 0;
        return [sc + cover * 60, o];
      });
      scored.sort((a, b) => b[0] - a[0]);
      return cacheSim(ck, scored.slice(0, limit).map(x => x[1]));
    }
  }

  // ── 兜底一：源效果只抽得出 1 个关键词（如“抽1张卡”）
  //    先要求候选卡也含这个关键词，再用 2-gram 覆盖率排序
  const cb = bigrams(effText);
  if (kws.length === 1 && cb.size) {
    const kw = kws[0];
    const pool = [];
    for (let i = 0; i < ROWS.length; i++) {
      const o = ROWS[i];
      if (skip.has(o[I.id])) continue;
      const d = o[I.desc];
      if (!d || d.indexOf(kw) === -1) continue;
      const ob = gramOf(o);
      if (!ob.size) continue;
      let inter = 0;
      for (const g of cb) if (ob.has(g)) inter++;
      pool.push([inter / cb.size, o]);
    }
    if (pool.length) {
      pool.sort((a, b) => b[0] - a[0]);
      return cacheSim(ck, pool.slice(0, limit).map(x => x[1]));
    }
  }

  // ── 兜底二：关键词不足 2 个，或没有卡满足“同句 2 词”
  //    退回 2-gram 覆盖率，保证每个编号都长得出分线
  if (!cb.size) return [];
  const out = [];
  for (let i = 0; i < ROWS.length; i++) {
    const o = ROWS[i];
    if (skip.has(o[I.id])) continue;
    const ob = gramOf(o);
    if (!ob.size) continue;
    let inter = 0;
    for (const g of cb) if (ob.has(g)) inter++;
    const cover = inter / cb.size;
    if (cover >= 0.12) out.push([cover, o]);
  }
  if (!out.length) return [];
  out.sort((a, b) => b[0] - a[0]);
  return cacheSim(ck, out.slice(0, limit).map(x => x[1]));
}

/** 点某个效果的相似卡名 → 追加/移除对照卡片区域 */
function toggleCompare(id) {
  const i = compareCards.indexOf(id);
  if (i >= 0) compareCards.splice(i, 1);
  else compareCards.push(id);
  renderModal();
}

function openModal(idx) {
  if (idx < 0 || idx >= filtered.length) return;
  modalHistory = [];                 // 从列表打开 → 清空历史
  openById(filtered[idx][I.id]);
}

function jumpToCard(id) {
  if (curCardId != null && curCardId !== id) modalHistory.push(curCardId);
  openById(id);
}

function goBackCard() {
  const prev = modalHistory.pop();
  if (prev != null) openById(prev);
}

function navCard(delta) {
  const pos = filtered.findIndex(x => x[I.id] === curCardId);
  if (pos < 0) return;
  const np = pos + delta;
  if (np < 0 || np >= filtered.length) return;
  openById(filtered[np][I.id]);
}

/** 效果配色：每个编号一个色相，相关卡边框/连线用同一个 */
const EFFECT_HUES = [38, 190, 282, 145, 330, 208, 12, 96];
function hueForEffectIdx(i) {
  return EFFECT_HUES[((i % EFFECT_HUES.length) + EFFECT_HUES.length) % EFFECT_HUES.length];
}

/** 单张卡的完整 HTML 区域（原卡；opt.clickable 控制效果编号是否可点开分线） */
function cardPanelHTML(id, opt) {
  const o = (typeof opt === 'boolean') ? { clickable: !!opt } : (opt || {});
  const clickable = !!o.clickable;
  const parentKey = o.parentKey || '';
  const ri = byId.get(id);
  if (ri == null) return '';
  const r = ROWS[ri];
  const t = r[I.type];
  const name = r[I.name];
  const desc = r[I.desc] || '';
  const isMon = !!(t & B.MONSTER);
  const isSpell = !!(t & B.SPELL);
  const fav = favorites.has(id);
  const typeText = typeTextOf(t);
  const mtypeCls = isMon ? '' : (isSpell ? 'ct-spell' : 'ct-trap');

  // 卡片详情只显示效果文本，不显示属性、种族、等级、攻防等数值栏。
  // 把效果按①②③拆开显示（相关卡在树状分支区显示，不在卡片内重复）
  const effects = splitEffects(desc);
  let effHTML;
  if (effects.length) {
    let effIdx = -1;
    effHTML = effects.map(e => {
      if (!e.pre) effIdx++;
      const hue = e.pre ? 40 : hueForEffectIdx(effIdx);
      return effRowHTML(e, clickable && !e.pre ? parentKey : null, id, hue);
    }).join('');
  } else {
    effHTML = `<div class="desc">${descHTML(desc) || '<span style="color:var(--txt-3)">（无效果文本）</span>'}</div>`;
  }

  const pos = filtered.findIndex(x => x[I.id] === id);
  const hasPrev = pos > 0;
  const hasNext = pos >= 0 && pos < filtered.length - 1;

  return `<div class="card-panel base" data-panel="${id}" data-depth="0">
    <div class="modal-grid">
      <div class="modal-img">
        ${r[I.hasImg]
      ? `<img src="${imgURL(id)}" alt="" data-act="zoommodal" data-id="${id}">`
      : `<div class="noimg">无卡图</div>`}
      </div>
      <div class="modal-body">
        <h2>${esc(name)}</h2>
        <div class="modal-sub">
          <span class="mtype ${mtypeCls}">${esc(typeText)}</span>
          <span class="id">#${id}</span>
          ${banBadgeHTML(id, true)}
          ${fav ? '<span style="color:var(--gold-2)">★ 已收藏</span>' : ''}

        </div>
        <div class="effects">${effHTML}</div>
        <div class="modal-actions">
          <button class="btn ${fav ? 'on' : ''}" data-act="favmodal" data-id="${id}">
            ${fav ? '★ 已收藏' : '☆ 收藏'}
          </button>
          <button class="btn" data-act="adddeck" data-id="${id}">＋ 加入卡组</button>
          <button class="btn" data-act="copy" data-id="${id}">复制卡名</button>
          <button class="btn" data-act="prev" ${hasPrev ? '' : 'disabled'}>← 上一张</button>
          <button class="btn" data-act="next" ${hasNext ? '' : 'disabled'}>下一张 →</button>
          ${modalHistory.length ? `<button class="btn" data-act="back">← 返回上一张</button>` : ''}
          <button class="btn ${brSetOpen ? 'on' : ''}" data-act="brset" title="分线：一键展开 / 一键关闭 / 自动层级">⚙ 分线</button>
          <span class="cmp-count">已浏览 ${modalHistory.length + 1} 张</span>
        </div>
        ${branchLevelBarHTML()}
        ${brSetOpen ? branchSettingsHTML() : ''}
      </div>
    </div>
  </div>`;
}

/** 单条效果行：编号 + 文本。parentKey=null 时编号不可点。hue = 该效果的边色 */
function effRowHTML(e, parentKey, ownerId, hue) {
  const wide = e.label && e.label.length > 1 ? ' wide' : '';
  const label = esc(e.label || e.ch);
  const h = hue == null ? 40 : hue;
  const left = (parentKey === null || parentKey === undefined)
    ? `<span class="eff-mark${wide}" title="${esc(e.label)}">${label}</span>`
    : `<button class="eff-mark${wide} clickable" data-act="branch"
        data-parent="${esc(parentKey)}" data-owner="${ownerId}" data-key="${esc(e.label)}"
        title="点开「${esc(e.label)}」的相似卡分线">${label}</button>`;
  return `<div class="eff-row${e.pre ? ' pre' : ''}" style="--hue:${h}"
    data-owner="${ownerId}" data-label="${esc(e.label)}">
    ${left}
    <div class="eff-main"><div class="desc">${descHTML(e.text)}</div></div>
  </div>`;
}

/** 原卡框下面的“自动分级”条：1–5 级，点一下按该层级重铺分线 */
function branchLevelBarHTML() {
  const btns = [1, 2, 3, 4, 5].map(n =>
    `<button class="lvl-btn${autoDepth === n ? ' on' : ''}" data-act="setlvl" data-n="${n}"
      title="自动展开到第 ${n} 级">${n}</button>`).join('');
  return `<div class="lvl-bar">
    <span class="lvl-lb">自动分级</span>
    <div class="lvl-btns">${btns}</div>
    <span class="lvl-tip">级 · 子级一直在上级右边</span>
  </div>`;
}

/** 卡面「分线设置」：自动层级 + 一键展开 / 一键关闭 */
function branchSettingsHTML() {
  const btns = [1, 2, 3, 4, 5].map(d =>
    `<button class="${autoDepth === d ? 'on' : ''}" data-act="setdepth" data-d="${d}">${d} 级</button>`).join('');
  return `<div class="br-set">
    <div class="br-set-row">
      <span class="br-set-lb">自动展开到</span>
      <div class="br-depth">${btns}</div>
    </div>
    <div class="br-set-row">
      <button class="btn" data-act="expandall">⚡ 一键展开</button>
      <button class="btn" data-act="clearall">✕ 一键关闭</button>
    </div>
    <div class="br-set-tip">打开卡片时自动铺到二级；点分线里的卡就在它右边接着长出下一级（默认自动到第 ${autoDepth} 级）；想更深就手点效果编号。</div>
  </div>`;
}

/* ---------------- 分线树 ---------------- */
function nodeKeyOf(parentKey, ownerId, label) {
  return (parentKey || 'root') + '>' + ownerId + ':' + label;
}

function walkTree(list, fn) {
  for (const n of list) {
    if (fn(n) === false) return true;
    if (n.children && n.children.length && walkTree(n.children, fn)) return true;
  }
  return false;
}

function findNode(key) {
  let hit = null;
  walkTree(branchTree, n => { if (n.key === key) { hit = n; return false; } });
  return hit;
}

function countNodes() {
  let c = 0;
  walkTree(branchTree, () => { c++; });
  return c;
}

function collectUsedIds() {
  const used = new Set();
  if (baseCardId != null) used.add(baseCardId);
  walkTree(branchTree, n => {
    used.add(n.owner);
    n.ids.forEach(o => used.add(o[I.id]));
    if (n.shown != null) used.add(n.shown);
  });
  return used;
}

/** 分支内子效果的颜色：以父色相为基准偏移。
 *  这样二级分线既“属于”一级那条大分线（同色系），又能区分是哪一个效果。
 *  第 0 个效果与父完全同色，往后依次偏移。
 */
function subHue(baseHue, i) {
  const b = baseHue == null ? 38 : baseHue;
  return (b + (i || 0) * 47) % 360;
}

/** 找某个效果在它所在卡里的序号（用于取色） */
function effIdxOf(ownerId, label) {
  const ri = byId.get(ownerId);
  if (ri == null) return 0;
  const list = splitEffects(ROWS[ri][I.desc] || '').filter(e => !e.pre);
  const i = list.findIndex(e => e.label === label);
  return i < 0 ? 0 : i;
}

/** 为一个「卡片 + 效果」建分线节点。hue 继承父节点，根节点按效果序号取色 */
function buildNode(ownerId, eff, parent, depth, hue) {
  const ri = byId.get(ownerId);
  if (ri == null) return null;
  const used = [...collectUsedIds(), ownerId];
  const ids = similarByEffect(eff.text, ownerId, depth <= 1 ? 5 : 3, used);
  if (!ids.length) return null;
  return {
    key: nodeKeyOf(parent ? parent.key : '', ownerId, eff.label),
    owner: ownerId, label: eff.label, text: eff.text,
    kws: effectKeywords(eff.text),   // 这条分线是拿哪几个关键词去比的
    hue: hue == null ? (parent ? parent.hue : hueForEffectIdx(0)) : hue,
    depth, ids, shown: null, children: [], collapsed: false, parent
  };
}

/** 点效果编号 → 展开/收起该效果的分线（累积，不替换原卡） */
function toggleBranch(parentKey, ownerId, label) {
  const parent = parentKey ? findNode(parentKey) : null;
  if (parentKey && !parent) return;
  const list = parent ? parent.children : branchTree;
  const key = nodeKeyOf(parentKey, ownerId, label);
  const i = list.findIndex(n => n.key === key);
  if (i >= 0) { list.splice(i, 1); renderModal(); return; }
  const depth = parent ? parent.depth + 1 : 1;
  if (depth > MAX_BRANCH_DEPTH) { toast('⛔', `分线最多 ${MAX_BRANCH_DEPTH} 级`); return; }
  const ri = byId.get(ownerId);
  if (ri == null) return;
  const eff = splitEffects(ROWS[ri][I.desc] || '').find(e => e.label === label);
  if (!eff) return;
  const hue = parent ? subHue(parent.hue, effIdxOf(ownerId, label)) : hueForEffectIdx(effIdxOf(ownerId, label));
  const node = buildNode(ownerId, eff, parent, depth, hue);
  if (!node) { toast('·', '这个效果暂无可显示的相似卡分线'); return; }
  list.push(node);
  renderModal();
  queueCenterOn(node.key);
}

/** 自动往下长一级。cap = 本次允许长到的层级（默认 autoDepth） */
function autoGrow(node, cap) {
  const limit = cap == null ? autoDepth : cap;
  if (!node.shown || node.depth >= limit) return;
  if (node.children.length || countNodes() >= MAX_NODES) return;
  const ri = byId.get(node.shown);
  if (ri == null) return;
  const effs = splitEffects(ROWS[ri][I.desc] || '').filter(e => !e.pre);
  let made = 0;
  for (let i = 0; i < effs.length; i++) {
    if (made >= 2 || countNodes() >= MAX_NODES) break;
    const child = buildNode(node.shown, effs[i], node, node.depth + 1, subHue(node.hue, i));
    if (!child) continue;
    node.children.push(child);
    made++;
  }
}

/** 把某个分线（或分线里展开的效果区）移到视口中心 */
function queueCenterOn(nodeKey) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const vp = $('#canvasView');
    if (!vp || !vp.__centerOn) return;
    const det = [...document.querySelectorAll('.branch-detail')]
      .find(d => d.dataset.node === nodeKey);
    const grp = [...document.querySelectorAll('#treeBranches .tree-group')]
      .find(g => g.dataset.key === nodeKey);
    const target = det ? (det.querySelector('.bd-eff') || det) : grp;
    if (!target) return;
    vp.__centerOn(target);
    // flash 打到盒子本身（.tree-group 现在是横向布局容器，没有背景）
    const flashEl = target.closest('.tree-group')?.querySelector(':scope > .tg-box') || target;
    flashEl.classList.add('focus-flash');
    setTimeout(() => flashEl.classList.remove('focus-flash'), 900);
  }));
}

/** 一键展开：原卡所有效果 → 自动长到 limitDepth 级（不传则用 autoDepth） */
function expandAllBranches(limitDepth, silent) {
  const ri = byId.get(baseCardId);
  if (ri == null) return 0;
  const cap = Math.max(1, Math.min(limitDepth || autoDepth, MAX_BRANCH_DEPTH));
  branchTree = [];
  const effs = splitEffects(ROWS[ri][I.desc] || '').filter(e => !e.pre);
  effs.forEach((eff, i) => {
    const nd = buildNode(baseCardId, eff, null, 1, hueForEffectIdx(i));
    if (nd) branchTree.push(nd);
  });
  if (!branchTree.length) {
    renderModal();
    if (!silent) toast('·', '这张卡没有可展开的相似卡分线');
    return 0;
  }
  const grow = (node) => {
    if (node.depth >= cap || countNodes() >= MAX_NODES) return;
    if (node.shown == null && node.ids.length) node.shown = node.ids[0][I.id];
    autoGrow(node, cap);
    node.children.forEach(grow);
  };
  branchTree.forEach(grow);
  renderModal();
  if (!silent) toast('⚡', `已展开 ${countNodes()} 条分线（自动到第 ${cap} 级）`);
  return countNodes();
}

/** 一键关闭：清空全部分线 */
function clearBranches() {
  if (!branchTree.length) { toast('⊘', '当前没有分线'); return; }
  branchTree = [];
  renderModal();
  toast('⊘', '已关闭全部分线');
}

function setAutoDepth(d) {
  autoDepth = Math.max(1, Math.min(5, d));
  try { localStorage.setItem(LS.branch, JSON.stringify({ autoDepth })); } catch (e) { }
  // 直接按新层级重铺一遍，不用再进设置面板
  expandAllBranches(autoDepth, true);
  toast('⚙', `自动分级：第 ${autoDepth} 级（已展开 ${countNodes()} 条）`);
}

/** 分线节点递归渲染。
 *  结构： [效果盒子] →→ [子分线列（右侧）]
 *  data-owner / data-label 用于把连线钉到发起它的那个效果框上。
 */
function renderNodeHTML(n) {
  const hue = n.hue == null ? 185 : n.hue;
  const sub = (n.text || '').replace(/\s+/g, ' ').trim();
  const kwN = n.kws ? n.kws.length : 0;
  const kwTip = kwN ? `匹配依据：${n.kws.join('、')}（同一句命中 ≥ 2 个才算相关）` : '';
  let h = `<div class="tree-group d${n.depth}" data-key="${esc(n.key)}"
    data-depth="${n.depth}" data-owner="${n.owner}" data-label="${esc(n.label)}"
    style="--hue:${hue}">
    <div class="tg-box">
      <div class="tg-label">
        <span class="tg-dot"></span>
        <span class="tg-lv">L${n.depth}</span>
        <span class="tg-name">${esc(n.label)}</span>
        <span class="tg-kw" title="${esc(kwTip)}">${kwN}词</span>
        <span class="tg-sub">${esc(sub.slice(0, 16))}${sub.length > 16 ? '…' : ''}</span>
        <button class="tg-fold" data-act="foldnode" data-key="${esc(n.key)}" title="${n.collapsed ? '展开' : '收起'}">${n.collapsed ? '▸' : '▾'}</button>
        <button class="tg-close" data-act="cutnode" data-key="${esc(n.key)}" title="删掉这条分线">✕</button>
      </div>`;
  if (!n.collapsed) {
    h += `<div class="tg-nodes">`;
    for (const o of n.ids) {
      const nm = o[I.id];
      h += `<button class="rel-node${n.shown === nm ? ' on' : ''}" data-act="shownode"
        data-key="${esc(n.key)}" data-id="${nm}" data-panel="${nm}"
        title="在这条分线下查看「${esc(o[I.name])}」的效果">
        <span class="rn-ic">${o[I.hasImg] ? `<img src="${imgURL(nm)}" alt="" loading="lazy">` : '🃏'}</span>
        <span class="rn-main">
          <span class="rn-name">${esc(o[I.name])}</span>
          ${setTagsHTML(o, 'rn-set')}
        </span>
      </button>`;
    }
    h += `</div>`;
    if (n.shown != null) h += branchCardHTML(n.shown, n.key, n.hue);
  }
  h += `</div>`;   // .tg-box
  if (!n.collapsed && n.shown != null && n.children.length) {
    h += `<div class="tg-children">${n.children.map(renderNodeHTML).join('')}</div>`;
  }
  h += `</div>`;   // .tree-group
  return h;
}

/** 卡名旁的字段（系列）标注：分线里的子级卡用，悬停看全部 */
function setTagsHTML(r, cls) {
  const arr = r[I.series];
  if (!arr || !arr.length) return '';
  const shown = arr.slice(0, 2);
  return `<span class="${cls}" title="字段：${esc(arr.join(' / '))}">${
    shown.map(s => esc(s)).join('·')}${arr.length > 2 ? '…' : ''}</span>`;
}

/** 分线里的卡：显示效果文本，编号可继续点开下一级。
 *  每个效果框的颜色 = subHue(本文分线色, 效果序号)，与它长出的下一级连线完全一致。
 */
function branchCardHTML(id, nodeKey, hue) {
  const ri = byId.get(id);
  if (ri == null) return '';
  const r = ROWS[ri];
  const base = hue == null ? 38 : hue;
  const effs = splitEffects(r[I.desc] || '');
  let k = -1;
  const rows = effs.length
    ? effs.map(e => {
        if (!e.pre) k++;
        const h = e.pre ? base : subHue(base, k);
        return effRowHTML(e, e.pre ? null : nodeKey, id, h);
      }).join('')
    : `<div class="desc">${descHTML(r[I.desc] || '') || '<span style="color:var(--txt-3)">（无效果文本）</span>'}</div>`;
  return `<div class="branch-detail" data-panel="${id}" data-node="${esc(nodeKey)}">
    <div class="bd-head">
      <img src="${imgURL(id)}" alt="">
      <div class="bd-title">
        <b>${esc(r[I.name])}</b>
        ${setTagsHTML(r, 'bd-set')}
        <span class="bd-meta">#${id} · ${esc(typeTextOf(r[I.type]))}</span>
      </div>
      <button class="bd-close" data-act="hidenode" data-key="${esc(nodeKey)}" title="收起">✕</button>
    </div>
    <div class="bd-eff">${rows}</div>
  </div>`;
}

function renderModal() {
  const ri = baseCardId != null ? byId.get(baseCardId) : null;
  const base = ri != null ? ROWS[ri] : null;
  if (base == null) return;

  const branches = branchTree.length
    ? branchTree.map(renderNodeHTML).join('')
    : `<div class="tree-empty">这张卡的效果暂时没找到相似卡分线<br>可以点原卡上的 <b>①②③</b> 手动重试，或用侧栏直接筛选</div>`;

  let html = `<div class="modal-wrap">
    <button class="modal-close" data-act="close">✕</button>
    <div class="canvas-viewport" id="canvasView">
      <svg class="canvas-lines" id="canvasLines"></svg>
      <div class="compare-canvas" id="cmpCanvas">
        <div class="tree-center">${cardPanelHTML(baseCardId, { clickable: true, parentKey: '' })}</div>
        <div class="tree-branches" id="treeBranches">${branches}</div>
      </div>
    </div>
    <div class="canvas-hint" id="canvasHint">点效果编号加分线 · 点分线上的卡看效果（不换原卡） · 滚轮缩放 · 拖动平移 · 右键菜单</div>
    <div class="canvas-menu" id="canvasMenu">
      <button data-act="clearall">⊘ 一键关闭分线</button>
      <button data-act="expandall">⚡ 一键展开分线</button>
      <button data-act="brset">⚙ 分线设置</button>
      <button data-act="centerview">◎ 居中显示</button>
      <button data-act="resetview">⤢ 重置视图</button>
      <button class="danger" data-act="close">✕ 关闭画布</button>
    </div>
  </div>`;

  el.modal.innerHTML = html;
  el.overlay.classList.add('open');
  document.body.style.overflow = 'hidden';
  el.overlay.scrollTop = 0;
  requestAnimationFrame(() => {
    applyCanvasZoom();
    drawCompareLines();
    bindCanvasPan();
    bindCanvasMenu();
    // 手机长按拖动滚动（pool-list / deck-zones / results）
    addLongPressScroll($('#poolList'));
    addLongPressScroll($('#deckZones'));
    addLongPressScroll(document.querySelector('.results'));
  });
}

/** 画布平移量（屏幕像素）。zoom 换成 transform: scale 后，translate 不再被缩放。 */
let cvOX = 0, cvOY = 0;

/** 自适应 + 用户滚轮缩放
 *  用 transform: scale() 而不是 css zoom：zoom 每次都会触发整棵子树重排（实测单次 100ms），
 *  transform 走合成层，不动布局，滚轮立即跟手。
 */
function applyCanvasZoom() {
  const cv = $('#cmpCanvas'), vp = $('#canvasView');
  if (!cv || !vp) return;
  let cw = cv.__natW;
  if (cw === undefined) {
    const prev = cv.style.transform;
    cv.style.transform = 'none';
    cw = cv.scrollWidth;
    cv.__natW = cw;
    if (prev) cv.style.transform = prev;
  }
  const vw = vp.clientWidth;
  // 自动适应，但不低于可读比例（分线多到 5 级时宁可让用户拖，也不缩成蚂蚁）
  const FIT_READABLE = 0.55;
  fitZoom = cw > vw - 30 ? Math.max(FIT_READABLE, (vw - 40) / cw) : 1;
  const z = fitZoom * zoomFactor;
  cv.style.transformOrigin = '0 0';
  cv.style.transform = `translate3d(${cvOX}px,${cvOY}px,0) scale(${z})`;
  cv.__z = z;
  // 连线层不在 canvas 里，用同样像素平移对齐
  const svg = $('#canvasLines');
  if (svg) svg.style.transform = `translate3d(${cvOX}px,${cvOY}px,0)`;
  const hint = $('#canvasHint');
  if (hint) {
    const fits = cw * z <= vw + 2;
    hint.textContent = `缩放 ${Math.round(z * 100)}% · `
      + (fits ? '已完整显示' : '内容超出屏幕，可拖动查看')
      + ' · 滚轮/双指缩放 · 长按右键菜单 · 双击空白重置 · 三击空白关闭';
  }
  return z;
}

/** 滚轮时合并重画：每帧最多一次，且连续滚动时降到 ~70ms 一次
 *  （51 条分线时 drawCompareLines 很贵，跟手优先）
 */
let __linesRaf = 0, __linesTimer = 0, __linesLast = 0;
function drawLinesSoon() {
  const now = performance.now();
  const gap = 70 - (now - __linesLast);
  if (__linesTimer) { clearTimeout(__linesTimer); __linesTimer = 0; }
  if (gap <= 0) {
    if (__linesRaf) { cancelAnimationFrame(__linesRaf); __linesRaf = 0; }
    drawCompareLines();
    __linesLast = now;
    return;
  }
  __linesTimer = setTimeout(() => {
    __linesTimer = 0;
    drawCompareLines();
    __linesLast = performance.now();
  }, gap);
}

/** 滚轮缩放期间给画布加个“正在缩放”标记：
 *  zoom 变化会让整棵子树重新光栅化，数百张卡图的重采样是大头；
 *  缩放那几百毫秒先把图藏了，手感优先，停下来再恢复。
 */
let __scaleTimer = 0;
function markScaling() {
  const cv = $('#cmpCanvas');
  if (!cv) return;
  if (!cv.classList.contains('canvas-scaling')) cv.classList.add('canvas-scaling');
  clearTimeout(__scaleTimer);
  __scaleTimer = setTimeout(() => cv.classList.remove('canvas-scaling'), 160);
}

/** 画树枝连线：每条分线从【发起它的那个效果框】右缘发出，颜色与该效果框一致 */
function drawCompareLines() {
  const svg = $('#canvasLines');
  const canvas = $('#cmpCanvas');
  if (!svg || !canvas) return;
  const center = canvas.querySelector('.tree-center .card-panel');
  if (!center) return;
  const sr = svg.getBoundingClientRect();
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2 - sr.left, y: r.top + r.height / 2 - sr.top,
      r: r.right - sr.left, l: r.left - sr.left,
      t: r.top - sr.top, b: r.bottom - sr.top
    };
  };
  const a = rect(center);
  let paths = '';

  // 在给定根节点里找「owner 卡的 label 效果」那一行
  const findRow = (root, owner, label) => {
    if (!root) return null;
    return [...root.querySelectorAll('.eff-row')]
      .find(r => r.dataset.owner === owner && r.dataset.label === label) || null;
  };

  canvas.querySelectorAll('#treeBranches .tree-group').forEach(g => {
    // 直接读内联 --hue，避开 getComputedStyle（每条分线一次，51 条就很贵）
    const hue = parseInt(g.style.getPropertyValue('--hue'), 10) || 185;
    const gx = rect(g.querySelector(':scope > .tg-box') || g);
    const owner = g.dataset.owner, label = g.dataset.label;
    const depth = Number(g.dataset.depth) || 1;

    // 源：一级 → 原卡里对应效果框；二级以下 → 上一级展开的卡里对应效果框
    let row = null;
    if (depth === 1) {
      row = findRow(center, owner, label);
    } else {
      const pgroup = g.parentElement?.closest('.tree-group');
      const pdet = pgroup?.querySelector(':scope > .tg-box > .branch-detail');
      row = findRow(pdet, owner, label);
    }

    // 找不到发起它的效果框 → 说明这条分线已经过期（换卡/折叠后残留），直接不画，
    // 避免出现“内容没了线还在”的悬空连线
    if (!row) return;
    const src = rect(row);
    const x1 = src.r, y1 = src.y, x2 = gx.l, y2 = gx.y;
    const mx = x1 + Math.max(24, (x2 - x1) * 0.5);

    // 源框右缘一个小色点，明确“这条线从哪个效果出来的”
    paths += `<circle cx="${x1}" cy="${y1}" r="3" fill="hsl(${hue},85%,64%)"/>`;
    paths += `<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}"
      fill="none" stroke="hsla(${hue},90%,62%,.92)" stroke-width="2.2"
      stroke-linecap="round"/>`;
    paths += `<circle cx="${x2}" cy="${y2}" r="3.5" fill="hsl(${hue},90%,66%)"/>`;
  });
  svg.innerHTML = paths;
}

/** 画布右键菜单：关闭画布 / 一键开合分线 / 重置视图 */
function bindCanvasMenu() {
  const vp = $('#canvasView');
  const menu = $('#canvasMenu');
  const wrap = document.querySelector('.modal-wrap');
  if (!vp || !menu || !wrap) return;
  if (vp.__ctxBound) {
    // 新节点，旧闭包失效；只重设监听（闭包内只查 DOM，无旧状态）
  }
  vp.__ctxBound = true;
  vp.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    menu.classList.add('on');
    const wr = wrap.getBoundingClientRect();
    const mw = menu.offsetWidth || 170, mh = menu.offsetHeight || 210;
    menu.style.left = Math.max(6, Math.min(e.clientX - wr.left, wr.width - mw - 6)) + 'px';
    menu.style.top = Math.max(6, Math.min(e.clientY - wr.top, wr.height - mh - 6)) + 'px';
  });
  if (!document.__ctxHideBound) {
    document.__ctxHideBound = true;
    document.addEventListener('pointerdown', (e) => {
      const m = $('#canvasMenu');
      if (!m || !m.classList.contains('on')) return;
      if (e.target.closest('#canvasMenu')) return;
      m.classList.remove('on');
    }, true);
  }
  // 手机长按 → 右键菜单
  addLongPress(vp);
}

/** 画布拖动平移（按住空白处拖） */
function bindCanvasPan() {
  const vp = $('#canvasView');
  const canvas = $('#cmpCanvas');
  if (!vp || !canvas || vp.__panned) return;
  vp.__panned = true;
  let dragging = false, sx = 0, sy = 0, startOX = 0, startOY = 0;
  // 平移量已提到模块级（cvOX/cvOY，单位 = 屏幕像素），因为 applyCanvasZoom 也要用
  const setPanTransform = () => { applyCanvasZoom(); };

  cvOX = 0; cvOY = 0;
  setPanTransform();

  // 触摸指针跟踪（单指平移 + 双指缩放）
  const pointers = new Map(); // pointerId → {x, y}
  let pinchStartDist = 0, pinchStartZoom = 1, pinchMidX = 0, pinchMidY = 0;

  vp.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.card-panel, button')) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      // 单指 → 平移
      dragging = true;
      sx = e.clientX; sy = e.clientY;
      startOX = cvOX; startOY = cvOY;
      vp.setPointerCapture(e.pointerId);
      vp.classList.add('grabbing');
    } else if (pointers.size === 2) {
      // 双指 → 缩放（取消平移）
      dragging = false;
      vp.classList.remove('grabbing');
      const pts = [...pointers.values()];
      pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartZoom = zoomFactor;
      pinchMidX = (pts[0].x + pts[1].x) / 2;
      pinchMidY = (pts[0].y + pts[1].y) / 2;
    }
  });

  vp.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size >= 2) {
      // 双指缩放
      const pts = [...pointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (pinchStartDist > 0) {
        const ratio = dist / pinchStartDist;
        zoomFactor = Math.max(0.2, Math.min(5, pinchStartZoom * ratio));
        // 以双指中点为中心缩放
        const before = canvas.getBoundingClientRect();
        const zOld = canvas.__z || 1;
        const ax = (pinchMidX - before.left) / zOld;
        const ay = (pinchMidY - before.top) / zOld;
        zoomFactor = Math.max(0.2, Math.min(5, pinchStartZoom * ratio));
        const z = applyCanvasZoom() || 1;
        const after = canvas.getBoundingClientRect();
        cvOX += pinchMidX - (after.left + ax * z);
        cvOY += pinchMidY - (after.top + ay * z);
        setPanTransform();
        drawLinesSoon();
      }
    } else if (dragging) {
      // 单指平移
      cvOX = startOX + (e.clientX - sx);
      cvOY = startOY + (e.clientY - sy);
      setPanTransform();
    }
  });

  const up = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) {
      pinchStartDist = 0;
    }
    if (pointers.size === 0) {
      if (dragging) {
        dragging = false;
        vp.classList.remove('grabbing');
      }
      try { vp.releasePointerCapture(e.pointerId); } catch (err) { }
    } else if (pointers.size === 1) {
      // 从双指变单指：重置平移起点
      const p = [...pointers.values()][0];
      dragging = true;
      sx = p.x; sy = p.y;
      startOX = cvOX; startOY = cvOY;
    }
  };
  vp.addEventListener('pointerup', up);
  vp.addEventListener('pointercancel', up);

  // 滚轮缩放画布（Ctrl/普通滚轮都缩放；点在可滚动的 desc 上时让它内部滚）
  // 连续滚动只在每帧应用一次，避免事件积压
  let wheelRaf = 0, wheelFactor = 1, wheelX = 0, wheelY = 0;
  const applyWheelZoom = () => {
    wheelRaf = 0;
    const before = canvas.getBoundingClientRect();
    const zOld = canvas.__z || 1;
    const ax = (wheelX - before.left) / zOld;
    const ay = (wheelY - before.top) / zOld;
    zoomFactor = wheelFactor;
    const z = applyCanvasZoom() || 1;
    markScaling();
    // translate 单位就是屏幕像素，直接补差值即可（无需再除 zoom）
    const after = canvas.getBoundingClientRect();
    cvOX += wheelX - (after.left + ax * z);
    cvOY += wheelY - (after.top + ay * z);
    setPanTransform();
    drawLinesSoon();
  };

  vp.addEventListener('wheel', (e) => {
    const scroller = e.target.closest('.desc, .effects');
    if (scroller && scroller.scrollHeight > scroller.clientHeight) {
      const atTop = scroller.scrollTop <= 0;
      const atBot = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
      const upDir = e.deltaY < 0;
      if (!((upDir && atTop) || (!upDir && atBot))) return; // 内部还能滚 → 放行
    }
    e.preventDefault();

    // 按滚轮实际幅度缩放：deltaY=100 一格约 ±23%，比固定 10% 跟手很多
    const step = Math.exp(-e.deltaY * 0.0021);
    const base = wheelRaf ? wheelFactor : zoomFactor;
    wheelFactor = Math.max(ZOOM_MIN / Math.max(fitZoom, .01),
      Math.min(ZOOM_MAX, base * step));
    wheelX = e.clientX;
    wheelY = e.clientY;
    if (!wheelRaf) wheelRaf = requestAnimationFrame(applyWheelZoom);
  }, { passive: false });

  // 只绑定一次；重绘详情后始终刷新当前画布，避免旧弹窗闭包改动新连线。
  vp.__refreshCanvasPan = () => {
    setPanTransform();
  };
  if (!window.__canvasResizeBound) {
    window.__canvasResizeBound = true;
    window.addEventListener('resize', () => {
      if (!$('#overlay')?.classList.contains('open')) return;
      applyCanvasZoom();
      $('#canvasView')?.__refreshCanvasPan?.();
      drawCompareLines();
    });
  }

  const resetCanvasView = () => {
    zoomFactor = 1; cvOX = 0; cvOY = 0;
    applyCanvasZoom();
    drawCompareLines();
  };
  vp.__resetView = resetCanvasView;
  vp.__centerView = () => {
    cvOX = 0; cvOY = 0;
    setPanTransform();
    drawCompareLines();
    toast('◎', '已居中');
  };
  // 把目标元素移到视口中心（平移量就是屏幕像素差）
  vp.__centerOn = (el) => {
    if (!el) return;
    const er = el.getBoundingClientRect();
    const vr = vp.getBoundingClientRect();
    cvOX += (vr.left + vr.width / 2) - (er.left + er.width / 2);
    cvOY += (vr.top + vr.height / 2) - (er.top + er.height / 2);
    setPanTransform();
    drawCompareLines();
  };

  // 双击画布重置缩放
  vp.addEventListener('dblclick', (e) => {
    if (e.target.closest('.card-panel')) return;
    resetCanvasView();
    toast('⤢', '画布已重置');
  });
}

function openById(id) {
  const ri = byId.get(id);
  if (ri == null) return;
  loadBranchPrefs();
  baseCardId = id;
  curCardId = id;
  modalIdx = filtered.findIndex(x => x[I.id] === id);
  compareCards = [];
  brSetOpen = false;
  // 打开时自动铺到二级：原卡效果 → 一级分线 → 一级里首张卡的二级分线。
  // 三级起靠点卡片：点二级的卡，就在它右边继续长出三级。
  expandAllBranches(Math.min(2, autoDepth), true);
  el.overlay.scrollTop = 0;
}

function closeModal() {
  el.overlay.classList.remove('open');
  document.body.style.overflow = '';
  modalIdx = -1;
  curCardId = null;
  baseCardId = null;
  compareCards = [];
  branchTree = [];
  brSetOpen = false;
  modalHistory = [];
  if (dfEffectReturnOnClose) {
    dfEffectReturnOnClose = false;
    // 展开图 overlay 从未关闭（效果画布盖在其上），只需恢复全屏滚动锁定即可
    document.body.style.overflow = 'hidden';
    return;
  }
  if (returnToDeckOnClose) {
    returnToDeckOnClose = false;
    const q = deckPoolQuerySave;
    openDeckEditor(deckReturnId || decks.activeId);
    const elQ = $('#poolQ');
    if (elQ) { elQ.value = q; searchPool(q); }
  }
}

function typeTextOf(t) {
  const parts = [];
  if (t & B.MONSTER) {
    parts.push('怪兽');
    const cats = [
      [B.NORMAL, '通常'], [B.EFFECT, '效果'], [B.RITUAL, '仪式'], [B.FUSION, '融合'],
      [B.SYNCHRO, '同调'], [B.XYZ, '超量'], [B.LINK, '连接'], [B.PENDULUM, '灵摆'],
      [B.TUNER, '调整'], [B.FLIP, '反转'], [B.DUAL, '二重'], [B.SPIRIT, '灵魂'],
      [B.UNION, '同盟'], [B.TOON, '卡通'], [B.SPSUMMON, '特殊召唤'], [B.TOKEN, '衍生物']
    ];
    for (const [b, l] of cats) if (t & b) parts.push(l);
  } else if (t & B.SPELL) {
    parts.push('魔法');
    const sub = t & (B.RITUAL | B.QUICK | B.CONT | B.EQUIP | B.FIELD);
    if (sub & B.RITUAL) parts.push('仪式');
    if (sub & B.QUICK) parts.push('速攻');
    if (sub & B.CONT) parts.push('永续');
    if (sub & B.EQUIP) parts.push('装备');
    if (sub & B.FIELD) parts.push('场地');
    if (!sub) parts.push('通常');
  } else {
    parts.push('陷阱');
    if (t & B.CONT) parts.push('永续');
    else if (t & B.COUNTER) parts.push('反击');
    else parts.push('通常');
  }
  return parts.join('/');
}

/* desc 渲染：转义 + 关键词高亮 + 「系列」可点击 */
function descHTML(desc) {
  if (!desc) return '<span style="color:var(--txt-3)">（无效果文本）</span>';
  const e = esc(desc);
  if (!qTerms.length) {
    return e.replace(/「([^」]{1,40})」/g,
      (_, p1) => `<span class="arc" data-arc="${p1}">「${p1}」</span>`);
  }
  const kw = qTerms.map(escapeRe).join('|');
  const re = new RegExp(`「([^」]{1,40})」|(${kw})`, 'gi');
  return e.replace(re, (m, arc, kwd) => {
    if (arc) return `<span class="arc" data-arc="${arc}">「${arc}」</span>`;
    return `<mark>${kwd}</mark>`;
  });
}

function hlPlain(s, terms) {
  if (!terms.length || !s) return esc(s);
  const kw = terms.map(escapeRe).join('|');
  const re = new RegExp(`(${kw})`, 'gi');
  return esc(s).replace(re, '<mark>$1</mark>');
}

/* ============================================================
   吐司
   ============================================================ */
function toast(icon, msg) {
  const d = document.createElement('div');
  d.className = 'toast';
  d.innerHTML = `<span class="ti">${esc(icon)}</span>${esc(msg)}`;
  el.toasts.appendChild(d);
  setTimeout(() => { d.classList.add('out'); setTimeout(() => d.remove(), 220); }, 1500);
  while (el.toasts.children.length > 4) el.toasts.firstChild.remove();
}

/* ============================================================
   默认条件 / URL 状态
   ============================================================ */
function snapshot() {
  return {
    q: state.q,
    main: state.main,
    mcats: [...state.mcats], scats: [...state.scats], tcats: [...state.tcats],
    attrs: [...state.attrs], races: [...state.races],
    series: [...state.series], cats: [...state.cats], ban: [...state.ban],
    exclude: state.exclude, combine: state.combine,
    lvSet: [...(state.lvSet || [])],
    lvMin: state.lvMin, lvMax: state.lvMax,
    atkMin: state.atkMin, atkMax: state.atkMax,
    defMin: state.defMin, defMax: state.defMax,
    scaleMin: state.scaleMin, scaleMax: state.scaleMax,
    onlyImg: state.onlyImg, sort: state.sort, fields: state.fields, mode: state.mode
  };
}

/* ============================================================
   默认配置：多套 + 命名切换
   ============================================================ */
function loadPresetStore() {
  let st = null;
  try { st = JSON.parse(localStorage.getItem(LS.presets) || 'null'); } catch (e) { }
  if (!st || !Array.isArray(st.list)) {
    st = { activeId: null, list: [] };
    // 旧版单槽默认 → 迁移为一条名为「默认」的配置
    try {
      const old = JSON.parse(localStorage.getItem(LS.preset) || 'null');
      if (old) {
        const id = 'p_' + Math.random().toString(36).slice(2, 8);
        st.list.push({ id, name: '默认', snap: old, savedAt: Date.now() });
        st.activeId = id;
      }
    } catch (e) { }
    savePresetStore(st);
  }
  return st;
}
function savePresetStore(st) {
  try { localStorage.setItem(LS.presets, JSON.stringify(st)); } catch (e) { }
}
function activePreset(st) {
  st = st || loadPresetStore();
  return st.list.find(p => p.id === st.activeId) || null;
}

/** 条件摘要：一行说清这套配置筛什么 */
function presetSummary(p) {
  if (!p) return '无筛选';
  const bits = [
    p.main ? { monster: '怪兽', spell: '魔法', trap: '陷阱' }[p.main] : '',
    p.mcats && p.mcats.length ? `${p.mcats.length} 怪兽类型` : '',
    p.scats && p.scats.length ? `${p.scats.length} 魔法类型` : '',
    p.tcats && p.tcats.length ? `${p.tcats.length} 陷阱类型` : '',
    p.attrs && p.attrs.length ? `${p.attrs.length} 属性` : '',
    p.races && p.races.length ? `${p.races.length} 种族` : '',
    p.series && p.series.length ? `${p.series.length} 字段` : '',
    p.cats && p.cats.length ? `${p.cats.length} 分类` : '',
    p.onlyFav ? '仅收藏' : ''
  ].filter(Boolean);
  return (p.q ? `「${p.q}」` : '') + (bits.length ? bits.join(' · ') : (p.q ? '' : '无筛选'));
}

function saveAsPreset(name) {
  const st = loadPresetStore();
  const nm = (name || '').trim();
  const snap = snapshot();
  let hit = nm ? st.list.find(x => x.name === nm) : null;
  if (hit) { hit.snap = snap; hit.savedAt = Date.now(); }
  else {
    hit = {
      id: 'p_' + Math.random().toString(36).slice(2, 8),
      name: nm || `配置 ${st.list.length + 1}`,
      snap, savedAt: Date.now()
    };
    st.list.push(hit);
  }
  st.activeId = hit.id;
  savePresetStore(st);
  renderPresetPop();
  updateModeBtns();
  return hit;
}

function deletePreset(id) {
  const st = loadPresetStore();
  st.list = st.list.filter(p => p.id !== id);
  if (st.activeId === id) st.activeId = null;
  savePresetStore(st);
  renderPresetPop();
  updateModeBtns();
}

/** 把一套配置写回 state；不传参则用当前激活配置 */
function restorePreset(p) {
  const st = loadPresetStore();
  if (!p) {
    const cur = activePreset(st);
    if (!cur) return;
    p = cur.snap;
  }
  if (!p) return;
  state.main = p.main ?? null;
  state.mcats = new Set(p.mcats || []);
  state.scats = new Set(p.scats || []);
  state.tcats = new Set(p.tcats || []);
  state.attrs = new Set(p.attrs || []);
  state.races = new Set(p.races || []);
  state.series = new Set(p.series || []);
  state.cats = new Set(p.cats || []);
  state.ban = new Set(p.ban || []);
  state.exclude = !!p.exclude;
  state.combine = p.combine || 'and';
  state.lvSet = new Set(p.lvSet || []);
  state.lvMin = p.lvMin ?? null; state.lvMax = p.lvMax ?? null;
  state.atkMin = p.atkMin ?? null; state.atkMax = p.atkMax ?? null;
  state.defMin = p.defMin ?? null; state.defMax = p.defMax ?? null;
  state.scaleMin = p.scaleMin ?? null; state.scaleMax = p.scaleMax ?? null;
  state.onlyImg = !!p.onlyImg;
  state.onlyFav = !!p.onlyFav;
  state.sort = p.sort || 'id-asc';
  if (el.sort) el.sort.value = state.sort;
  state.q = p.q || '';
  if (el.q) {
    el.q.value = state.q;
    el.searchBox.classList.toggle('has-val', !!state.q);
  }
  if (p.fields) state.fields = p.fields;
  if (p.mode) state.mode = p.mode;
  // 同步顶栏的 全部/效果/卡名 与 AND/OR 按钮态
  el.smode.querySelectorAll('[data-field]').forEach(x =>
    x.setAttribute('aria-pressed', x.dataset.field === state.fields));
  el.smode.querySelectorAll('[data-mode]').forEach(x =>
    x.setAttribute('aria-pressed', x.dataset.mode === state.mode));
  if (el.favBtn) el.favBtn.classList.toggle('on', state.onlyFav);
}

/** 应用某一套配置（含 UI 同步 + 重排） */
function applyPresetById(id) {
  const st = loadPresetStore();
  st.activeId = id;
  savePresetStore(st);
  const cur = st.list.find(p => p.id === id);
  if (cur) {
    restorePreset(cur.snap);
    applyPresetToUI();
    syncChips();
    updateActiveChips();
    refresh();
    toast('⚙', '已套用配置：' + cur.name);
  }
  renderPresetPop();
  updateModeBtns();
}

/* ---------------- 顶栏「默认」浮层 ---------------- */
let presetPopOpen = false;

function ensurePresetPop() {
  let pop = $('#presetPop');
  if (pop) return pop;
  pop = document.createElement('div');
  pop.id = 'presetPop';
  pop.className = 'preset-pop';
  document.body.appendChild(pop);
  // 直接绑在浮层上：列表是每次重绘 innerHTML，用委托就不会丢
  pop.addEventListener('click', (e) => {
    // 删除按钮嵌在可点击的 .pp-row[data-preset-apply] 里，必须先判 del
    const del = e.target.closest('[data-preset-del]');
    if (del) { e.stopPropagation(); deletePreset(del.dataset.presetDel); return; }
    const apply = e.target.closest('[data-preset-apply]');
    if (apply) { applyPresetById(apply.dataset.presetApply); togglePresetPop(false); return; }
    const act = e.target.closest('[data-preset-act]');
    if (!act) return;
    const a = act.dataset.presetAct;
    if (a === 'save') {
      const nm = ($('#ppName')?.value || '').trim();
      const hit = saveAsPreset(nm);
      toast('⚙', `已保存配置：${hit.name}`);
      const inp = $('#ppName'); if (inp) inp.value = '';
    } else if (a === 'clearcond') {
      resetAll();
      togglePresetPop(false);
    } else if (a === 'reset') {
      const st = loadPresetStore();
      st.activeId = null;
      savePresetStore(st);
      renderPresetPop();
      updateModeBtns();
      toast('·', '已取消默认配置，下次打开不再自动套用');
    }
  });
  pop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'ppName') {
      e.preventDefault();
      const hit = saveAsPreset(e.target.value);
      e.target.value = '';
      toast('⚙', `已保存配置：${hit.name}`);
    }
  });
  return pop;
}

function renderPresetPop() {
  const pop = ensurePresetPop();
  const st = loadPresetStore();
  const list = st.list.map(p => `<div class="pp-row${p.id === st.activeId ? ' on' : ''}" data-preset-apply="${p.id}">
      <span class="pp-name">${esc(p.name)}</span>
      <span class="pp-sum">${esc(presetSummary(p.snap))}</span>
      <button class="pp-del" data-preset-del="${p.id}" title="删除这套配置">×</button>
    </div>`).join('');
  pop.innerHTML = `<div class="pp-title">默认配置 <span>保存后下次打开自动套用</span></div>
    <div class="pp-save">
      <input class="serch" id="ppName" maxlength="24" placeholder="配置名称，如：陷阱检索 / 高攻龙族">
      <button class="btn mini" data-preset-act="save">保存当前</button>
    </div>
    <div class="pp-list">${list || '<div class="pp-empty">还没有保存的配置</div>'}</div>
    <div class="pp-foot">
      <button class="btn mini" data-preset-act="clearcond">清空当前条件</button>
      <button class="btn mini" data-preset-act="reset">取消默认</button>
    </div>`;
}

function togglePresetPop(force) {
  const pop = ensurePresetPop();
  presetPopOpen = force == null ? !presetPopOpen : !!force;
  if (!presetPopOpen) { pop.classList.remove('on'); return; }
  renderPresetPop();
  pop.classList.add('on');
  const r = el.presetBtn.getBoundingClientRect();
  const w = pop.offsetWidth || 300;
  pop.style.top = Math.round(r.bottom + 8) + 'px';
  pop.style.left = Math.round(Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))) + 'px';
  setTimeout(() => $('#ppName')?.focus(), 30);
}

function bindPresetPop() {
  // 只负责“点外面关闭”；浮层内部的按钮由 ensurePresetPop() 自己委托
  document.addEventListener('click', (e) => {
    const pop = $('#presetPop');
    if (!pop || !pop.classList.contains('on')) return;
    if (e.target.closest('#presetPop') || e.target.closest('#presetBtn')) return;
    togglePresetPop(false);
  });
}

function writeHash() {
  if (suppressHash) return;
  const p = new URLSearchParams();
  if (state.q) p.set('q', state.q);
  if (state.main) p.set('m', state.main);
  if (state.attrs.size) p.set('a', [...state.attrs].join(','));
  if (state.races.size) p.set('r', [...state.races].join(','));
  if (state.series.size) p.set('se', [...state.series].join('|'));
  if (state.cats.size) p.set('ca', [...state.cats].join('|'));
  if (state.ban.size) p.set('bn', [...state.ban].join(','));
  if (state.exclude) p.set('neg', '1');
  if (state.combine !== 'and') p.set('cb', state.combine);
  if (state.mcats.size) p.set('mc', [...state.mcats].join(','));
  if (state.sort !== 'id-asc') p.set('s', state.sort);
  const h = p.toString();
  suppressHash = true;
  history.replaceState(null, '', h ? '#' + h : location.pathname);
  suppressHash = false;
}

let suppressHash = false;

function readHash() {
  const h = location.hash.replace(/^#/, '');
  if (!h) return;
  const p = new URLSearchParams(h);
  if (p.get('q')) {
    state.q = p.get('q');
    el.q.value = state.q;
    el.searchBox.classList.add('has-val');
  }
  if (p.get('m')) state.main = p.get('m');
  if (p.get('a')) state.attrs = new Set(p.get('a').split(',').map(Number));
  if (p.get('r')) state.races = new Set(p.get('r').split(',').map(Number));
  if (p.get('se')) state.series = new Set(p.get('se').split('|'));
  if (p.get('ca')) state.cats = new Set(p.get('ca').split('|'));
  if (p.get('bn')) state.ban = new Set(p.get('bn').split(',').map(Number));
  if (p.get('neg')) state.exclude = true;
  if (p.get('cb')) state.combine = p.get('cb');
  if (p.get('mc')) state.mcats = new Set(p.get('mc').split(',').map(Number));
  if (p.get('s')) { state.sort = p.get('s'); if (el.sort) el.sort.value = state.sort; }
  syncChips();
}

/* ============================================================
   事件
   ============================================================ */
function bindEvents() {
  // 搜索
  el.q.addEventListener('input', () => {
    state.q = el.q.value;
    el.searchBox.classList.toggle('has-val', !!state.q);
    // refreshSoon 自带 110ms 防抖，不需要再按上次值判重
    // （重复的值也要刷新：resetAll / 套用配置会直接改 state，不同步会漏刷新）
    refreshSoon();
  });
  el.q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { refresh(); }
    if (e.key === 'Escape') {
      el.q.value = ''; state.q = '';
      el.searchBox.classList.remove('has-val');
      refresh();
    }
  });
  el.clear.addEventListener('click', () => {
    el.q.value = ''; state.q = '';
    el.searchBox.classList.remove('has-val');
    el.q.focus();
    refresh();
  });

  // 搜索模式 all/any
  el.smode.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.mode) {
      state.mode = b.dataset.mode;
      el.smode.querySelectorAll('[data-mode]').forEach(x =>
        x.setAttribute('aria-pressed', x.dataset.mode === state.mode));
      refresh();
    } else if (b.dataset.field) {
      state.fields = b.dataset.field;
      el.smode.querySelectorAll('[data-field]').forEach(x =>
        x.setAttribute('aria-pressed', x.dataset.field === state.fields));
      refresh();
    }
  });

  // 排序
  el.sort.addEventListener('change', () => { state.sort = el.sort.value; refresh(); });

  // 维度组合 AND / OR
  el.combineBtn.addEventListener('click', () => {
    state.combine = state.combine === 'and' ? 'or' : 'and';
    updateModeBtns();
    if (state.combine === 'or') toast('≷', '维度改为「任一满足」');
    refresh();
  });

  // 排除模式
  el.excludeBtn.addEventListener('click', () => {
    state.exclude = !state.exclude;
    updateModeBtns();
    toast(state.exclude ? '⊘' : '＋',
          state.exclude ? '排除模式：选中项表示「不要」' : '已恢复正常筛选');
    refresh();
  });

  // 滚动
  el.viewport.addEventListener('scroll', onScroll, { passive: true });

  // 尺寸变化
  const ro = new ResizeObserver(() => { layout(); render(); });
  ro.observe(el.viewport);

  // 拖拽：卡片 → 卡组栏
  el.cards.addEventListener('dragstart', (e) => {
    const c = e.target.closest('.card');
    if (!c) return;
    e.dataTransfer.setData('text/plain', c.dataset.id);
    e.dataTransfer.effectAllowed = 'copy';
    c.classList.add('dragging');
  });
  el.cards.addEventListener('dragend', (e) => {
    const c = e.target.closest('.card');
    if (c) c.classList.remove('dragging');
    document.querySelectorAll('.rail-deck.drop-hover')
      .forEach(x => x.classList.remove('drop-hover'));
  });

  // 卡片点击（事件委托）
  el.cards.addEventListener('click', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    const id = Number(card.dataset.id);
    const idx = Number(card.dataset.idx);
    const actEl = e.target.closest('[data-act]');
    const act = actEl ? actEl.dataset.act : null;

    if (act === 'fav') { e.stopPropagation(); toggleFav(id, card); return; }
    // 卡片任意位置（含卡图）都打开详情大弹窗
    e.stopPropagation();
    openModal(idx);
  });

  // 效果画布：空白处连点三次关闭
  let canvasBlankTaps = [];
  document.addEventListener('click', (e) => {
    if (!el.overlay.classList.contains('open')) { canvasBlankTaps = []; return; }
    const vp = e.target.closest('#canvasView');
    if (!vp) { canvasBlankTaps = []; return; }
    const blank = e.target === vp || e.target.id === 'canvasLines'
      || e.target.id === 'cmpCanvas' || e.target.classList?.contains('tree-branches');
    if (!blank) { canvasBlankTaps = []; return; }
    const now = Date.now();
    canvasBlankTaps.push(now);
    canvasBlankTaps = canvasBlankTaps.filter(t => now - t < 800);
    if (canvasBlankTaps.length >= 3) {
      canvasBlankTaps = [];
      closeModal();
      toast('✕', '连点三次，已关闭画布');
    }
  });

  // 弹窗
  el.overlay.addEventListener('click', (e) => {
    if (e.target === el.overlay) { closeModal(); return; }
    const actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    const act = actEl.dataset.act;
    if (act === 'close') closeModal();
    else if (act === 'zoommodal') {
      const id = Number(actEl.dataset.id) || curCardId;
      if (id) openLightbox(imgURL(id));
    }
    else if (act === 'jump') jumpToCard(Number(actEl.dataset.id));
    else if (act === 'branch') {
      toggleBranch(actEl.dataset.parent || '', Number(actEl.dataset.owner), actEl.dataset.key);
    }
    else if (act === 'shownode') {
      const node = findNode(actEl.dataset.key);
      const id = Number(actEl.dataset.id);
      if (!node) return;
      if (node.shown === id) {
        node.shown = null; node.children = []; renderModal();
      } else {
        // 换卡了：上一张卡长出来的下级全部作废，否则它们会挂在旧效果框上
        node.shown = id;
        node.children = [];
        autoGrow(node);
        renderModal();
        queueCenterOn(node.key);
      }
    }
    else if (act === 'hidenode') {
      const node = findNode(actEl.dataset.key);
      if (node) { node.shown = null; node.children = []; }
      renderModal();
    }
    else if (act === 'foldnode') {
      const node = findNode(actEl.dataset.key);
      if (node) { node.collapsed = !node.collapsed; renderModal(); }
    }
    else if (act === 'cutnode') {
      const node = findNode(actEl.dataset.key);
      if (node && node.parent) {
        const list = node.parent.children;
        const i = list.indexOf(node);
        if (i >= 0) list.splice(i, 1);
      } else if (node) {
        const i = branchTree.indexOf(node);
        if (i >= 0) branchTree.splice(i, 1);
      }
      renderModal();
    }
    else if (act === 'brset') { brSetOpen = !brSetOpen; renderModal(); }
    else if (act === 'setdepth') { setAutoDepth(Number(actEl.dataset.d)); }
    else if (act === 'setlvl') { setAutoDepth(Number(actEl.dataset.n)); }
    else if (act === 'expandall') { $('#canvasMenu')?.classList.remove('on'); expandAllBranches(); }
    else if (act === 'clearall') { $('#canvasMenu')?.classList.remove('on'); clearBranches(); }
    else if (act === 'resetview') {
      $('#canvasMenu')?.classList.remove('on');
      $('#canvasView')?.__resetView?.();
      toast('⤢', '视图已重置');
    }
    else if (act === 'centerview') {
      $('#canvasMenu')?.classList.remove('on');
      $('#canvasView')?.__centerView?.();
    }
    else if (act === 'compare') { toggleCompare(Number(actEl.dataset.id)); }
    else if (act === 'rmcompare') {
      const rid = Number(actEl.dataset.id);
      expandedCompare.delete(rid);
      toggleCompare(rid);
    }
    else if (act === 'expandcmp') { expandedCompare.add(Number(actEl.dataset.id)); renderModal(); }
    else if (act === 'collapsecmp') { expandedCompare.delete(Number(actEl.dataset.id)); renderModal(); }
    else if (act === 'adddeck') { showDeckChooser(actEl, Number(actEl.dataset.id) || curCardId); }
    else if (act === 'back') goBackCard();
    else if (act === 'favmodal') {
      const id = Number(actEl.dataset.id);
      toggleFav(id, el.cards.querySelector(`.card[data-id="${id}"]`));
      const on = favorites.has(id);
      actEl.classList.toggle('on', on);
      actEl.textContent = on ? '★ 已收藏' : '☆ 收藏';
    } else if (act === 'copy') {
      const id = Number(actEl.dataset.id) || curCardId;
      const n = ROWS[byId.get(id)][I.name];
      navigator.clipboard?.writeText(n).then(() => toast('✓', '已复制：' + n),
        () => toast('!', '复制失败'));
    } else if (act === 'prev') { modalIdx > 0 && openModal(modalIdx - 1); }
    else if (act === 'next') { modalIdx < filtered.length - 1 && openModal(modalIdx + 1); }
  });

  // 系列点击
  el.overlay.addEventListener('click', (e) => {
    const arc = e.target.closest('.arc');
    if (!arc) return;
    e.stopPropagation();
    const kw = arc.dataset.arc;
    closeModal();
    el.q.value = kw;
    state.q = kw;
    el.searchBox.classList.add('has-val');
    refresh();
    toast('🔍', '搜索系列：' + kw);
  });

  // 大图
  el.lightbox.addEventListener('click', () => el.lightbox.classList.remove('on'));

  // 顶栏「默认」：多套命名配置的浮层
  el.presetBtn.addEventListener('click', () => togglePresetPop());
  bindPresetPop();

  // 收藏按钮（顶栏）
  el.favBtn.addEventListener('click', () => {
    state.onlyFav = !state.onlyFav;
    el.favBtn.classList.toggle('on', state.onlyFav);
    applyPresetToUI();
    refresh();
  });

  // 右侧卡组栏
  bindDeckRail();
  bindDeckEditor();
  bindDeckFlow();
  bindSwitch();
  bindImport();
  renderDeckRail();

  // 侧栏宽度拖拽
  bindResizer();

  // 侧栏开关（窄屏）
  $('#sideToggle')?.addEventListener('click', () => {
    el.side.classList.toggle('open');
    $('.scrim').classList.toggle('on', el.side.classList.contains('open'));
  });

  // 桌面布局切换（手机切换到宽屏布局）
  const dtBtn = $('#desktopToggle');
  if (dtBtn) {
    const restoreDesktop = () => {
      const saved = localStorage.getItem('ygo_desktop_layout');
      if (saved === '1') document.body.classList.add('desktop-layout');
    };
    restoreDesktop();
    dtBtn.addEventListener('click', () => {
      const on = document.body.classList.toggle('desktop-layout');
      localStorage.setItem('ygo_desktop_layout', on ? '1' : '0');
      dtBtn.classList.toggle('active', on);
      setTimeout(() => { zoomFactor = 1; applyCanvasZoom(); }, 50);
    });
    dtBtn.classList.toggle('active', document.body.classList.contains('desktop-layout'));
  }
  $('.scrim')?.addEventListener('click', () => {
    el.side.classList.remove('open');
    $('.scrim').classList.remove('on');
  });

  // 键盘
  document.addEventListener('keydown', (e) => {
    const inInput = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (e.key === '/' && !inInput) { e.preventDefault(); el.q.focus(); el.q.select(); }
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); el.q.focus(); el.q.select(); }
    if (e.key === 'Escape') {
      if (el.overlay.classList.contains('open')) { closeModal(); return; }
      if ($('#deckFlowOverlay')?.classList.contains('open')) {
        const ioBox = $('#dfIoBox');
        if (ioBox && !ioBox.hidden) { ioBox.hidden = true; return; }  // 导入窗口优先关闭，别误触撤销/关画布
        if ($('#dfKwPop') && !$('#dfKwPop').hidden) { closeDfKwPop(); return; }
        if (dfUndoLast()) return;   // 有刚接的线/刚删的线 → 撤销
        closeDeckFlow();            // 没得撤销 → 关闭画布
        return;
      }
      if (el.lightbox.classList.contains('on')) { el.lightbox.classList.remove('on'); return; }
      if ($('#switchOverlay').classList.contains('open')) { $('#switchOverlay').classList.remove('open'); return; }
      if ($('#importOverlay').classList.contains('open')) { closeImport(); return; }
      if ($('#deckOverlay').classList.contains('open')) { closeDeckEditor(); return; }
      if (el.side.classList.contains('open')) {
        el.side.classList.remove('open');
        $('.scrim').classList.remove('on');
      }
    }
    if (!el.overlay.classList.contains('open')) return;
    if (e.key === 'ArrowLeft') navCard(-1);
    if (e.key === 'ArrowRight') navCard(1);
  });
}

/* ============================================================
   卡组展开流程图画布
   ============================================================ */
const DF_KEYWORDS = [
  '特殊召唤', '融合召唤', '同调召唤', '超量召唤', '连接召唤',
  '通常召唤', '反转召唤', '解放', '除外', '破坏', '送去墓地',
  '加入手牌', '抽卡', '检索', '盖放', '反转', '无效', '攻击',
  '效果发动', '控制权', '指示物', '装备', '回到卡组', '回到手牌'
];

// df-kw 关键词选项：召唤/操作词 + 搜索侧完整效果分类（META.cats）
/** 最后一次用户手动设置的标签，自动连线（加卡/连到上一张）沿用它 */
let dfLastKws = ['特殊召唤'];
/** 自动连线的初始标签：沿用最后一次用户设置的标签（返回副本） */
function dfDefaultKws() {
  const kws = (dfLastKws && dfLastKws.length) ? dfLastKws : ['特殊召唤'];
  return kws.slice();
}
/** 一条连线的标签数组（兼容旧数据 ed.kw 单值） */
function edKws(ed) {
  if (Array.isArray(ed.kws) && ed.kws.length) return ed.kws;
  return ed.kw ? [ed.kw] : [];
}
function edSetKw(ed, idx, kw) {
  const arr = edKws(ed).slice();
  if (idx < 0) arr.push(kw); else arr[idx] = kw;
  ed.kws = arr;
  ed.kw = arr[0] || '';
  dfLastKws = arr.slice();   // 记下这次设置，后续自动连线沿用
}
function edDelKw(ed, idx) {
  const arr = edKws(ed).slice();
  arr.splice(idx, 1);
  ed.kws = arr;
  ed.kw = arr[0] || '';
  if (arr.length) dfLastKws = arr.slice();
}
function dfKwOptions() {
  const eff = ((META && META.cats) || []).map(c => Array.isArray(c) ? c[0] : c);
  return [
    { sec: '效果分类', items: eff },
    { sec: '召唤 / 操作', items: DF_KEYWORDS.filter(k => !eff.includes(k)) },
  ];
}
let dfKwPopClose = null;
function openDfKwPop(edgeUid, anchor, kwIndex) {
  const pop = document.getElementById('dfKwPop');
  const ed = dfEdges.find(x => x.uid === edgeUid);
  if (!pop || !ed) return;
  closeDfKwPop();
  const idx = (kwIndex == null || kwIndex === '') ? -1 : Number(kwIndex);
  const kws = edKws(ed);
  const cur = idx >= 0 ? (kws[idx] || '') : '';
  const opts = dfKwOptions();
  const delBar = idx >= 0
    ? `<button class="df-kw-del" id="dfKwDel">✕ 删除此标签</button>` : '';
  pop.innerHTML = delBar +
    `<input class="dfkq" type="text" placeholder="搜索效果分类…" autocomplete="off">` +
    opts.map(g => `<div class="dfk-sec">${esc(g.sec)}</div>` +
      `<div class="dfk-grid">${g.items.map(k =>
        `<button class="dfk-opt${k === cur ? ' on' : ''}" data-kw="${esc(k)}">${esc(k)}</button>`).join('')}</div>`).join('');
  const stage = document.getElementById('dfStage');
  const sr = stage.getBoundingClientRect();
  const ar = anchor.getBoundingClientRect();
  const left = Math.min(Math.max(8, ar.left - sr.left + stage.scrollLeft), stage.scrollWidth - 312);
  pop.style.left = left + 'px';
  pop.style.top = (ar.top + 24 - sr.top + stage.scrollTop) + 'px';
  pop.hidden = false;
  const q = pop.querySelector('.dfkq');
  q.addEventListener('input', () => {
    const t = q.value.trim();
    pop.querySelectorAll('.dfk-grid').forEach(g => {
      const any = t ? [...g.children].some(b => b.dataset.kw.includes(t)) : true;
      g.style.display = (!any) ? 'none' : '';
      if (t) [...g.children].forEach(b => b.style.display = b.dataset.kw.includes(t) ? '' : 'none');
      else [...g.children].forEach(b => b.style.display = '');
    });
  });
  pop.querySelectorAll('.dfk-opt').forEach(o => {
    o.addEventListener('click', (e) => {
      e.stopPropagation();
      edSetKw(ed, idx, o.dataset.kw);
      dfSave();
      closeDfKwPop();
      renderDFCanvas();
    });
  });
  pop.querySelector('#dfKwDel')?.addEventListener('click', (e) => {
    e.stopPropagation();
    edDelKw(ed, idx);
    dfSave();
    closeDfKwPop();
    renderDFCanvas();
  });
  pop.addEventListener('mousedown', (e) => e.stopPropagation());
  dfKwPopClose = () => closeDfKwPop();
  document.addEventListener('mousedown', dfKwPopOutside, true);
  document.addEventListener('keydown', dfKwPopKey, true);
  requestAnimationFrame(() => q.focus());
}
function dfKwPopKey(e) { if (e.key === 'Escape') closeDfKwPop(); }
// 只有点在 pop 外部才关闭；点在选项上不能关（否则选项被 innerHTML 清掉，click 永远不触发）
function dfKwPopOutside(e) {
  const pop = document.getElementById('dfKwPop');
  if (pop && !pop.hidden && pop.contains(e.target)) return;
  closeDfKwPop();
}
function closeDfKwPop() {
  const pop = document.getElementById('dfKwPop');
  if (pop) { pop.hidden = true; pop.innerHTML = ''; }
  document.removeEventListener('mousedown', dfKwPopOutside, true);
  document.removeEventListener('keydown', dfKwPopKey, true);
  dfKwPopClose = null;
}

let dfNodes = [];       // {uid, cardId, name, x, y}
let dfEdges = [];       // {uid, from, to, kw}
let dfLinkFrom = null;
let dfSeq = 1;
let dfDragNode = null, dfDragOX = 0, dfDragOY = 0;
let dfPanState = null;      // 画布平移状态 {id, sx, sy, starts:[{uid,el,x,y}], moved}
let dfPanJustMoved = false; // 刚发生过平移，抑制随之而来的 click（取消连线/三连关闭）
let dfClickMark = { uid: 0, t: 0 }; // 节点双击检测（click 会重建 DOM，靠时间窗判定）
let dfUndoStack = [];               // 连线操作历史（ESC 撤销）

function dfPushUndo(op) {
  dfUndoStack.push(op);
  if (dfUndoStack.length > 60) dfUndoStack.shift();
}

/** 撤销最近一次连线操作（新增/删除/反转），返回是否真的撤销了 */
function dfUndoLast() {
  while (dfUndoStack.length) {
    const op = dfUndoStack.pop();
    if (op.type === 'edge-add') {
      const before = dfEdges.length;
      dfEdges = dfEdges.filter(e => e.uid !== op.uid);
      if (dfEdges.length !== before) {
        dfSave(); renderDFCanvas();
        toast('↩', '已撤销连线');
        return true;
      }
    } else if (op.type === 'edge-del') {
      // 端点还在才恢复
      const alive = dfNodes.some(n => n.uid === op.edge.from) && dfNodes.some(n => n.uid === op.edge.to);
      if (!alive) continue;
      dfEdges.splice(Math.min(op.index, dfEdges.length), 0, op.edge);
      dfSave(); renderDFCanvas();
      toast('↩', '已恢复连线');
      return true;
    } else if (op.type === 'edge-flip') {
      const e = dfEdges.find(x => x.uid === op.uid);
      if (!e) continue;
      const t = e.from; e.from = e.to; e.to = t;
      dfSave(); renderDFCanvas();
      toast('↩', '已撤销方向反转');
      return true;
    }
  }
  return false;
}

/** 撤回按钮可用状态（无撤销点时置灰） */
function dfSyncUndoBtn() {
  const b = $('#dfUndo');
  if (b) b.disabled = dfUndoStack.length === 0;
}

/* ---------------- 备注区 ---------------- */
function dfGetNote() {
  const t = $('#dfNoteText');
  return t ? t.value : null;      // null = 界面不在，别覆盖已有备注
}
function dfSetNote(v) {
  const t = $('#dfNoteText');
  if (t) t.value = v || '';
}
function dfNoteBoxKey() { return 'ygo.deckflow.noteBox'; }
function dfNoteBoxLoad() {
  try { return JSON.parse(localStorage.getItem(dfNoteBoxKey()) || 'null'); } catch (e) { return null; }
}
function dfNoteBoxSave(box) {
  try { localStorage.setItem(dfNoteBoxKey(), JSON.stringify(box)); } catch (e) { }
}
/** 把保存的位置/尺寸应用到备注卡片；未拖动过则保持 CSS 默认（右下） */
function dfNoteApplyBox() {
  const box = $('#dfNote');
  if (!box) return;
  const b = dfNoteBoxLoad();
  if (!b) return;
  if (typeof b.width === 'number') box.style.width = b.width + 'px';
  if (typeof b.height === 'number') box.style.height = b.height + 'px';
  if (typeof b.left === 'number') {
    box.style.left = b.left + 'px';
    box.style.top = b.top + 'px';
    box.style.right = 'auto';
    box.style.bottom = 'auto';
  }
}

function dfBindNote() {
  const t = $('#dfNoteText'), box = $('#dfNote'), btn = $('#dfNoteToggle');
  const head = $('#dfNoteHead'), grip = $('#dfNoteResize'), copyBtn = $('#dfNoteCopy');
  if (!t || !box || t.dataset.bound) { dfNoteApplyBox(); return; }
  t.dataset.bound = '1';

  // ---- 输入自动保存（防抖）----
  let timer = null;
  t.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(dfSave, 400);
  });

  // ---- 折叠 ----
  let collapsed = false;
  try { collapsed = localStorage.getItem('ygo.deckflow.noteCollapsed') === '1'; } catch (e) { }
  const applyCollapse = () => {
    box.classList.toggle('collapsed', collapsed);
    if (btn) btn.textContent = collapsed ? '＋' : '—';
  };
  applyCollapse();
  btn?.addEventListener('click', () => {
    collapsed = !collapsed;
    applyCollapse();
    try { localStorage.setItem('ygo.deckflow.noteCollapsed', collapsed ? '1' : '0'); } catch (e) { }
  });

  // ---- 新增备注框（点 ＋备注 复制出一个独立可编辑框）----
  copyBtn?.addEventListener('click', () => dfAddNote());

  const host = box.parentElement;
  const saveBox = () => dfNoteBoxSave({
    left: parseFloat(box.style.left) || (box.offsetLeft || 0),
    top: parseFloat(box.style.top) || (box.offsetTop || 0),
    width: box.offsetWidth,
    height: box.offsetHeight,
  });

  // ---- 拖动移动 ----
  let drag = null;
  head?.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;   // 点按钮不拖
    const r = box.getBoundingClientRect();
    const h = host.getBoundingClientRect();
    drag = { sx: e.clientX, sy: e.clientY, x: r.left - h.left, y: r.top - h.top };
    try { head.setPointerCapture(e.pointerId); } catch (_) { }
    e.preventDefault();
  });
  head?.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const nx = Math.max(0, Math.min(drag.x + (e.clientX - drag.sx), host.clientWidth - 80));
    const ny = Math.max(0, Math.min(drag.y + (e.clientY - drag.sy), host.clientHeight - 30));
    box.style.right = 'auto';
    box.style.bottom = 'auto';
    box.style.left = nx + 'px';
    box.style.top = ny + 'px';
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    saveBox();
  };
  head?.addEventListener('pointerup', endDrag);
  head?.addEventListener('pointercancel', endDrag);

  // ---- 拖右下角调整大小 ----
  let rs = null;
  grip?.addEventListener('pointerdown', (e) => {
    rs = { sx: e.clientX, sy: e.clientY, w: box.offsetWidth, h: box.offsetHeight };
    try { grip.setPointerCapture(e.pointerId); } catch (_) { }
    e.preventDefault();
    e.stopPropagation();
  });
  grip?.addEventListener('pointermove', (e) => {
    if (!rs) return;
    box.style.width = Math.max(200, rs.w + (e.clientX - rs.sx)) + 'px';
    box.style.height = Math.max(62, rs.h + (e.clientY - rs.sy)) + 'px';
  });
  const endRs = () => {
    if (!rs) return;
    rs = null;
    saveBox();
  };
  grip?.addEventListener('pointerup', endRs);
  grip?.addEventListener('pointercancel', endRs);

  dfNoteApplyBox();
}

/* ---- 多备注框：点「＋备注」复制出一个独立框 ---- */
function dfNoteHost() { return $('#dfNote')?.parentElement; }
function dfExtraNotes() {
  return [...document.querySelectorAll('.df-note[data-extra]')].map(box => {
    const t = box.querySelector('textarea');
    const b = { left: parseFloat(box.style.left) || 0, top: parseFloat(box.style.top) || 0,
      width: box.offsetWidth, height: box.offsetHeight };
    return { text: t ? t.value : '', collapsed: box.classList.contains('collapsed'), box: b };
  });
}
function dfAddNote(srcText) {
  const host = dfNoteHost(), src = $('#dfNote');
  if (!host || !src) return;
  const box = src.cloneNode(true);
  box.removeAttribute('id');
  box.dataset.extra = '1';
  // 清掉克隆带来的重复 id
  box.querySelectorAll('[id]').forEach(e => e.removeAttribute('id'));
  // 位置按已有框数量阶梯错开，避免叠在一起
  const sr = src.getBoundingClientRect(), hr = host.getBoundingClientRect();
  const n = document.querySelectorAll('.df-note[data-extra]').length;
  const off = 64 * (n + 1);
  const dleft = (sr.left - hr.left) - off, dtop = Math.max(20, (sr.top - hr.top) - off);
  box.style.left = dleft + 'px'; box.style.top = dtop + 'px';
  box.style.right = 'auto'; box.style.bottom = 'auto';
  box.classList.remove('collapsed');
  const ta = box.querySelector('textarea');
  if (ta) ta.value = srcText !== undefined ? srcText : (src.querySelector('textarea')?.value || '');
  host.appendChild(box);
  dfBindNoteBox(box);
  dfSave();
  ta?.focus();
}
function dfRebuildExtraNotes(arr) {
  document.querySelectorAll('.df-note[data-extra]').forEach(b => b.remove());
  if (!Array.isArray(arr)) return;
  arr.forEach(d => {
    const box = $('#dfNote')?.cloneNode(true);
    if (!box) return;
    box.removeAttribute('id'); box.dataset.extra = '1';
    box.querySelectorAll('[id]').forEach(e => e.removeAttribute('id'));
    const ta = box.querySelector('textarea'); if (ta) ta.value = d.text || '';
    const b = d.box || {};
    if (typeof b.left === 'number') { box.style.left = b.left + 'px'; box.style.top = b.top + 'px'; box.style.right = 'auto'; box.style.bottom = 'auto'; }
    if (typeof b.width === 'number') box.style.width = b.width + 'px';
    if (typeof b.height === 'number') box.style.height = b.height + 'px';
    box.classList.toggle('collapsed', !!d.collapsed);
    dfNoteHost()?.appendChild(box);
    dfBindNoteBox(box);
  });
}
/** 给单个（额外）备注框绑定：拖动 / 缩放 / 折叠 / 删除 / 自动保存 */
function dfBindNoteBox(box) {
  const head = box.querySelector('.df-note-head');
  const ta = box.querySelector('textarea');
  const toggle = box.querySelector('.df-note-toggle');
  const del = box.querySelector('.df-note-del');
  const grip = box.querySelector('.df-note-resize');
  const collapse = () => {
    box.classList.toggle('collapsed');
    if (toggle) toggle.textContent = box.classList.contains('collapsed') ? '＋' : '—';
  };
  toggle?.addEventListener('click', collapse);
  if (toggle) toggle.textContent = box.classList.contains('collapsed') ? '＋' : '—';
  del?.addEventListener('click', () => { box.remove(); dfSave(); });
  ta?.addEventListener('input', () => { clearTimeout(box._noteTimer); box._noteTimer = setTimeout(dfSave, 400); });
  const host = box.parentElement;
  let drag = null;
  head?.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    const r = box.getBoundingClientRect(), hr = host.getBoundingClientRect();
    drag = { sx: e.clientX, sy: e.clientY, x: r.left - hr.left, y: r.top - hr.top };
    try { head.setPointerCapture(e.pointerId); } catch (_) { }
    e.preventDefault();
  });
  head?.addEventListener('pointermove', e => {
    if (!drag) return;
    box.style.left = Math.max(0, Math.min(drag.x + e.clientX - drag.sx, host.clientWidth - 80)) + 'px';
    box.style.top = Math.max(0, Math.min(drag.y + e.clientY - drag.sy, host.clientHeight - 30)) + 'px';
    box.style.right = 'auto'; box.style.bottom = 'auto';
  });
  const endDrag = () => { if (drag) { drag = null; dfSave(); } };
  head?.addEventListener('pointerup', endDrag);
  head?.addEventListener('pointercancel', endDrag);
  let rs = null;
  grip?.addEventListener('pointerdown', e => {
    rs = { sx: e.clientX, sy: e.clientY, w: box.offsetWidth, h: box.offsetHeight };
    try { grip.setPointerCapture(e.pointerId); } catch (_) { }
    e.preventDefault(); e.stopPropagation();
  });
  grip?.addEventListener('pointermove', e => {
    if (!rs) return;
    box.style.width = Math.max(200, rs.w + e.clientX - rs.sx) + 'px';
    box.style.height = Math.max(62, rs.h + e.clientY - rs.sy) + 'px';
  });
  const endRs = () => { if (rs) { rs = null; dfSave(); } };
  grip?.addEventListener('pointerup', endRs);
  grip?.addEventListener('pointercancel', endRs);
}

let dfZoom = 1;

/** 从卡池右键「加入展开图并连线」：放到上一张卡右侧 230px，自动连线 */
function dfAddFromPool(cardId) {
  if (!cardId) return;
  // 若展开图画布没开，先打开
  if (!$('#deckFlowOverlay')?.classList.contains('open')) openDeckFlow();
  const ri = byId.get(cardId);
  const name = ri != null ? ROWS[ri][I.name] : ('#' + cardId);
  const prev = dfNodes.length ? dfNodes[dfNodes.length - 1] : null;
  const x = prev ? prev.x + 230 : 40;
  const y = prev ? prev.y : 80;
  const node = { uid: dfSeq++, cardId, name, x, y };
  dfNodes.push(node);
  if (prev) {
    const ne = { uid: dfSeq++, from: prev.uid, to: node.uid, kws: dfDefaultKws() };
    dfEdges.push(ne);
    dfPushUndo({ type: 'edge-add', uid: ne.uid });
  }
  dfSave();
  renderDFCanvas();
  toast('🕸', `已加入展开图${prev ? '，并连到「' + prev.name + '」右侧' : ''}`);
}

function dfApplyZoom(factor, mx, my) {
  closeDfKwPop();
  // 直接缩放节点坐标（以 mx/my 为中心），这样滚动区域会跟着变大
  dfNodes.forEach(n => {
    n.x = mx + (n.x - mx) * factor;
    n.y = my + (n.y - my) * factor;
  });
  dfZoom *= factor;
  dfSave();
  renderDFCanvas();
}

let dfDeckId = null;
function dfKey() { return 'ygo.deckflow.v1:' + (dfDeckId || curDeckId || 'none'); }

function dfSave() {
  if (!dfDeckId && !curDeckId) return;
  try {
    const payload = { nodes: dfNodes, edges: dfEdges, seq: dfSeq, zoom: dfZoom };
    const note = dfGetNote();
    if (note != null) payload.note = note;   // 界面不在时不动原 note
    const extra = dfExtraNotes();
    payload.extraNotes = extra;   // 界面在时总是写（删光额外框也要清掉旧数据）
    localStorage.setItem(dfKey(), JSON.stringify(payload));
  } catch (e) { }
}

function dfLoad() {
  dfNodes = []; dfEdges = []; dfLinkFrom = null; dfSeq = 1;
  dfUndoStack = [];
  try {
    const j = JSON.parse(localStorage.getItem(dfKey()) || 'null');
    if (j) {
      dfNodes = Array.isArray(j.nodes) ? j.nodes : [];
      dfEdges = Array.isArray(j.edges) ? j.edges : [];
      dfSeq = j.seq || (Math.max(0, ...dfNodes.map(n => n.uid || 0)) + 1);
      dfZoom = j.zoom || 1;
      dfSetNote(j.note || '');
      dfRebuildExtraNotes(j.extraNotes || []);
    }
  } catch (e) { }
}

/* ---------------- 流程命名配置：保存 / 切换 / 重命名 / 删除 ---------------- */
function dfProfilesKey() { return 'ygo.deckflow.profiles.v1:' + (dfDeckId || curDeckId || 'none'); }
function dfProfilesLoad() {
  try {
    const j = JSON.parse(localStorage.getItem(dfProfilesKey()) || 'null');
    if (j && j.profiles && typeof j.profiles === 'object') return j;
  } catch (e) { }
  return { active: '', profiles: {} };
}
function dfProfilesStore(p) {
  try { localStorage.setItem(dfProfilesKey(), JSON.stringify(p)); } catch (e) { }
}
function dfSnapshot() {
  return JSON.parse(JSON.stringify({
    nodes: dfNodes, edges: dfEdges, seq: dfSeq, zoom: dfZoom, note: dfGetNote(),
    extraNotes: dfExtraNotes(),
  }));
}
function dfApplySnapshot(s) {
  if (!s) return;
  dfNodes = Array.isArray(s.nodes) ? s.nodes : [];
  dfEdges = Array.isArray(s.edges) ? s.edges : [];
  dfSeq = s.seq || (Math.max(0, ...dfNodes.map(n => n.uid || 0)) + 1);
  dfZoom = s.zoom || 1;
  dfLinkFrom = null;
  dfUndoStack = [];
  dfSetNote(s.note || '');
  dfRebuildExtraNotes(s.extraNotes || []);
  renderDFSide();
  renderDFCanvas();
}

/** AI 的多条建议 → 单个备注框里的分段文字（每条带标题，保持可读） */
function dfNotesToText(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  return notes.map((n, i) => {
    const title = String((n && n.title) || `建议 ${i + 1}`).trim();
    const text = String((n && n.text) || '').trim();
    return `【${title}】\n${text}`;
  }).join('\n\n');
}

/** 载入 AI 提交的修正画布：节点 + 连线 + 多条分类备注 */
function dfLoadImprovedCanvas(cv) {
  if (!cv || !Array.isArray(cv.nodes)) return;
  const n = cv.nodes.length, e = (cv.edges || []).length;
  if (dfNodes.length && !confirm(`载入 AI 完善画布会覆盖当前画布（当前 ${dfNodes.length} 张 / ${dfEdges.length} 条线），继续？`)) return;
  const note = dfNotesToText(cv.notes) || (cv.summary ? `【修正说明】\n${cv.summary}` : '');
  dfApplySnapshot({
    nodes: cv.nodes, edges: cv.edges || [],
    seq: Math.max(0, ...cv.nodes.map(x => x.uid || 0)) + 1,
    zoom: 1, note,
  });
  toast('✨', `已载入 AI 完善画布（${n} 张卡 / ${e} 条线 / ${(cv.notes || []).length} 条建议）`);
}

/** 画布导出：下载 JSON 文件 + 复制到剪贴板（可备份 / 跨浏览器分享） */
function dfExportCanvas() {
  if (!dfNodes.length && !dfEdges.length) { toast('i', '画布是空的，没什么可导出'); return; }
  const d = deckById(dfDeckId || curDeckId);
  const payload = {
    app: 'YGOCardSearch', kind: 'deckflow', version: 1,
    deckName: (d && d.name) || '',
    nodes: dfNodes, edges: dfEdges, note: dfGetNote() || '',
    extraNotes: dfExtraNotes(),
    exported: new Date().toISOString(),
  };
  const text = JSON.stringify(payload, null, 2);
  const name = `画布-${((d && d.name) || '未命名').replace(/[\\/:*?"<>|]/g, '_')}.json`;
  try {
    const blob = new Blob([text], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (e) { }
  try { navigator.clipboard?.writeText(text); } catch (e) { }
  toast('⬆', `已导出「${name}」（也已复制到剪贴板）`);
}

/** 画布导入：接受完整导出文件，也接受只含 nodes/edges 的裸结构 */
function dfImportCanvas(text) {
  let j = null;
  try { j = JSON.parse(String(text || '').trim()); }
  catch (e) { return '不是合法 JSON：' + String(e).slice(0, 80); }
  const nodes = j && (j.nodes || (j.canvas && j.canvas.nodes));
  const edges = j && (j.edges || (j.canvas && j.canvas.edges));
  if (!Array.isArray(nodes) || !Array.isArray(edges)) return '缺少 nodes / edges 字段（不是画布导出文件？）';
  if (nodes.some(n => !n || typeof n.cardId === 'undefined')) return '节点数据不完整（每项需要 cardId）';
  dfApplySnapshot({ nodes, edges, note: j.note || '', extraNotes: j.extraNotes || [] });
  dfSave();
  return '';
}

function renderDFProfiles() {
  const sel = $('#dfProfileSel');
  if (!sel) return;
  const p = dfProfilesLoad();
  const names = Object.keys(p.profiles);
  sel.innerHTML = `<option value="">— 自动保存 —</option>` +
    names.map(n => `<option value="${esc(n)}"${n === p.active ? ' selected' : ''}>${esc(n)}</option>`).join('');
  if (!p.active) sel.value = '';
}
function dfProfileSaveAs() {
  const p = dfProfilesLoad();
  const def = p.active || ('流程 ' + (Object.keys(p.profiles).length + 1));
  const name = (prompt('保存为配置名：', def) || '').trim();
  if (!name) return;
  p.profiles[name] = Object.assign(dfSnapshot(), { ts: Date.now() });
  p.active = name;
  dfProfilesStore(p);
  renderDFProfiles();
  toast('💾', `已保存配置「${name}」`);
}
function dfProfileRename() {
  const p = dfProfilesLoad();
  if (!p.active) return toast('i', '请先在左上角下拉里选中一个已保存配置');
  const name = (prompt('重命名为：', p.active) || '').trim();
  if (!name || name === p.active) return;
  if (p.profiles[name] && !confirm(`「${name}」已存在，覆盖？`)) return;
  p.profiles[name] = p.profiles[p.active];
  delete p.profiles[p.active];
  p.active = name;
  dfProfilesStore(p);
  renderDFProfiles();
  toast('✏️', `已改名为「${name}」`);
}
function dfProfileDelete() {
  const p = dfProfilesLoad();
  if (!p.active) return toast('i', '请先在左上角下拉里选中一个已保存配置');
  if (!confirm(`删除配置「${p.active}」？`)) return;
  const gone = p.active;
  delete p.profiles[gone];
  p.active = Object.keys(p.profiles)[0] || '';
  dfProfilesStore(p);
  renderDFProfiles();
  toast('🗑', `已删除「${gone}」`);
}

/* ---------------- 大模型分析面板 ---------------- */
function aiMarkdown(md) {
  const lines = esc(md || '').split('\n');
  let out = '', inUl = false, inOl = false;
  const closeList = () => {
    if (inUl) { out += '</ul>'; inUl = false; }
    if (inOl) { out += '</ol>'; inOl = false; }
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

    // 表格：| a | b |  下一行是 |---|---|
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const next = lines[i + 1] || '';
      const isSep = /^\s*\|?[\s:-]*-[\s:|-]*\|?\s*$/.test(next) && next.includes('-');
      if (isSep) {
        closeList();
        const cells = (s) => s.replace(/^\s*\||\|\s*$/g, '').split('|').map(x => x.trim());
        const head = cells(line);
        out += '<table><thead><tr>' + head.map(c => `<th>${c}</th>`).join('') + '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          const row = cells(lines[i]
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/`([^`]+)`/g, '<code>$1</code>'));
          out += '<tr>' + row.map(c => `<td>${c}</td>`).join('') + '</tr>';
          i++;
        }
        out += '</tbody></table>';
        i--;
        continue;
      }
    }

    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const lv = Math.min(h[1].length + 1, 4);
      out += `<h${lv}>${h[2]}</h${lv}>`;
    } else if (/^[-*]\s+/.test(line)) {
      if (!inUl) { closeList(); out += '<ul>'; inUl = true; }
      out += `<li>${line.replace(/^[-*]\s+/, '')}</li>`;
    } else if (/^\d+\.\s+/.test(line)) {
      if (!inOl) { closeList(); out += '<ol>'; inOl = true; }
      out += `<li>${line.replace(/^\d+\.\s+/, '')}</li>`;
    } else if (/^-{3,}$/.test(line.trim())) {
      closeList(); out += '<hr>';
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList(); out += `<p>${line}</p>`;
    }
  }
  closeList();
  return out;
}

function dfAiOpenPanel() {
  const panel = $('#dfAiPanel');
  if (panel) panel.hidden = false;
  const body = $('#dfAiBody');
  // 空面板时恢复上次结果（换页/重开不丢）
  if (body && !body.dataset.loaded) {
    body.dataset.loaded = '1';
    const saved = dfAiLoadResult();
    if (saved && saved.content) {
      body.innerHTML = aiMarkdown(saved.content) +
        `<div class="df-ai-trace">上次分析：${esc(saved.at || '')}` +
        (saved.trace && saved.trace.length ? ` · 查卡 ${saved.trace.length} 次` : '') +
        ` · 点上方 🔄 重新分析</div>`;
      body.dataset.hasResult = '1';
    }
  }
  return body;
}

function dfAiResultKey() { return 'ygo.dfai.result.v1:' + (dfDeckId || curDeckId || 'none'); }
function dfAiLoadResult() {
  try { return JSON.parse(localStorage.getItem(dfAiResultKey()) || 'null'); } catch (e) { return null; }
}
function dfAiSaveResult(content, trace) {
  try {
    localStorage.setItem(dfAiResultKey(), JSON.stringify({
      content, trace: trace || [],
      at: new Date().toLocaleString('zh-CN', { hour12: false }),
    }));
  } catch (e) { }
}

let dfAiPollTimer = null;
let dfAiTaskId = null;
let dfAiSessionId = null;   // 当前会话（用于继续追问）
let dfSessionBackup = null; // 进入会话前的用户画布，退出会话时恢复

/** 进入会话：第一次进来时备份用户当前画布（连续切会话不覆盖） */
function dfSessionEnter() {
  if (!dfSessionBackup) dfSessionBackup = dfSnapshot();
}

/** 退出会话：把用户自己的画布放回去 */
function dfSessionExit() {
  if (!dfSessionBackup) return;
  const b = dfSessionBackup;
  dfSessionBackup = null;
  dfApplySnapshot(b);
  toast('↩', '已回到你的流程图');
}

/** 会话里自动加载 AI 完善画布（不弹确认），无完善画布则用当时的快照 */
function dfSessionAutoLoad(sess) {
  const improved = Array.isArray(sess.improved_canvas) ? sess.improved_canvas : [];
  if (improved.length && Array.isArray(improved[0].nodes)) {
    const cv = improved[0];
    const note = dfNotesToText(cv.notes) || (cv.summary ? `【修正说明】\n${cv.summary}` : '');
    dfApplySnapshot({
      nodes: cv.nodes, edges: cv.edges || [],
      seq: Math.max(0, ...cv.nodes.map(x => x.uid || 0)) + 1, zoom: 1, note,
    });
    toast('✨', `已自动载入 AI 完善画布（${cv.nodes.length} 张卡 / ${(cv.edges || []).length} 条线）`);
    return;
  }
  const cnv = sess.canvas || {};
  if ((cnv.nodes || []).length) {
    dfApplySnapshot({ nodes: cnv.nodes, edges: cnv.edges || [], note: sess.note || '' });
    toast('📌', '已自动载入会话当时的画布');
  }
}

function dfAiStopPoll() {
  if (dfAiPollTimer) { clearTimeout(dfAiPollTimer); dfAiPollTimer = null; }
}

/** 通用轮询：onProgress(st,sec) / onDone(st) / onError(msg,st) */
function dfAiDoneNotify(ok) {
  if (!document.title.startsWith(ok ? '✅ ' : '❌ ')) {
    const t = document.title;
    document.title = (ok ? '✅ ' : '❌ ') + t;
    setTimeout(() => { if (document.title === (ok ? '✅ ' : '❌ ') + t) document.title = t; }, 12000);
  }
}

function dfAiPollTask(taskId, { onProgress, onDone, onError }) {
  const t0 = Date.now();
  const tick = async () => {
    dfAiPollTimer = null;
    const sec = Math.round((Date.now() - t0) / 1000);
    let st = null;
    try {
      st = await (await fetch('/api/ai/status?id=' + encodeURIComponent(taskId))).json();
    } catch (e) {
      if (sec < 900) { dfAiPollTimer = setTimeout(tick, 2500); return; }
      onError && onError(String(e));
      return;
    }
    if (!st || !st.ok) { onError && onError((st && st.error) || '任务丢失'); return; }
    if (st.status === 'done') { onDone && onDone(st); return; }
    if (st.status === 'error') { onError && onError(st.error || '分析失败', st); return; }
    onProgress && onProgress(st, sec);
    if (sec < 900) dfAiPollTimer = setTimeout(tick, 1500);
    else onError && onError('超时（15 分钟未完成，后端可能仍在跑，看 data/ai.log）');
  };
  dfAiPollTimer = setTimeout(tick, 900);
}

/** 点 🤖：只打开分析面板展示准备界面，真正开跑要点面板里的「▶ 开始分析」 */
function dfAiAnalyze() {
  const body = dfAiOpenPanel();
  if (!body) return;
  dfAiStopPoll();
  body.classList.remove('chat-mode');
  const deckName = $('#dfDeckName')?.textContent || '当前卡组';
  const saved = dfAiLoadResult();
  body.innerHTML = `<div class="df-ai-ready">` +
    `<div class="df-ai-ready-h">🤖 大模型 FTK 分析</div>` +
    `<div class="df-ai-ready-info">${esc(deckName)} · 画布 ${dfNodes.length} 张卡 / ${dfEdges.length} 条线</div>` +
    `<button class="btn df-ai-start" id="dfAiStart">▶ 开始分析</button>` +
    (saved && saved.content
      ? `<div class="df-ai-ready-tip">上次分析：${esc(saved.at || '')}。点「开始分析」会重新跑一次（会消耗模型额度）。</div>`
      : `<div class="df-ai-ready-tip">分析会把当前画布、卡组、备注交给大模型校验，约需几分钟。确认后再点开始。</div>`) +
    `</div>`;
  $('#dfAiStart')?.addEventListener('click', () => dfAiRunAnalysis());
}

/** 真正发起分析（面板「▶ 开始分析」/ 🔄 按钮调这个） */
async function dfAiRunAnalysis() {
  const body = dfAiOpenPanel();
  if (!body) return;
  if (!dfNodes.length) {
    body.innerHTML = `<div class="df-ai-status df-ai-err">画布还没有卡片，先把展开流程搭出来再分析。</div>`;
    return;
  }
  delete body.dataset.hasResult;
  dfAiStopPoll();
  const btn = $('#dfAiBtn');
  if (btn) { btn.disabled = true; btn.textContent = '🤖 分析中…'; }
  const t0 = Date.now();
  body.innerHTML = `<div class="df-ai-status"><span class="df-ai-spin"></span>提交中…</div>`;

  let taskId = null;
  try {
    const d = deckById(dfDeckId || curDeckId);
    const payload = {
      deckName: $('#dfDeckName')?.textContent || '',
      nodes: dfNodes.map(n => ({ uid: n.uid, cardId: n.cardId, name: n.name })),
      edges: dfEdges.map(e => ({ from: e.from, to: e.to, kws: edKws(e), kw: edKws(e)[0] || '' })),
      deck: d ? { main: d.main || {}, extra: d.extra || {}, side: d.side || {} } : {},
      note: dfGetNote() || '',
    };
    const resp = await fetch('/api/ai/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = await resp.json();
    if (!j.ok) throw new Error(j.error || '启动失败');
    taskId = j.taskId;
    dfAiTaskId = taskId;
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '🤖 大模型分析'; }
    body.innerHTML = `<div class="df-ai-status df-ai-err">提交失败：${esc(String(e))}</div>` +
      `<div class="df-ai-trace">排查：① 服务是否还在跑（终端里的 python3 serve.py）` +
      `<br>② 是否刚重启过服务或刷新了页面（重启会让旧页面的连接失效）` +
      `<br>③ 本地服务日志：<code>data/ai.log</code></div>`;
    return;
  }

  dfAiPollTask(taskId, {
    onProgress(st, sec) {
      body.innerHTML = `<div class="df-ai-status"><span class="df-ai-spin"></span>` +
        `分析中… ${sec}s · 已查卡 ${st.tools || 0} 次<br>${esc(st.step || '')}</div>`;
    },
    onDone(st) {
      dfAiDoneNotify(true);
      body.innerHTML = aiMarkdown(st.content || '(模型没有返回内容)');
      dfAiSaveResult(st.content || '', st.trace);
      body.dataset.hasResult = '1';
      if (st.sessionId) dfAiSessionId = st.sessionId;
      // AI 交付的完善画布：把分类备注直接显示，不用载入画布也能看到完整建议
      const cv0 = (st.canvases || [])[0];
      if (cv0 && (cv0.notes || []).length) {
        const notesHtml = cv0.notes.map(n =>
          `<div class="df-ai-note"><b>【${esc(n.title || '建议')}】</b><br>${esc(n.text || '')}</div>`).join('');
        body.innerHTML += `<div class="df-ai-notes"><div class="df-ai-notes-h">✨ AI 修正建议（${cv0.notes.length} 条 · 点下方按钮载入画布）</div>${notesHtml}</div>`;
      }
      const team = (st.team || []).map(t =>
        `${t.agent === 'A' ? '🅰' : t.agent === 'B' ? '🅱' : ''}` +
        `${(t.models || []).join(' + ') || '—'}` +
        `${t.tools ? ` (${t.tools}次)` : ''}${t.ok ? '' : ' ✗'}`).join(' · ');
      const merged = (st.models || []).some(m => String(m).includes('（汇总）'));
      body.innerHTML += `<div class="df-ai-trace">团队：${esc(team || who)}` +
        `${merged ? '（各 agent 走不同渠道并行，结论由汇总模型合并）' : '（单 agent 完成）'}` +
        `</div>`;
      if (st.trace && st.trace.length) {
        const rows = st.trace.map(t => {
          const ag = t.agent ? `[${t.agent}] ` : '';
          if (t.tool === 'verify_combo') {
            const title = (t.args && t.args.setup && t.args.setup.title) || '局面';
            const dmg = (t.damage || []).map(d => `${d.damage}→LP${d.lp_after}`).join(', ');
            return `${ag}⚔ 引擎验证「${esc(title)}」→ ${dmg || (t.verify_ok ? '无伤害' : esc(t.error || '失败'))}`;
          }
          const a = Object.entries(t.args || {}).map(([k, v]) =>
            k === 'id' && /^\d+$/.test(String(v))
              ? `${esc(k)}=<button class="df-trace-card" data-cardid="${esc(v)}">${esc(v)}</button>`
              : `${esc(k)}=${esc(v)}`).join(', ');
          return `${ag}${esc(t.tool)}(${a}) → ${t.count == null ? '?' : t.count} 张`;
        });
        body.innerHTML += `<div class="df-ai-trace">工具记录（${rows.length} 次，用时 ${st.elapsed}s）：` +
          `<br>${rows.join('<br>')}</div>` +
          `<div class="df-ai-trace">📚 已存档为会话，点工具栏 📚 可继续追问</div>`;
        body.querySelectorAll('.df-trace-card').forEach(b => {
          b.addEventListener('click', () => openEffectFromDf(Number(b.dataset.cardid)));
        });
      }
      if (st.canvases && st.canvases.length) {
        body.innerHTML += `<div class="df-cv-bar">` + st.canvases.map((cv, i) =>
          `<button class="btn mini df-cv-load" data-quick-improve="${i}">✨ 载入 AI 完善画布` +
          (st.canvases.length > 1 ? `（${esc(cv.agent || '方案 ' + (i + 1))}）` : '') +
          `（${(cv.nodes || []).length} 张卡 / ${(cv.edges || []).length} 条线 / ${(cv.notes || []).length} 条建议）</button>`).join('') +
          `</div>`;
        body.querySelectorAll('[data-quick-improve]').forEach(b => {
          b.addEventListener('click', () => dfLoadImprovedCanvas(st.canvases[Number(b.dataset.quickImprove)]));
        });
      }
      if (btn) { btn.disabled = false; btn.textContent = '🤖 大模型分析'; }
    },
    onError(msg, st) {
      dfAiDoneNotify(false);
      body.innerHTML = `<div class="df-ai-status df-ai-err">${esc(msg)}</div>` +
        (st && st.trace && st.trace.length ? `<div class="df-ai-trace">已查卡 ${st.trace.length} 次</div>` : '') +
        `<div class="df-ai-trace">详细日志：<code>data/ai.log</code></div>`;
      if (btn) { btn.disabled = false; btn.textContent = '🤖 大模型分析'; }
    },
  });
}

/* ---------------- 分析存档（会话） ---------------- */
async function dfAiShowSessions() {
  const body = dfAiOpenPanel();
  if (!body) return;
  dfAiStopPoll();
  body.classList.remove('chat-mode');
  body.dataset.hasResult = '1';   // 防止点 🤖 又触发新分析
  body.innerHTML = `<div class="df-ai-status"><span class="df-ai-spin"></span>读取存档…</div>`;
  let list = [];
  try {
    const j = await (await fetch('/api/ai/sessions')).json();
    list = (j && j.sessions) || [];
  } catch (e) {
    body.innerHTML = `<div class="df-ai-status df-ai-err">读取失败：${esc(String(e))}</div>`;
    return;
  }
  const paint = (q) => {
    const kw = (q || '').trim().toLowerCase();
    const shown = kw ? list.filter(s =>
      String(s.title || s.deckName || s.id).toLowerCase().includes(kw)) : list;
    const items = shown.map(s => `
      <div class="df-sess-item" data-sid="${esc(s.id)}" role="button">
        <button class="df-sess-del" data-del="${esc(s.id)}" title="删除存档">✕</button>
        <b>${esc(s.title || s.id)}</b>
        <span>${s.turns || 0} 轮 · ${new Date((s.updated || 0) * 1000).toLocaleString('zh-CN', { hour12: false })}</span>
      </div>`).join('');
    const host = document.getElementById('dfSessList');
    if (!host) return;
    host.innerHTML = items || `<div class="df-ai-status">${kw ? '没有匹配的存档' : '还没有存档 —— 点工具栏 🤖 做一次分析就会自动生成'}</div>`;
    host.querySelectorAll('.df-sess-item').forEach(el => {
      el.addEventListener('click', (ev) => {
        if (ev.target.closest('.df-sess-del')) return;
        dfAiOpenSession(el.dataset.sid);
      });
    });
    host.querySelectorAll('.df-sess-del').forEach(b => {
      b.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (!confirm('删除这条分析存档？')) return;
        try {
          await fetch('/api/ai/session/delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: b.dataset.del }),
          });
        } catch (e) { }
        dfAiShowSessions();
      });
    });
  };
  body.innerHTML =
    `<div class="df-ai-status" style="margin-bottom:8px">共 ${list.length} 个分析存档（点进去可继续追问）</div>` +
    `<input id="dfSessQ" class="df-sess-q" placeholder="搜索卡组名 / 标题…">` +
    `<div id="dfSessList"></div>`;
  paint('');
  document.getElementById('dfSessQ')?.addEventListener('input', (e) => paint(e.target.value));
}

async function dfAiOpenSession(sid) {
  const body = dfAiOpenPanel();
  if (!body) return;
  dfAiStopPoll();
  body.dataset.hasResult = '1';
  body.classList.remove('chat-mode');
  body.innerHTML = `<div class="df-ai-status"><span class="df-ai-spin"></span>加载会话…</div>`;
  let sess = null;
  try {
    const j = await (await fetch('/api/ai/sessions?id=' + encodeURIComponent(sid))).json();
    if (!j.ok) throw new Error(j.error || '加载失败');
    sess = j.session;
  } catch (e) {
    body.innerHTML = `<div class="df-ai-status df-ai-err">${esc(String(e))}</div>`;
    return;
  }
  dfAiSessionId = sid;
  dfSessionEnter();          // 备份用户当前画布，退出时恢复
  dfAiRenderChat(body, sess);
  dfSessionAutoLoad(sess);   // 自动载入该会话的 AI 完善画布
}

function dfAiRenderChat(body, sess) {
  body.classList.add('chat-mode');
  const msgs = sess.messages || [];
  const cnv = sess.canvas || {};
  const improved = Array.isArray(sess.improved_canvas) ? sess.improved_canvas : [];
  const canLoad = (cnv.nodes || []).length > 0;
  const html = msgs.map((m, i) => {
    if (m.kind === 'context') {
      return `<div class="df-msg user">
        <div class="df-msg-h">📎 画布上下文</div>
        <button class="df-ctx-toggle" data-ctx="${i}">展开查看原始上下文（${(m.content || '').length} 字）</button>
        <div class="df-msg-body" id="dfCtx${i}" hidden>` +
        `<pre style="white-space:pre-wrap;margin:0;font-size:9px">${esc(m.content || '')}</pre></div>
      </div>`;
    }
    const isUser = m.role === 'user';
    return `<div class="df-msg ${isUser ? 'user' : 'ai'}">
      <div class="df-msg-h">${isUser ? '🙋 你' : '🤖 分析'}</div>
      <div class="df-msg-body">${isUser ? esc(m.content || '') : aiMarkdown(m.content || '')}</div>
    </div>`;
  }).join('');

  const impBtns = improved.map((cv, i) =>
    `<button class="btn mini df-cv-load" data-improve="${i}">✨ 载入 AI 完善画布` +
    (improved.length > 1 ? `（${esc(cv.agent || '方案 ' + (i + 1))}）` : '') +
    `（${(cv.nodes || []).length} 张卡 / ${(cv.edges || []).length} 条线 / ${(cv.notes || []).length} 条建议）</button>`).join('');
  body.innerHTML = `<div class="df-chat-bar"><button class="btn mini" id="dfSessExit">↩ 退出会话（回到我的画布）</button>${canLoad
    ? `<button class="btn mini" id="dfLoadCanvas">📌 载入当时的画布（${(cnv.nodes || []).length} 张卡 / ${(cnv.edges || []).length} 条线）</button>`
    : '<span class="df-ai-status">此存档没有画布快照</span>'}${impBtns}</div>` +
    `<div class="df-chat-msgs" id="dfChatMsgs">${html}</div>
    <div class="df-chat-input">
      <textarea id="dfChatText" placeholder="就这次分析继续追问，例如：那张卡能不能换成 X？"></textarea>
      <button id="dfChatSend">发送</button>
    </div>`;

  body.querySelector('#dfSessExit')?.addEventListener('click', () => {
    dfSessionExit();
    dfAiSessionId = null;
    dfAiShowSessions();
  });
  body.querySelector('#dfLoadCanvas')?.addEventListener('click', () => {
    if (!dfNodes.length || confirm('载入会覆盖当前画布（当前 ' + dfNodes.length + ' 张 / ' + dfEdges.length + ' 条线），继续？')) {
      dfApplySnapshot({ nodes: cnv.nodes || [], edges: cnv.edges || [], note: sess.note || '' });
      toast('📌', `已载入当时的画布（${(cnv.nodes || []).length} 张卡）`);
    }
  });
  body.querySelectorAll('[data-improve]').forEach(b => {
    b.addEventListener('click', () => dfLoadImprovedCanvas(improved[Number(b.dataset.improve)]));
  });

  body.querySelectorAll('[data-ctx]').forEach(b => {
    b.addEventListener('click', () => {
      const t = body.querySelector('#dfCtx' + b.dataset.ctx);
      if (t) t.hidden = !t.hidden;
    });
  });

  const box = body.querySelector('#dfChatMsgs');
  if (box) box.scrollTop = box.scrollHeight;

  const ta = body.querySelector('#dfChatText');
  const send = () => {
    const text = (ta.value || '').trim();
    if (!text) return;
    ta.value = '';
    dfAiSendFollow(sess.id, text);
  };
  body.querySelector('#dfChatSend')?.addEventListener('click', send);
  ta?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  ta?.focus();
}

async function dfAiSendFollow(sid, text) {
  const msgs = $('#dfChatMsgs');
  const sendBtn = $('#dfChatSend');
  if (!msgs) return;
  if (sendBtn) sendBtn.disabled = true;

  const addMsg = (cls, head, inner, id) => {
    const d = document.createElement('div');
    d.className = 'df-msg ' + cls;
    if (id) d.id = id;
    d.innerHTML = `<div class="df-msg-h">${head}</div><div class="df-msg-body">${inner}</div>`;
    msgs.appendChild(d);
    msgs.scrollTop = msgs.scrollHeight;
    return d;
  };

  addMsg('user', '🙋 你', esc(text));
  const pending = addMsg('ai', '🤖 分析', '<span class="df-ai-spin"></span>思考中…', 'dfChatPending');

  let taskId = null;
  try {
    const resp = await fetch('/api/ai/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, text }),
    });
    const j = await resp.json();
    if (!j.ok) throw new Error(j.error || '启动失败');
    taskId = j.taskId;
  } catch (e) {
    if (pending) pending.remove();
    addMsg('ai', '⚠️ 失败', `<span class="df-ai-err">${esc(String(e))}</span>`);
    if (sendBtn) sendBtn.disabled = false;
    return;
  }

  dfAiPollTask(taskId, {
    onProgress(st, sec) {
      const p = $('#dfChatPending');
      if (p) {
        const b = p.querySelector('.df-msg-body');
        if (b) b.innerHTML = `<span class="df-ai-spin"></span>${sec}s · 已查卡 ${st.tools || 0} 次 ${esc(st.step || '')}`;
      }
    },
    onDone(st) {
      dfAiDoneNotify(true);
      const p = $('#dfChatPending');
      if (p) {
        p.removeAttribute('id');
        const b = p.querySelector('.df-msg-body');
        if (b) b.innerHTML = aiMarkdown(st.content || '(无内容)');
      }
      if (sendBtn) sendBtn.disabled = false;
      if (msgs) msgs.scrollTop = msgs.scrollHeight;
    },
    onError(msg) {
      dfAiDoneNotify(false);
      const p = $('#dfChatPending');
      if (p) {
        p.removeAttribute('id');
        const b = p.querySelector('.df-msg-body');
        if (b) b.innerHTML = `<span class="df-ai-err">${esc(msg)}</span>`;
      }
      if (sendBtn) sendBtn.disabled = false;
    },
  });
}

async function dfAiConfigUI() {
  const body = dfAiOpenPanel();
  if (!body) return;
  body.innerHTML = `<div class="df-ai-status"><span class="df-ai-spin"></span>读取配置…</div>`;
  let cfg = {};
  try { cfg = await (await fetch('/api/ai/config')).json(); } catch (e) { }
  const fbLines = (cfg.fallbacks || []).map(f =>
    [f.name || '', f.base_url || '', f.model || '', ''].join(' | ')).join('\n');
  body.innerHTML = `
    <h2>模型接口配置</h2>
    <p class="df-ai-status">OpenAI 兼容接口，配置存在服务端（api_key 不写入浏览器）。当前可用模型池：
      <b>${esc((cfg.pool || []).join(' → ') || '（空）')}</b></p>
    <h3>主模型</h3>
    <p><label>base_url<br><input id="acBase" placeholder="https://api.openai.com/v1" value="${esc(cfg.base_url || '')}"></label></p>
    <p><label>model<br><input id="acModel" placeholder="gpt-4o-mini" value="${esc(cfg.model || '')}"></label></p>
    <p><label>api_key<br><input id="acKey" type="password" placeholder="${cfg.has_key ? '已保存，留空则不修改' : 'sk-...'}"></label></p>
    <h3>备用模型（故障自动接续 · 每行一个渠道）</h3>
    <p><textarea id="acFb" rows="4" spellcheck="false" placeholder="Magpie-DeepSeek | http://127.0.0.1:3425/v1 | auto/deepseek-v4.1-flash | key（可留空）
Magpie-Kimi | http://127.0.0.1:3425/v1 | auto/kimi-k3 | key">${esc(fbLines)}</textarea></label></p>
    <p class="df-ai-status">格式：<code>名称 | base_url | model | api_key</code>（api_key 留空 = 沿用该行已保存的 key，或继承主模型 key）</p>
    <p><label><input id="acTeam" type="checkbox" ${cfg.team === false ? '' : 'checked'}> <b>多模型团队协作</b>（两个 agent 各自走不同渠道并行分析，再由第三个模型汇总；至少需 2 个模型）</label></p>
    <p><label>分析模式<br><select id="acMode">
      <option value="fast">快速（1 个 agent · 3 轮 · 3 分钟预算）</option>
      <option value="std">标准（团队 · 8 轮）</option>
      <option value="deep">深入（团队 · 12 轮 · 不限预算）</option>
      <option value="custom">自定义（自己填下面的数字）</option>
    </select></label></p>
    <p><label>max_rounds（工具调用轮数上限）<br><input id="acRounds" type="number" min="1" max="20" value="${esc(String(cfg.max_rounds || 8))}"></label></p>
    <p><label>单次请求超时（秒，超时即换下一个模型）<br><input id="acTimeout" type="number" min="20" max="600" value="${esc(String(cfg.timeout || 120))}"></label></p>
    <p><label>并行 agent 最长等待（秒，超过就先拿已有的去汇总）<br><input id="acAgentWait" type="number" min="60" max="1800" value="${esc(String(cfg.agent_wait || 420))}"></label></p>
    <p><label>单 agent 时间预算（秒，0 = 不限；到点就提前收尾出结论）<br><input id="acBudget" type="number" min="0" max="3600" value="${esc(String(cfg.budget_sec || 0))}"></label></p>
    <p><button class="btn mini" id="acSave">保存配置</button></p>
    <div id="acMsg" class="df-ai-status"></div>`;
  // 分析模式预设 ↔ 具体数字联动
  const MODES = {
    fast: { team: false, max_rounds: 3, budget_sec: 180, agent_wait: 180 },
    std: { team: true, max_rounds: 8, budget_sec: 0, agent_wait: 600 },
    deep: { team: true, max_rounds: 12, budget_sec: 0, agent_wait: 900 },
  };
  const applyMode = (name) => {
    const p = MODES[name];
    if (!p) return;
    if ($('#acTeam')) $('#acTeam').checked = p.team;
    if ($('#acRounds')) $('#acRounds').value = p.max_rounds;
    if ($('#acBudget')) $('#acBudget').value = p.budget_sec;
    if ($('#acAgentWait')) $('#acAgentWait').value = p.agent_wait;
  };
  const detectMode = () => {
    for (const [k, p] of Object.entries(MODES)) {
      if (!!$('#acTeam')?.checked === p.team &&
        Number($('#acRounds')?.value) === p.max_rounds &&
        Number($('#acBudget')?.value) === p.budget_sec &&
        Number($('#acAgentWait')?.value) === p.agent_wait) return k;
    }
    return 'custom';
  };
  $('#acMode') && ($('#acMode').value = detectMode());
  $('#acMode')?.addEventListener('change', (e) => applyMode(e.target.value));

  $('#acSave')?.addEventListener('click', async () => {
    const msg = $('#acMsg');
    if (msg) msg.textContent = '保存中…';
    const fallbacks = ($('#acFb')?.value || '').split('\n').map(s => s.trim()).filter(Boolean).map(line => {
      const p = line.split('|').map(x => x.trim());
      return { name: p[0] || '', base_url: p[1] || '', model: p[2] || '', api_key: p[3] || '' };
    });
    const payload = {
      base_url: ($('#acBase')?.value || '').trim(),
      model: ($('#acModel')?.value || '').trim(),
      api_key: ($('#acKey')?.value || '').trim(),
      max_rounds: Number($('#acRounds')?.value) || 8,
      timeout: Number($('#acTimeout')?.value) || 120,
      agent_wait: Number($('#acAgentWait')?.value) || 420,
      budget_sec: Number($('#acBudget')?.value) || 0,
      team: !!$('#acTeam')?.checked,
      fallbacks,
    };
    try {
      const r = await (await fetch('/api/ai/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })).json();
      if (msg) {
        msg.innerHTML = r.ok
          ? `<span style="color:#9bd6a5">已保存 · 模型池 ${r.pool || 0} 个${r.configured ? '' : '（还缺 base_url 或 api_key）'}</span>`
          : `<span class="df-ai-err">保存失败</span>`;
      }
    } catch (e) {
      if (msg) msg.innerHTML = `<span class="df-ai-err">${esc(String(e))}</span>`;
    }
  });
}

/** 打开卡组展开图 */
function openDeckFlow(deckId) {
  const d = deckById(deckId || curDeckId);
  if (!d) return;
  dfDeckId = d.id;
  $('#dfDeckName').textContent = d.name;
  $('#deckFlowOverlay').classList.add('open');
  document.body.style.overflow = 'hidden';
  dfZoom = 1;
  dfLoad();
  renderDFSide();
  renderDFCanvas();
  renderDFProfiles();
  dfBindNote();
  // AI 面板跟着卡组走：清空并恢复该卡组上次的结果
  const aiBody = $('#dfAiBody');
  if (aiBody) {
    aiBody.innerHTML = '';
    delete aiBody.dataset.loaded;
    if (!$('#dfAiPanel')?.hidden) dfAiOpenPanel();
  }
}

function closeDeckFlow() {
  $('#deckFlowOverlay').classList.remove('open');
  document.body.style.overflow = '';
  dfLinkFrom = null;
  dfAiStopPoll();
  dfSessionExit();
}

/** 左侧：卡组所有卡（可拖） */
function renderDFSide() {
  const d = deckById(dfDeckId || curDeckId);
  if (!d) return;
  const groups = [
    { key: 'main', label: '主卡组', ids: Object.keys(d.main || {}).map(Number) },
    { key: 'extra', label: '额外卡组', ids: Object.keys(d.extra || {}).map(Number) },
    { key: 'side', label: '副卡组', ids: Object.keys(d.side || {}).map(Number) },
  ];

  $('#dfSide').innerHTML = groups.filter(g => g.ids.length).map(g => `
    <div class="df-grp">
      <h4>${g.label} <span>${g.ids.length} 种</span></h4>
      <div class="df-card-list">
        ${g.ids.map(id => {
          const ri = byId.get(id);
          const name = ri != null ? ROWS[ri][I.name] : ('#' + id);
          const n = (d[g.key] || {})[id] || 1;
          return `<div class="df-side-card" draggable="true" data-id="${id}" data-name="${esc(name)}">
            <img src="${imgURL(id)}" alt="" loading="lazy" onerror="this.remove()">
            <b title="${esc(name)}">${esc(name)}</b>
            ${n > 1 ? `<span class="df-n">×${n}</span>` : ''}
          </div>`;
        }).join('')}
      </div>
    </div>`).join('') || '<div class="df-empty">卡组是空的</div>';

  $('#dfSide').querySelectorAll('.df-side-card').forEach(n => {
    n.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', n.dataset.id + '|' + n.dataset.name);
      e.dataTransfer.effectAllowed = 'copy';
      n.classList.add('dragging');
    });
    n.addEventListener('dragend', () => n.classList.remove('dragging'));
    // 双击左侧卡片 → 直接加入画布并连到上一张
    n.addEventListener('dblclick', () => {
      dfAddFromPool(Number(n.dataset.id));
    });
  });
}

/** 右侧画布：节点 */
function renderDFCanvas() {
  // 容器尺寸跟着节点走，保证 zoom 放大后能滚动看到右侧内容
  const maxX = Math.max(400, ...dfNodes.map(n => n.x + 200));
  const maxY = Math.max(300, ...dfNodes.map(n => n.y + 320));
  const nodesBox = $('#dfNodes'), linesBox = $('#dfLines');
  if (nodesBox) { nodesBox.style.width = maxX + 'px'; nodesBox.style.height = maxY + 'px'; }
  if (linesBox) { linesBox.setAttribute('width', maxX); linesBox.setAttribute('height', maxY); }

  $('#dfNodes').innerHTML = dfNodes.map(n => `
    <div class="df-node${dfLinkFrom === n.uid ? ' linking' : ''}" data-uid="${n.uid}"
         style="left:${n.x}px;top:${n.y}px" title="拖动移动 · 点击连线 · 双击看效果">
      <div class="df-node-h">
        <b>${esc(n.name)}</b>
        <button class="df-node-del" data-del="${n.uid}" title="删除">✕</button>
      </div>
      <img src="${imgURL(n.cardId)}" alt="" loading="lazy" onerror="this.remove()">
    </div>`).join('');
  $('#dfNodes').querySelectorAll('.df-node').forEach(n => {
    const uid = Number(n.dataset.uid);
    n.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.df-node-del')) return;
      e.preventDefault();
      dfDragNode = uid;
      dfDragOX = e.clientX - dfNodes.find(x => x.uid === uid).x;
      dfDragOY = e.clientY - dfNodes.find(x => x.uid === uid).y;
      n.setPointerCapture(e.pointerId);
    });
    n.addEventListener('pointermove', (e) => {
      if (dfDragNode !== uid) return;
      const node = dfNodes.find(x => x.uid === uid);
      if (!node) return;
      let nx = e.clientX - dfDragOX;
      let ny = e.clientY - dfDragOY;

      // 对齐吸附：与其他节点的 left / top 相差 < 8px 时吸附，并显示辅助虚线
      const SNAP = 8;
      let snapX = null, snapY = null;
      for (const o of dfNodes) {
        if (o.uid === uid) continue;
        if (Math.abs(nx - o.x) < SNAP) { nx = o.x; snapX = o.x; }
        if (Math.abs(ny - o.y) < SNAP) { ny = o.y; snapY = o.y; }
      }
      // 最小间距：两卡中心距 >= 节点半宽(60)*2 + 标注半宽(42)*2 = 204，
      // 让标注刚好完整落在两卡之间的空隙里
      const MIN = 206;
      for (const o of dfNodes) {
        if (o.uid === uid) continue;
        const cx = nx + 60, cy = ny + 40;         // 当前节点中心
        const ox = o.x + 60, oy = o.y + 40;       // 其他节点中心
        let dx = cx - ox, dy = cy - oy;
        let dist = Math.hypot(dx, dy);
        if (dist < MIN) {
          if (dist < 0.001) { dx = 1; dy = 0; dist = 1; }
          const k = MIN / dist;
          nx = ox + dx * k - 60;
          ny = oy + dy * k - 40;
          snapX = snapY = null;   // 被推开时取消吸附辅助线
        }
      }

      node.x = nx;
      node.y = ny;
      n.style.left = nx + 'px';
      n.style.top = ny + 'px';

      const gv = $('#dfGuideV'), gh = $('#dfGuideH');
      if (gv) {
        if (snapX != null) {
          gv.style.display = 'block';
          gv.style.left = (snapX + 60) + 'px';
        } else gv.style.display = 'none';
      }
      if (gh) {
        if (snapY != null) {
          gh.style.display = 'block';
          gh.style.top = (snapY + 40) + 'px';
        } else gh.style.display = 'none';
      }
      drawDFLines();
    });
    const up = () => {
      if (dfDragNode === uid) {
        dfDragNode = null;
        const gv = $('#dfGuideV'), gh = $('#dfGuideH');
        if (gv) gv.style.display = 'none';
        if (gh) gh.style.display = 'none';
        dfSave();
      }
    };
    n.addEventListener('pointerup', up);
    n.addEventListener('pointercancel', up);
    // 右键节点 → 弹出菜单（连线 / 复制 / 删除）
    n.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const menu = $('#dfCtx');
      if (!menu) return;
      menu.dataset.uid = String(uid);
      menu.style.display = 'block';
      menu.style.left = Math.min(e.clientX, window.innerWidth - 170) + 'px';
      menu.style.top = Math.min(e.clientY, window.innerHeight - 120) + 'px';
    });
    // 双击通过 click 里程检测：click 会 renderDFCanvas() 重建 DOM，
    // 原生 dblclick 事件根本等不到（第二个 click 后原节点已被销毁）。
    n.addEventListener('click', (e) => {
      if (e.target.closest('.df-node-del')) return;
      // 用事件物理时间（e.timeStamp），不用 Date.now()：click 里的 renderDFCanvas
      // 建 DOM 要 ~300ms，用 Date.now() 会把两次点击的实际间隔拉长
      const now = e.timeStamp || Date.now();
      const isDouble = dfClickMark.uid === uid && now - dfClickMark.t < 500;
      dfClickMark = isDouble ? { uid: 0, t: 0 } : { uid, t: now };
      if (isDouble) {
        dfLinkFrom = null;
        const nd = dfNodes.find(x => x.uid === uid);
        renderDFCanvas();
        openEffectFromDf(nd ? nd.cardId : null);
        return;
      }
      // 连线：第一次点设为起点，第二次点创建边
      if (dfLinkFrom == null) {
        dfLinkFrom = uid;
      } else if (dfLinkFrom === uid) {
        dfLinkFrom = null;
      } else {
        // 两张卡之间只允许一条线（不限方向）
        const exists = dfEdges.find(ed =>
          (ed.from === dfLinkFrom && ed.to === uid) || (ed.from === uid && ed.to === dfLinkFrom));
        if (!exists) {
          const ne = { uid: dfSeq++, from: dfLinkFrom, to: uid, kws: dfDefaultKws() };
          dfEdges.push(ne);
          dfPushUndo({ type: 'edge-add', uid: ne.uid });
          dfLinkFrom = null;
          dfSave();
        } else {
          dfLinkFrom = null;
        }
      }
      renderDFCanvas();
    });
  });

  $('#dfNodes').querySelectorAll('.df-node-del').forEach(b => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const uid = Number(b.dataset.del);
      dfNodes = dfNodes.filter(n => n.uid !== uid);
      dfEdges = dfEdges.filter(ed => ed.from !== uid && ed.to !== uid);
      dfUndoStack = [];   // 节点没了，旧撤销点失效
      if (dfLinkFrom === uid) dfLinkFrom = null;
      dfSave();
      renderDFCanvas();
    });
  });

  drawDFLines();
  const foot = $('#dfFoot');
  if (foot) {
    foot.innerHTML = `<span>节点 <b>${dfNodes.length}</b></span>
      <span>连线 <b>${dfEdges.length}</b></span>
      ${dfLinkFrom != null ? '<span style="color:#65d4c7">● 已选起点，点另一个节点完成连线（点空白取消）</span>' : '<span>提示：拖空白平移 · 拖卡片移动节点 · 点A再点B连线 · 滚轮缩放 · 双击空白重置 · 三击空白关闭</span>'}`;
  }
  dfSyncUndoBtn();
}

/** 连线 + 中间关键词标签 */
const DF_LINE_PALETTE = ['#65d4c7', '#e6a75e', '#c792ea', '#7fb0f5', '#9bd66e', '#f2849e', '#5fd0e8', '#e8d06a'];

/** 按分支链路染色：同一条链同色，一个节点分出多条线时每条分支换新色 */
/** 分支链路染色：同一条链同色，分叉处换色。
 *  节点链色 = 该节点 uid 最大入边（最近手动连接意图）的颜色；根节点用主色。
 *  出边按 uid 排序：第一条继承节点链色（主延续），其余各为新分支（固定新色）。
 *  这样新加入的卡（手动连的边 uid 最大）会正确接管该节点颜色，不受 DFS 先到的自动连边影响。
 */
function dfEdgeColors() {
  const P = DF_LINE_PALETTE;
  const outMap = new Map(), inMap = new Map();
  for (const ed of dfEdges) {
    if (!outMap.has(ed.from)) outMap.set(ed.from, []);
    outMap.get(ed.from).push(ed);
    if (!inMap.has(ed.to)) inMap.set(ed.to, []);
    inMap.get(ed.to).push(ed);
  }
  // 非根节点的定义入边 = uid 最大（最近意图）的那条
  const defIn = new Map();
  for (const [nid, ineds] of inMap) {
    let m = ineds[0];
    for (const e of ineds) if (e.uid > m.uid) m = e;
    defIn.set(nid, m);
  }
  const roots = dfNodes.filter(n => !inMap.has(n.uid)).sort((a, b) => a.uid - b.uid);
  // 新分支边（某节点出边按 uid 排序后 idx>0）按 uid 升序固定分配新色
  const branchEdges = [];
  for (const n of dfNodes) {
    const outs = (outMap.get(n.uid) || []).slice().sort((a, b) => a.uid - b.uid);
    for (let i = 1; i < outs.length; i++) branchEdges.push(outs[i]);
  }
  branchEdges.sort((a, b) => a.uid - b.uid);
  const branchColor = new Map();
  // 分支色从固定段分配，不依赖 roots.length——否则新增连线改变根数量时已有线颜色会整体跳变。
  // 根色占用前段 P[0..]，分支从 P[4] 起，二者基本不撞色。
  let ci = 4;
  for (const e of branchEdges) branchColor.set(e.uid, P[ci++ % P.length]);

  // 节点链色（迭代固定点）
  const nodeChain = new Map();
  roots.forEach((r, i) => nodeChain.set(r.uid, P[i % P.length]));
  const edgeColorOf = (ed) => branchColor.has(ed.uid) ? branchColor.get(ed.uid)
    : (nodeChain.has(ed.from) ? nodeChain.get(ed.from) : P[0]);
  for (let iter = 0; iter < dfEdges.length + 2; iter++) {
    let changed = false;
    for (const [nid, de] of defIn) {
      const c = edgeColorOf(de);
      if (nodeChain.get(nid) !== c) { nodeChain.set(nid, c); changed = true; }
    }
    if (!changed) break;
  }
  const map = new Map();
  for (const ed of dfEdges) map.set(ed.uid, edgeColorOf(ed));
  return map;
}

function drawDFLines() {
  const svg = $('#dfLines');
  if (!svg) return;
  const colors = dfEdgeColors();
  const defs = '<defs>' + DF_LINE_PALETTE.map(c =>
    `<marker id="dfArrow_${c.slice(1)}" viewBox="0 0 10 10" refX="9" refY="5"
      markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="${c}"/>
    </marker>`).join('') + '</defs>';
  let html = '';
  for (const ed of dfEdges) {
    const a = dfNodes.find(n => n.uid === ed.from);
    const b = dfNodes.find(n => n.uid === ed.to);
    if (!a || !b) continue;
    const col = colors.get(ed.uid) || DF_LINE_PALETTE[0];
    const x1 = a.x + 60, y1 = a.y + 40;
    const x2 = b.x + 60, y2 = b.y + 40;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    html += `<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}"
      fill="none" stroke="${col}" stroke-width="2" opacity=".85"
      marker-end="url(#dfArrow_${col.slice(1)})"/>`;
    // 多条标签竖排，以连线中点为中心
    const kws = edKws(ed);
    const N = Math.max(kws.length, 1);
    const topY = my - (N * 24) / 2 + 1;
    if (!kws.length) {
      html += `<foreignObject x="${mx - 42}" y="${topY}" width="84" height="22">
        <button class="df-kw empty" data-edge="${ed.uid}" data-kwi="-1" xmlns="http://www.w3.org/1999/xhtml"
          title="点击添加标签" style="border-color:${col};background:${col}26;color:${col}">＋ 标签</button>
      </foreignObject>`;
    } else {
      kws.forEach((kw, i) => {
        html += `<foreignObject x="${mx - 42}" y="${topY + i * 24}" width="84" height="22">
          <button class="df-kw" data-edge="${ed.uid}" data-kwi="${i}" xmlns="http://www.w3.org/1999/xhtml"
            title="点击修改标签（Ctrl+点击删除）" style="border-color:${col};background:${col}26;color:${col}">${esc(kw)}</button>
        </foreignObject>`;
      });
    }
    // 操作按钮竖排：＋ 加标签 / ⇄ 反转方向 / ✕ 删连线
    html += `<foreignObject x="${mx + 44}" y="${my - 27}" width="16" height="56">
      <div class="df-edge-ops" xmlns="http://www.w3.org/1999/xhtml">
        <button data-edge-add="${ed.uid}" title="添加标签" style="border-color:${col}">＋</button>
        <button data-edge-flip="${ed.uid}" title="反转连线方向" style="border-color:${col}">⇄</button>
        <button data-edge-del="${ed.uid}" title="删除连线">✕</button>
      </div>
    </foreignObject>`;
  }
  svg.innerHTML = defs + html;

  svg.querySelectorAll('.df-kw').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const eid = Number(btn.dataset.edge);
      const idx = Number(btn.dataset.kwi);
      if (e.ctrlKey || e.metaKey) {          // Ctrl+点击 → 删除这个标签
        if (idx < 0) return;
        const ed = dfEdges.find(x => x.uid === eid);
        if (!ed) return;
        edDelKw(ed, idx);
        dfSave();
        renderDFCanvas();
        return;
      }
      openDfKwPop(eid, btn, idx);
    });
  });
  svg.querySelectorAll('[data-edge-add]').forEach(b => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      openDfKwPop(Number(b.dataset.edgeAdd), b, -1);
    });
  });
  svg.querySelectorAll('[data-edge-flip]').forEach(b => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const ed = dfEdges.find(x => x.uid === Number(b.dataset.edgeFlip));
      if (!ed) return;
      dfPushUndo({ type: 'edge-flip', uid: ed.uid });
      const t = ed.from; ed.from = ed.to; ed.to = t;
      dfSave();
      renderDFCanvas();
    });
  });
  svg.querySelectorAll('[data-edge-del]').forEach(b => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const uid = Number(b.dataset.edgeDel);
      const idx = dfEdges.findIndex(x => x.uid === uid);
      if (idx >= 0) {
        dfPushUndo({ type: 'edge-del', edge: JSON.parse(JSON.stringify(dfEdges[idx])), index: idx });
      }
      dfEdges = dfEdges.filter(x => x.uid !== uid);
      dfSave();
      drawDFLines();
    });
  });
  dfSyncUndoBtn();
}

function bindDeckFlow() {

  // 画布节点右键菜单
  $('#dfCtx')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-dfc]');
    if (!b) return;
    const menu = $('#dfCtx');
    const uid = Number(menu.dataset.uid);
    menu.style.display = 'none';
    const node = dfNodes.find(x => x.uid === uid);
    if (!node) return;

    if (b.dataset.dfc === 'effect') {
      openEffectFromDf(node.cardId);
    } else if (b.dataset.dfc === 'del') {
      dfNodes = dfNodes.filter(x => x.uid !== uid);
      dfEdges = dfEdges.filter(ed => ed.from !== uid && ed.to !== uid);
      dfUndoStack = [];
      if (dfLinkFrom === uid) dfLinkFrom = null;
      dfSave(); renderDFCanvas();
      toast('✕', `已删除「${node.name}」`);
    } else if (b.dataset.dfc === 'copy') {
      const cp = { uid: dfSeq++, cardId: node.cardId, name: node.name, x: node.x, y: node.y + 330 };
      dfNodes.push(cp);
      dfSave(); renderDFCanvas();
      toast('＋', `已复制「${node.name}」（放在下方）`);
    } else if (b.dataset.dfc === 'link') {
      const idx = dfNodes.findIndex(x => x.uid === uid);
      if (idx <= 0) { toast('i', '这是第一张卡，没有上一张可连'); return; }
      const prev = dfNodes[idx - 1];
      node.x = prev.x + 230;
      node.y = prev.y;
      if (!dfEdges.find(ed => (ed.from === prev.uid && ed.to === uid) || (ed.from === uid && ed.to === prev.uid))) {
        const ne = { uid: dfSeq++, from: prev.uid, to: uid, kws: dfDefaultKws() };
        dfEdges.push(ne);
        dfPushUndo({ type: 'edge-add', uid: ne.uid });
      }
      dfLinkFrom = null;
      dfSave(); renderDFCanvas();
      toast('🕸', `已连到上一张「${prev.name}」`);
    }
  });
  document.addEventListener('click', (e) => {
    const menu = $('#dfCtx');
    if (menu && menu.style.display === 'block' && !menu.contains(e.target)) menu.style.display = 'none';
  });
  $('#dfClose')?.addEventListener('click', closeDeckFlow);
  $('#deckFlowOverlay')?.addEventListener('click', (e) => {
    if (e.target === $('#deckFlowOverlay')) closeDeckFlow();
  });

  // 流程命名配置 + 大模型分析
  $('#dfProfileSel')?.addEventListener('change', (e) => {
    const p = dfProfilesLoad();
    const name = e.target.value;
    if (!name) { p.active = ''; dfProfilesStore(p); dfLoad(); renderDFSide(); renderDFCanvas(); return; }
    if (!p.profiles[name]) return;
    p.active = name;
    dfProfilesStore(p);
    dfApplySnapshot(p.profiles[name]);
    toast('📂', `已切换到「${name}」`);
  });
  $('#dfProfileSave')?.addEventListener('click', dfProfileSaveAs);
  $('#dfProfileRename')?.addEventListener('click', dfProfileRename);
  $('#dfProfileDel')?.addEventListener('click', dfProfileDelete);
  $('#dfAiBtn')?.addEventListener('click', () => { dfSessionExit(); dfAiAnalyze(); });
  $('#dfAiRe')?.addEventListener('click', () => dfAiRunAnalysis());
  $('#dfAiList')?.addEventListener('click', () => dfAiShowSessions());
  $('#dfUndo')?.addEventListener('click', () => {
    if (!dfUndoLast()) toast('i', '没有可撤回的连线操作');
  });
  $('#dfAiCfg')?.addEventListener('click', dfAiConfigUI);
  $('#dfAiClose')?.addEventListener('click', () => {
    dfSessionExit();
    const panel = $('#dfAiPanel');
    if (panel) panel.hidden = true;
  });
  $('#dfAiCopy')?.addEventListener('click', async () => {
    const saved = dfAiLoadResult();
    const text = (saved && saved.content) || $('#dfAiBody')?.innerText || '';
    if (!text.trim()) return toast('i', '还没有分析结果可复制');
    try {
      await navigator.clipboard.writeText(text);
      toast('📋', '已复制分析结果');
    } catch (e) {
      toast('i', '复制失败，可手动选中文本');
    }
  });

  $('#dfExport')?.addEventListener('click', dfExportCanvas);
  $('#dfImport')?.addEventListener('click', () => {
    const box = $('#dfIoBox');
    if (!box) return;
    box.hidden = false;
    if ($('#dfIoMsg')) $('#dfIoMsg').textContent = '';
    if ($('#dfIoText')) { $('#dfIoText').value = ''; $('#dfIoText').focus(); }
  });
  $('#dfIoClose')?.addEventListener('click', () => { const b = $('#dfIoBox'); if (b) b.hidden = true; });
  $('#dfIoPick')?.addEventListener('click', () => $('#dfIoFile')?.click());
  $('#dfIoFile')?.addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    $('#dfIoText').value = await f.text();
    if ($('#dfIoMsg')) $('#dfIoMsg').textContent = '已读取 ' + f.name;
    e.target.value = '';
  });
  $('#dfIoApply')?.addEventListener('click', () => {
    const err = dfImportCanvas($('#dfIoText')?.value);
    if (err) { if ($('#dfIoMsg')) $('#dfIoMsg').textContent = '✗ ' + err; return; }
    const box = $('#dfIoBox'); if (box) box.hidden = true;
    toast('⬇', `已载入画布（${dfNodes.length} 张卡 / ${dfEdges.length} 条线）`);
  });
  // 浮层内的操作不能冒泡到画布（否则会触发平移 / 取消连线 / 三击关闭）
  const ioBox = $('#dfIoBox');
  if (ioBox) {
    ioBox.addEventListener('pointerdown', (e) => e.stopPropagation());
    ioBox.addEventListener('click', (e) => e.stopPropagation());
  }

  $('#dfClear')?.addEventListener('click', () => {
    if (!dfNodes.length && !dfEdges.length) return;
    if (!confirm('清空画布上的所有节点和连线？')) return;
    dfNodes = []; dfEdges = []; dfLinkFrom = null; dfSeq = 1;
    dfUndoStack = [];
    dfSave();
    renderDFCanvas();
  });

  const stage = $('#dfStage');
  if (stage) {
    // 拖放建节点
    stage.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    stage.addEventListener('drop', (e) => {
      e.preventDefault();
      const raw = e.dataTransfer.getData('text/plain') || '';
      const parts = raw.split('|');
      const id = Number(parts[0]);
      if (!id) return;
      const r = stage.getBoundingClientRect();
      const x = e.clientX - r.left - 60;
      const y = e.clientY - r.top - 40;
      dfNodes.push({ uid: dfSeq++, cardId: id, name: parts[1] || ('#' + id), x, y });
      dfSave();
      renderDFCanvas();
    });
    // 滚轮缩放（以鼠标位置为中心，缩放节点坐标而非 CSS transform）
    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0021);
      const nz = dfZoom * factor;
      if (nz < 0.25 || nz > 4) return;
      const r = stage.getBoundingClientRect();
      const mx = e.clientX - r.left + stage.scrollLeft;
      const my = e.clientY - r.top + stage.scrollTop;
      dfApplyZoom(factor, mx, my);
    }, { passive: false });

    // 滚动 / 双击重置时关闭关键词选择器（定位会失效）
    stage.addEventListener('scroll', closeDfKwPop, { passive: true });

    // 拖拽空白平移整张画布（与缩放/节点拖动同模型：改节点坐标）
    stage.addEventListener('pointerdown', (e) => {
      if (e.target !== stage) return;        // 只有空白可平移（节点/标签/删除钮不触发）
      if (e.button !== 0) return;
      closeDfKwPop();
      const starts = [];
      document.querySelectorAll('#dfNodes .df-node').forEach(el => {
        const uid = Number(el.dataset.uid);
        const n = dfNodes.find(x => x.uid === uid);
        if (n) starts.push({ uid, el, x: n.x, y: n.y });
      });
      dfPanState = { id: e.pointerId, sx: e.clientX, sy: e.clientY, starts, moved: false };
      try { stage.setPointerCapture(e.pointerId); } catch (_) { /* 合成事件无真实指针，忽略 */ }
      stage.classList.add('panning');
    });
    stage.addEventListener('pointermove', (e) => {
      if (!dfPanState || e.pointerId !== dfPanState.id) return;
      const dx = e.clientX - dfPanState.sx;
      const dy = e.clientY - dfPanState.sy;
      if (!dfPanState.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      dfPanState.moved = true;
      for (const s of dfPanState.starts) {
        const n = dfNodes.find(x => x.uid === s.uid);
        if (!n) continue;
        n.x = s.x + dx; n.y = s.y + dy;
        s.el.style.left = n.x + 'px';
        s.el.style.top = n.y + 'px';
      }
      drawDFLines();
    });
    const panEnd = (e) => {
      if (!dfPanState || e.pointerId !== dfPanState.id) return;
      if (dfPanState.moved) {
        dfPanJustMoved = true;   // 平移发生过 → 抑制随后的 click
        dfSave();
        renderDFCanvas();         // 重算容器尺寸 + 重绘
      }
      dfPanState = null;
      stage.classList.remove('panning');
    };
    stage.addEventListener('pointerup', panEnd);
    stage.addEventListener('pointercancel', panEnd);

    // 双击空白重置缩放
    stage.addEventListener('dblclick', (e) => {
      closeDfKwPop();
      if (e.target.closest('.df-node, .df-kw, .df-edge-del')) return;
      if (Math.abs(dfZoom - 1) < 0.001) return;
      const f = 1 / dfZoom;
      dfNodes.forEach(n => { n.x *= f; n.y *= f; });
      dfZoom = 1;
      dfSave();
      renderDFCanvas();
    });

    // 点空白取消连线 + 连点三次关闭画布
    let blankTaps = [];
    stage.addEventListener('click', (e) => {
      if (dfPanJustMoved) { dfPanJustMoved = false; return; }  // 平移刚结束，不取消连线/不三连关闭
      const blank = (e.target === stage || e.target.id === 'dfNodes' || e.target.id === 'dfLines'
        || e.target.classList?.contains('df-guide'));
      if (!blank) { blankTaps = []; return; }
      if (dfLinkFrom != null) { dfLinkFrom = null; renderDFCanvas(); }
      const now = Date.now();
      blankTaps.push(now);
      blankTaps = blankTaps.filter(t => now - t < 800);
      if (blankTaps.length >= 3) {
        blankTaps = [];
        closeDeckFlow();
        toast('✕', '连点三次，已关闭画布');
      }
    });
  }
}

/* ---------------------------------------------------------- 侧栏宽度拖拽 */
const SIDE_MIN = 180, SIDE_MAX = 460, SIDE_DEF = 216;

function setSideWidth(w, persist) {
  const v = Math.max(SIDE_MIN, Math.min(SIDE_MAX, Math.round(w)));
  document.documentElement.style.setProperty('--side-w', v + 'px');
  if (persist) {
    try { localStorage.setItem(LS.ui, JSON.stringify({ sideW: v })); } catch (e) { }
  }
  return v;
}

function bindResizer() {
  const r = el.resizer;
  if (!r) return;

  // 恢复上次宽度
  try {
    const ui = JSON.parse(localStorage.getItem(LS.ui) || '{}');
    if (ui.sideW) setSideWidth(ui.sideW, false);
  } catch (e) { }

  let dragging = false;

  const onDown = (e) => {
    if (window.matchMedia('(max-width: 860px)').matches) return;  // 窄屏是抽屉
    dragging = true;
    document.body.classList.add('resizing');
    r.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };

  const onMove = (e) => {
    if (!dragging) return;
    setSideWidth(e.clientX, false);
  };

  const onUp = (e) => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('resizing');
    r.releasePointerCapture?.(e.pointerId);
    setSideWidth(parseFloat(getComputedStyle(document.documentElement)
      .getPropertyValue('--side-w')), true);
  };

  r.addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);

  // 双击恢复默认
  r.addEventListener('dblclick', () => {
    setSideWidth(SIDE_DEF, true);
    toast('⇔', '侧栏宽度已恢复默认');
  });
}

function openLightbox(src) {
  el.lbImg.src = src;
  el.lightbox.classList.add('on');
}

/* 检测索引是否比页面新 */
async function watchManifest() {
  try {
    const r = await fetch('data/manifest.json', { cache: 'no-store' });
    if (!r.ok) return;
    const m = await r.json();
    if (m.generated && META.generated && m.generated > META.generated + 1000) {
      toast('⟳', '检测到新索引，刷新页面生效');
    }
  } catch (e) { /* file:// 下忽略 */ }
}

/* ============================================================
   工具
   ============================================================ */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function num(n) { return n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(n); }

boot().catch((e) => {
  const b = document.getElementById('boot');
  if (!b) return;
  b.classList.remove('hide');
  b.innerHTML = `<div style="max-width:min(860px,88vw);text-align:left">
    <div style="font-size:34px;text-align:center;margin-bottom:10px">⚠️</div>
    <div style="color:#f0503a;font-weight:600;margin-bottom:8px;text-align:center">启动失败</div>
    <pre style="color:#9fb0c6;font-size:12px;line-height:1.6;white-space:pre-wrap;
      background:#151b25;border:1px solid #263041;border-radius:8px;padding:12px;
      overflow:auto;max-height:50vh">${esc(String(e && (e.stack || e.message) || e))}</pre>
  </div>`;
});
