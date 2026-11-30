/* ============================================================
   FTK 视频拆解 —— 前端
   流程：选视频 → 后端抽帧+OCR+图片匹配 → 卡列表 → 生成卡组
   ============================================================ */
'use strict';

(function () {
  const B = {
    MONSTER: 0x1, FUSION: 0x40, RITUAL: 0x80, SYNCHRO: 0x2000,
    XYZ: 0x800000, PENDULUM: 0x1000000, LINK: 0x4000000
  };
  const RACE_LABEL = {
    1: '战士', 2: '魔法师', 4: '天使', 8: '恶魔', 16: '不死', 32: '机械',
    64: '水族', 128: '炎族', 256: '岩石', 512: '鸟兽', 1024: '植物', 2048: '昆虫',
    4096: '雷', 8192: '龙', 16384: '兽', 32768: '兽战士', 65536: '恐龙',
    131072: '鱼', 262144: '海龙', 524288: '爬虫类', 1048576: '念动力',
    2097152: '幻神兽', 4194304: '创造神', 8388608: '幻龙',
    16777216: '电子界', 33554432: '幻想魔'
  };

  const el = {};
  let DATA = null;          // 后端返回的拆解结果
  let COUNTS = new Map();   // id -> 数量
  let pollTimer = 0;

  const $ = (s, r) => (r || document).querySelector(s);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function toast(icon, msg) {
    if (window.toast) { try { window.toast(icon, msg); return; } catch (e) { } }
    const box = $('#toasts');
    if (!box) return;
    const d = document.createElement('div');
    d.className = 'toast';
    d.innerHTML = `<span class="ti">${esc(icon)}</span>${esc(msg)}`;
    box.appendChild(d);
    setTimeout(() => d.remove(), 1800);
  }

  /* ---------------------------------------------------------- 面板开关 */
  function openPanel() {
    el.overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    loadVideoList();
    if (DATA) renderResult();
    else loadResult().catch(() => { });   // 刷新页面后自动接上次结果
  }
  function closePanel() {
    el.overlay.classList.remove('open');
    document.body.style.overflow = '';
    stopPoll();
  }

  /* ---------------------------------------------------------- 视频列表 */
  async function loadVideoList() {
    try {
      const r = await fetch('/api/ftk/videos', { cache: 'no-cache' });
      const j = await r.json();
      const box = el.videos;
      const row = $('#ftkVideoRow');
      if (!j.files || !j.files.length) {
        if (row) row.style.display = 'none';
        return;
      }
      if (row) row.style.display = '';
      box.innerHTML = j.files.map(f =>
        `<button class="ftk-vfile" data-path="${esc(f.path)}" title="${esc(f.path)}">
           <b>${esc(f.name)}</b><span>${(f.size / 1048576).toFixed(1)} MB</span>
         </button>`).join('');
      box.querySelectorAll('.ftk-vfile').forEach(b => {
        b.addEventListener('click', () => { el.path.value = b.dataset.path; });
      });
    } catch (e) { }
  }

  /* ---------------------------------------------------------- 进度 */
  function stopPoll() {
    clearInterval(pollTimer);
    pollTimer = 0;
  }

  async function startAnalyze() {
    const path = (el.path.value || '').trim();
    if (!path) { toast('!', '先填视频路径'); return; }
    const body = {
      path,
      fps: Number(el.fps.value || 0.5),
      noImage: el.noimg.checked
    };
    const r = await fetch('/api/ftk/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const j = await r.json();
    if (!j.ok) { toast('!', j.msg || '启动失败'); return; }

    el.prog.style.display = '';
    el.result.style.display = 'none';
    el.log.textContent = '启动中…';
    el.bar.style.width = '2%';
    toast('🎬', '开始拆解');
    stopPoll();
    pollTimer = setInterval(pollStatus, 900);
  }

  async function pollStatus() {
    let j;
    try {
      const r = await fetch('/api/ftk/status', { cache: 'no-cache' });
      j = await r.json();
    } catch (e) { return; }
    el.bar.style.width = (j.pct || 0) + '%';
    el.log.textContent = (j.log || '').trim().split('\n').slice(-6).join('\n');
    el.log.scrollTop = el.log.scrollHeight;
    if (j.done) {
      stopPoll();
      el.bar.style.width = '100%';
      if (j.exit === 0) {
        toast('✓', `拆解完成，用时 ${j.elapsed}s`);
        await loadResult();
      } else {
        toast('!', '拆解失败，看日志');
      }
    }
  }

  async function loadResult() {
    const r = await fetch('/api/ftk/result', { cache: 'no-cache' });
    const j = await r.json();
    if (!j.ok) { DATA = null; return; }
    DATA = j;
    COUNTS = new Map(j.cards.map(c => [c.id, 1]));
    renderResult();
  }

  /* ---------------------------------------------------------- 卡片分类 */
  function isExtra(type) {
    return !!(type & (B.FUSION | B.SYNCHRO | B.XYZ | B.LINK));
  }
  function typeText(type) {
    const p = [];
    if (type & B.MONSTER) {
      p.push('怪兽');
      if (type & B.FUSION) p.push('融合');
      if (type & B.SYNCHRO) p.push('同调');
      if (type & B.XYZ) p.push('超量');
      if (type & B.LINK) p.push('连接');
      if (type & B.RITUAL) p.push('仪式');
      if (type & B.PENDULUM) p.push('灵摆');
    } else if (type & 0x2) p.push('魔法');
    else p.push('陷阱');
    return p.join('/');
  }

  /* ---------------------------------------------------------- 结果渲染 */
  function renderResult() {
    if (!DATA) return;
    el.result.style.display = '';
    const cards = DATA.cards;
    const main = cards.filter(c => !isExtra(c.type));
    const extra = cards.filter(c => isExtra(c.type));

    const rowHTML = (c) => {
      const n = COUNTS.get(c.id) || 1;
      const race = RACE_LABEL[c.race] || '';
      return `<div class="ftk-card" data-id="${c.id}">
        <img src="/img/${c.id}.jpg" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
        <div class="ftk-cinfo">
          <b title="${esc(c.name)}">${esc(c.name)}</b>
          <span class="ftk-meta">${esc(typeText(c.type))} · 出现 ${c.count} 次 · ${c.first}s${c.via === 'image' ? ' · 图' : ''}</span>
          ${c.series && c.series.length ? `<span class="ftk-set">${esc(c.series.slice(0, 2).join('·'))}</span>` : ''}
        </div>
        <div class="ftk-qty">
          <button data-q="-1" data-id="${c.id}">−</button>
          <b>${n}</b>
          <button data-q="1" data-id="${c.id}">＋</button>
        </div>
      </div>`;
    };

    const mainN = main.reduce((s, c) => s + (COUNTS.get(c.id) || 1), 0);
    const extraN = extra.reduce((s, c) => s + (COUNTS.get(c.id) || 1), 0);

    el.result.innerHTML = `
      <div class="ftk-summary">
        <div class="ftk-stat"><b>${cards.length}</b><span>识别卡种</span></div>
        <div class="ftk-stat"><b>${mainN}</b><span>主卡数量</span></div>
        <div class="ftk-stat"><b>${extraN}</b><span>额外数量</span></div>
        <div class="ftk-stat"><b>${DATA.timeline.length}</b><span>时间轴段</span></div>
      </div>

      <div class="ftk-deckbar">
        <label>形式</label>
        <input class="serch" id="ftkForm" value="展开" maxlength="12">
        <span class="ftk-namehint">卡组名：<b id="ftkNamePreview">FTK-展开-${extraN}-${mainN}</b></span>
        <button class="btn" id="ftkAll3">全部 ×3</button>
        <button class="btn" id="ftkAll1">全部 ×1</button>
        <button class="btn on" id="ftkSaveDeck">保存为卡组</button>
        <button class="btn" id="ftkParse">查看流程图 →</button>
      </div>

      <div class="ftk-sec">
        <h4>主卡组 <span>${main.length} 种 / ${mainN} 张</span></h4>
        <div class="ftk-list">${main.map(rowHTML).join('') || '<div class="ftk-empty">没有识别到主卡组卡</div>'}</div>
      </div>
      <div class="ftk-sec">
        <h4>额外卡组 <span>${extra.length} 种 / ${extraN} 张</span></h4>
        <div class="ftk-list">${extra.map(rowHTML).join('') || '<div class="ftk-empty">没有识别到额外卡组卡</div>'}</div>
      </div>`;

    el.result.querySelectorAll('[data-q]').forEach(b => {
      b.addEventListener('click', () => {
        const id = Number(b.dataset.id);
        const d = Number(b.dataset.q);
        const v = Math.max(1, Math.min(3, (COUNTS.get(id) || 1) + d));
        COUNTS.set(id, v);
        renderResult();
      });
    });
    $('#ftkAll3').addEventListener('click', () => {
      DATA.cards.forEach(c => COUNTS.set(c.id, 3)); renderResult();
    });
    $('#ftkAll1').addEventListener('click', () => {
      DATA.cards.forEach(c => COUNTS.set(c.id, 1)); renderResult();
    });
    $('#ftkForm').addEventListener('input', updateNamePreview);
    $('#ftkSaveDeck').addEventListener('click', saveDeck);
    $('#ftkParse').addEventListener('click', openParseCanvas);
    updateNamePreview();
  }

  function currentCounts() {
    const main = [], extra = [];
    DATA.cards.forEach(c => {
      const n = COUNTS.get(c.id) || 1;
      (isExtra(c.type) ? extra : main).push({ id: c.id, n });
    });
    return { main, extra };
  }

  function updateNamePreview() {
    const { main, extra } = currentCounts();
    const mainN = main.reduce((s, x) => s + x.n, 0);
    const extraN = extra.reduce((s, x) => s + x.n, 0);
    const form = ($('#ftkForm')?.value || '展开').trim() || '展开';
    const p = $('#ftkNamePreview');
    if (p) p.textContent = `FTK-${form}-${extraN}-${mainN}`;
  }

  async function saveDeck() {
    if (!DATA) return;
    const { main, extra } = currentCounts();
    if (!main.length && !extra.length) { toast('!', '没有可保存的卡'); return; }
    const form = ($('#ftkForm')?.value || '展开').trim() || '展开';
    const r = await fetch('/api/ftk/deck', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ form, main, extra })
    });
    const j = await r.json();
    if (j.ok) toast('✓', `已保存 ${j.name}（主 ${j.main} / 额外 ${j.extra}）`);
    else toast('!', j.msg || '保存失败');
  }

  /* ---------------------------------------------------------- 拆解流程画布 */
  function openParseCanvas() {
    if (!DATA) return;
    const steps = mergeTimeline(DATA.timeline);
    if (!steps.length) { toast('!', '没有可展示的识别结果'); return; }

    const stages = splitStages(steps, (DATA.meta && DATA.meta.duration) || 0);
    if (!stages.length) { toast('!', '时间轴是空的'); return; }

    const byId = new Map(DATA.cards.map(c => [c.id, c]));
    const nodeHTML = (c, s) => {
      const card = byId.get(c.id);
      if (!card) return '';
      const via = s.via === 'image' ? '图' : '文';
      const cls = s.via === 'image' ? 'ftk-via-img' : 'ftk-via-txt';
      return `<div class="ftk-flow-node" data-id="${c.id}" data-name="${esc(card.name)}">
        <img src="/img/${c.id}.jpg" alt="" loading="lazy" onerror="this.remove()">
        <div class="ftk-flow-info">
          <b title="${esc(card.name)}：${esc(typeText(card.type))}">${esc(card.name)}</b>
          <span class="${cls}">${via}</span>
        </div>
      </div>`;
    };

    const inner = stages.map((st, i) => `
      <div class="ftk-stage">
        <div class="ftk-stage-h">
          <b>阶段 ${i + 1}</b>
          <span>${st.t.toFixed(1)}–${st.end.toFixed(1)}s</span>
          <span class="ftk-stage-n">${st.steps.length} 事件</span>
        </div>
        <div class="ftk-stage-body">
          ${st.steps.map(s => s.cards.slice(0, 3).map(c => nodeHTML(c, s)).join('')).join('<div class="ftk-flow-arrow">→</div>')}
        </div>
        ${i < stages.length - 1 ? '<div class="ftk-stage-arrow">▶</div>' : ''}
      </div>`).join('');

    const meta = DATA.meta || {};
    const themes = inferTheme(DATA.cards);
    const themeHTML = themes.length
      ? `主题：<b>${themes.map(t => `${esc(t[0])}×${t[1]}`).join(' / ')}</b> · `
      : '';
    const width = stages.length * 264 + 80;
    $('#ftkCanvas').style.width = width + 'px';
    $('#ftkCanvas').innerHTML = `
      <div class="ftk-flow-head">
        <b>拆解流程图</b>
        <span>${themeHTML}${meta.duration ? meta.duration.toFixed(0) + 's' : ''} · ${meta.frames || 0} 帧 · ${DATA.cards.length} 种卡 · ${stages.length} 阶段</span>
      </div>
      <div class="ftk-flow">${inner}</div>
      <div class="ftk-flow-legend">
        <span class="ftk-via-img">图</span> 图像识别　
        <span class="ftk-via-txt">文</span> 文本匹配
      </div>`;

    $('#ftkCanvasOverlay').classList.add('open');
    document.body.style.overflow = 'hidden';
    bindCanvasPan('#ftkCanvasView', '#ftkCanvas');

    $('#ftkCanvas').querySelectorAll('.ftk-flow-node').forEach(n => {
      n.addEventListener('click', () => {
        const id = Number(n.dataset.id);
        const c = byId.get(id);
        if (c) toast('✓', `${c.name} · ${typeText(c.type)} · ${n.querySelector('span').textContent}识别`);
      });
    });
  }

  /** 按时间把识别事件切成若干阶段 */
  function splitStages(steps, dur) {
    if (!dur) dur = Math.max(1, steps[steps.length - 1].end);
    const N = Math.min(6, Math.max(2, Math.ceil(dur / 25)));
    const seg = dur / N;
    const stages = [];
    for (let i = 0; i < N; i++) {
      const a = i * seg, b = Math.min(dur, (i + 1) * seg);
      const list = steps.filter(s => s.t >= a && s.t < b);
      if (list.length) stages.push({ t: a, end: b, steps: list });
    }
    return stages;
  }

  /** 卡组主题推测：对识别到的卡的 series 字段统计频次，取 TOP 3 */
  function inferTheme(cards) {
    const cnt = {};
    cards.forEach(c => {
      (c.series || []).slice(0, 2).forEach(s => { cnt[s] = (cnt[s] || 0) + 1; });
    });
    return Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 3);
  }

  /** 相邻且卡集合相同的帧合并成一段 */
  function mergeTimeline(tl) {
    const byId = new Map(DATA.cards.map(c => [c.id, c]));
    const out = [];
    for (const seg of tl) {
      const cards = (seg.cards || []).map(id => byId.get(id)).filter(Boolean);
      if (!cards.length) continue;
      const key = cards.map(c => c.id).sort().join(',');
      const last = out[out.length - 1];
      if (last && last.key === key) { last.end = seg.t; continue; }
      out.push({ key, t: seg.t, end: seg.t, cards, via: seg.via });
    }
    return out;
  }

  function closeReplayCanvas() {
    $('#rpCanvasOverlay').classList.remove('open');
    document.body.style.overflow = ($('#ftkOverlay')?.classList.contains('open')) ? 'hidden' : '';
  }

  /* ---------------------------------------------------------- 卡组流程搭建 */
  let YDK = null;          // {main:[], extra:[]}
  let FLOW = [];           // [{id, name, type}] 有序流程

  const isExtraType = (t) => !!(t & (0x40 | 0x2000 | 0x800000 | 0x4000000)); // 融合/同调/超量/连接

  // 每步的操作类型（点徽章循环切换）
  const ACTIONS = ['召唤', '特召', '发动', '检索', '抽卡', '解放', '攻击', '效果'];
  function guessAction(type) {
    const MONSTER = 0x1, SPELL = 0x2, TRAP = 0x4;
    const EXTRA = 0x40 | 0x2000 | 0x800000 | 0x4000000;
    if (type & MONSTER) return (type & EXTRA) ? '特召' : '召唤';
    if (type & (SPELL | TRAP)) return '发动';
    return '效果';
  }
  let dragIdx = null;
  let branchTarget = null;   // 非 null = 正在给第 N 步加分枝

  function saveFlow() {
    if (!YDK) return;
    try {
      const all = JSON.parse(localStorage.getItem('ygo.ydkflow.v1') || '{}');
      all[YDK.name] = FLOW;
      localStorage.setItem('ygo.ydkflow.v1', JSON.stringify(all));
    } catch (e) { }
  }
  function loadFlow() {
    if (!YDK) return [];
    try {
      const all = JSON.parse(localStorage.getItem('ygo.ydkflow.v1') || '{}');
      return Array.isArray(all[YDK.name]) ? all[YDK.name] : [];
    } catch (e) { return []; }
  }

  async function parseYdk() {
    const path = ($('#ydkPath')?.value || '').trim();
    if (!path) { toast('!', '先填 ydk 路径'); return; }
    $('#ydkSummary').innerHTML = '<div class="rp-loading">读取中…</div>';
    try {
      const r = await fetch('/api/ydk/parse', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path })
      });
      const j = await r.json();
      if (!j.ok) {
        $('#ydkSummary').innerHTML = `<div class="rp-err">❌ ${esc(j.msg || '读取失败')}</div>`;
        return;
      }
      YDK = j;
      FLOW = loadFlow();
      branchTarget = null;
      renderYdkSummary();
      renderYdkPool();
      $('#ydkOpen').disabled = false;
      toast('✓', `已读入 ${j.name}：主 ${j.counts.main} / 额外 ${j.counts.extra}`
        + (FLOW.length ? ` · 恢复了 ${FLOW.length} 步流程` : ''));
    } catch (e) {
      $('#ydkSummary').innerHTML = '<div class="rp-err">❌ 请求失败</div>';
    }
  }

  function renderYdkSummary() {
    if (!YDK) return;
    $('#ydkSummary').innerHTML = `
      <div class="rp-stat-row">
        <span>卡组：<b>${esc(YDK.name)}</b></span>
        <span>主卡组：<b>${YDK.counts.main}</b></span>
        <span>额外：<b>${YDK.counts.extra}</b></span>
        <span>副卡组：<b>${YDK.counts.side}</b></span>
        <span>已加入流程：<b id="flowCount">${FLOW.length}</b></span>
      </div>`;
  }

  function renderYdkPool() {
    if (!YDK) return;
    const cardHTML = (c) => `
      <div class="ydk-card" data-id="${c.id}" data-name="${esc(c.name)}" data-type="${c.type}">
        <img src="/img/${c.id}.jpg" alt="" loading="lazy" onerror="this.remove()">
        <b>${esc(c.name)}</b>
        ${c.count > 1 ? `<span class="ydk-count">×${c.count}</span>` : ''}
      </div>`;

    $('#ydkPool').innerHTML = `
      <div class="ydk-sec"><h5>主卡组 <span>${YDK.main.length} 种</span></h5>
        <div class="ydk-grid">${YDK.main.map(cardHTML).join('')}</div></div>
      ${YDK.extra.length ? `<div class="ydk-sec"><h5>额外卡组 <span>${YDK.extra.length} 种</span></h5>
        <div class="ydk-grid">${YDK.extra.map(cardHTML).join('')}</div></div>` : ''}
      <div class="ydk-flowbar" id="ydkFlowBar"></div>`;

    $('#ydkPool').querySelectorAll('.ydk-card').forEach(n => {
      n.addEventListener('click', () => {
        const type = Number(n.dataset.type);
        const item = { id: Number(n.dataset.id), name: n.dataset.name, type, action: guessAction(type) };
        if (branchTarget != null && FLOW[branchTarget]) {
          FLOW[branchTarget].branches = FLOW[branchTarget].branches || [];
          FLOW[branchTarget].branches.push(item);
          toast('✓', `已加到第 ${branchTarget + 1} 步的分支：${item.name}（再点「+分支」退出）`);
        } else {
          FLOW.push({ ...item, branches: [] });
        }
        renderFlowBar();
        renderYdkSummary();
        saveFlow();
      });
    });
    renderFlowBar();
  }

  function renderFlowBar() {
    const bar = $('#ydkFlowBar');
    if (!bar) return;
    if (!FLOW.length) {
      bar.innerHTML = '<span class="ydk-hint">点上面的卡片按出牌顺序加入流程（重复点 = 多次使用）</span>';
      return;
    }
    bar.innerHTML = `<span class="ydk-flowlabel">展开流程（${FLOW.length} 步）</span>
      ${FLOW.map((f, i) => `<span class="ydk-step" draggable="true" data-i="${i}"
          title="拖动可换顺序 · 点文字移除">
        <b>${i + 1}</b>
        <em class="ydk-act" data-act-i="${i}" title="点一下换操作类型">${esc(f.action || '效果')}</em>
        <span class="ydk-step-name">${esc(f.name)}</span>
        ${(f.branches || []).length ? `<span class="ydk-branch-n">${f.branches.length}分支</span>` : ''}
        <em class="ydk-add-branch${branchTarget === i ? ' on' : ''}" data-branch-i="${i}"
            title="点一下进入分支模式，再点卡片池里的卡">＋支</em>
      </span>`).join('')}
      ${branchTarget != null ? '<button class="btn mini on" id="ydkBranchExit">退出分支模式</button>' : ''}
      <button class="btn mini" id="ydkClear">清空</button>`;

    // 点 action 徽章 → 循环切换（不触发删除）
    bar.querySelectorAll('.ydk-act').forEach(n => {
      n.addEventListener('click', (e) => {
        e.stopPropagation();
        const i = Number(n.dataset.actI);
        const cur = FLOW[i].action || '效果';
        const next = ACTIONS[(ACTIONS.indexOf(cur) + 1) % ACTIONS.length];
        FLOW[i].action = next;
        renderFlowBar();
        renderYdkSummary();
      });
    });

    // +分支：切换分支目标
    bar.querySelectorAll('.ydk-add-branch').forEach(n => {
      n.addEventListener('click', (e) => {
        e.stopPropagation();
        const i = Number(n.dataset.branchI);
        branchTarget = (branchTarget === i) ? null : i;
        renderFlowBar();
        if (branchTarget != null) toast('i', `给第 ${i + 1} 步加分枝：点卡片池里的卡`);
      });
    });
    $('#ydkBranchExit')?.addEventListener('click', () => {
      branchTarget = null;
      renderFlowBar();
    });

    // 点其他区域 → 移除
    bar.querySelectorAll('.ydk-step').forEach(n => {
      n.addEventListener('click', (e) => {
        if (e.target.closest('.ydk-act') || e.target.closest('.ydk-add-branch')) return;
        FLOW.splice(Number(n.dataset.i), 1);
        renderFlowBar();
        renderYdkSummary();
        saveFlow();
      });
      // 拖动重排
      n.addEventListener('dragstart', (e) => {
        dragIdx = Number(n.dataset.i);
        n.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', String(dragIdx)); } catch (_) { }
      });
      n.addEventListener('dragend', () => {
        n.classList.remove('dragging');
        bar.querySelectorAll('.ydk-step').forEach(x => x.classList.remove('drop-target'));
      });
      n.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        n.classList.add('drop-target');
      });
      n.addEventListener('dragleave', () => n.classList.remove('drop-target'));
      n.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        n.classList.remove('drop-target');
        const to = Number(n.dataset.i);
        if (dragIdx == null || dragIdx === to) return;
        const [moved] = FLOW.splice(dragIdx, 1);
        FLOW.splice(to, 0, moved);
        dragIdx = null;
        renderFlowBar();
        renderYdkSummary();
        saveFlow();
      });
    });

    $('#ydkClear')?.addEventListener('click', () => {
      FLOW = [];
      branchTarget = null;
      renderFlowBar();
      renderYdkSummary();
      saveFlow();
    });
  }

  function openYdkCanvas() {
    if (!FLOW.length) { toast('!', '流程还是空的，先点几张卡'); return; }
    const branchHTML = (b, bi, pi) => `
      <div class="ydk-branch" data-parent="${pi}" data-branch="${bi}" title="点一下移除">
        <img src="/img/${b.id}.jpg" alt="" loading="lazy" onerror="this.remove()">
        <div><em class="ydk-branch-act" data-bp="${pi}" data-bi="${bi}" title="点一下换操作">${esc(b.action || '效果')}</em><b>${esc(b.name)}</b></div>
      </div>`;

    const steps = FLOW.map((f, i) => `
      <div class="ydk-node" data-i="${i}">
        <div class="ydk-node-h"><b>${i + 1}</b></div>
        <img src="/img/${f.id}.jpg" alt="" loading="lazy" onerror="this.remove()">
        <em class="ydk-node-act">${esc(f.action || '效果')}</em>
        <span>${esc(f.name)}</span>
        ${(f.branches || []).length ? `
          <div class="ydk-branch-list">
            ${f.branches.map((b, bi) => branchHTML(b, bi, i)).join('')}
          </div>` : ''}
        ${i < FLOW.length - 1 ? '<div class="ydk-arrow">→</div>' : ''}
      </div>`).join('');

    const width = FLOW.length * 200 + 100;
    $('#ydkCanvas').style.width = width + 'px';
    $('#ydkCanvas').innerHTML = `
      <div class="rp-canvas-head">
        <b>卡组展开流程</b>
        <span>${esc(YDK?.name || '')} · ${FLOW.length} 步</span>
      </div>
      <div class="ydk-flow">${steps}</div>`;
    $('#ydkCanvasOverlay').classList.add('open');
    document.body.style.overflow = 'hidden';
    bindCanvasPan('#ydkCanvasView', '#ydkCanvas');

    // 点节点从流程里移除该步
    // 点分支 → 移除该分支
    $('#ydkCanvas').querySelectorAll('.ydk-branch').forEach(n => {
      n.addEventListener('click', (e) => {
        e.stopPropagation();
        // 点操作标签 → 循环切换
        const actEl = e.target.closest('.ydk-branch-act');
        const pi = Number(n.dataset.parent), bi = Number(n.dataset.branch);
        if (!FLOW[pi] || !FLOW[pi].branches || !FLOW[pi].branches[bi]) return;
        if (actEl) {
          const b = FLOW[pi].branches[bi];
          const cur = b.action || '效果';
          b.action = ACTIONS[(ACTIONS.indexOf(cur) + 1) % ACTIONS.length];
          renderFlowBar(); saveFlow(); openYdkCanvas();
          return;
        }
        FLOW[pi].branches.splice(bi, 1);
        renderFlowBar(); renderYdkSummary(); saveFlow(); openYdkCanvas();
      });
    });

    $('#ydkCanvas').querySelectorAll('.ydk-node').forEach(n => {
      n.addEventListener('click', (e) => {
        if (e.target.closest('.ydk-branch')) return;
        const i = Number(n.dataset.i);
        FLOW.splice(i, 1);
        renderFlowBar();
        renderYdkSummary();
        if (!FLOW.length) { closeYdkCanvas(); toast('·', '流程已清空'); return; }
        openYdkCanvas();
      });
    });
  }

  function closeYdkCanvas() {
    $('#ydkCanvasOverlay').classList.remove('open');
    document.body.style.overflow = ($('#ftkOverlay')?.classList.contains('open')) ? 'hidden' : '';
  }

  /* ---------------------------------------------------------- 回放解析 + 全链路画布 */
  let REPLAY = null;

  async function parseReplay() {
    const path = ($('#rpPath')?.value || '').trim();
    if (!path) { toast('!', '先填回放文件路径'); return; }
    $('#rpSummary').innerHTML = '<div class="rp-loading">解析中…</div>';
    try {
      const r = await fetch('/api/replay/parse', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path })
      });
      const j = await r.json();
      if (!j.ok) {
        $('#rpSummary').innerHTML = `<div class="rp-err">❌ ${esc(j.msg || '解析失败')}</div>`;
        $('#rpResult').style.display = 'none';
        return;
      }
      REPLAY = j;
      renderReplaySummary();
      renderReplayCanvas();
      toast('✓', `回放解析完成：${j.meta.event_count} 个事件 / ${(j.meta.deck_count || 0)} 张卡组`);
    } catch (e) {
      $('#rpSummary').innerHTML = '<div class="rp-err">❌ 请求失败</div>';
    }
  }

  function renderReplaySummary() {
    const m = REPLAY.meta || {};
    $('#rpSummary').innerHTML = `
      <div class="rp-stat-row">
        <span>玩家：<b>${esc((m.players || []).join(' / ') || '—')}</b></span>
        <span>卡组：<b>${m.deck_count || 0}</b>张</span>
        <span>副卡组：<b>${m.side_count || 0}</b>张</span>
        <span>事件：<b>${m.event_count || 0}</b>个</span>
        <span>格式：<b>${esc(m.format || '—')}</b></span>
      </div>`;
  }

  function renderReplayCanvas() {
    const evs = (REPLAY && REPLAY.events) || [];
    const playerNames = (REPLAY && REPLAY.meta && REPLAY.meta.players) || [];
    if (!evs.length) {
      $('#rpSummary').innerHTML += '<div class="rp-empty">没有解析到任何事件（回放文件可能不完整）</div>';
      return;
    }

    // 按回合分组；回合内按阶段分组。
    // phase 事件只当「组标题」，其他事件归到当前阶段（不是单独开一个组）
    const turns = [];
    let cur = null;
    const phaseOf = { 4: '主要', 8: '战斗', 16: '主要2' };
    for (const ev of evs) {
      if (ev.type === 'turn') {
        cur = { turn: ev.turn, player: ev.player, phases: [], active: null };
        turns.push(cur);
        continue;
      }
      if (!cur) {
        cur = { turn: 0, player: -1, phases: [], active: null };
        turns.push(cur);
      }
      if (ev.type === 'phase') {
        const ph = ev.phase;
        let g = cur.phases.find(p => p.phase === ph);
        if (!g) {
          g = { phase: ph, name: phaseOf[ph] || ev.phase_name || ('阶段' + ph), events: [] };
          cur.phases.push(g);
        }
        cur.active = g;
        continue;
      }
      if (!cur.active) {
        cur.active = { phase: 0, name: '回合开始', events: [] };
        cur.phases.push(cur.active);
      }
      cur.active.events.push(ev);
    }
    // 丢掉没有事件的空阶段
    for (const t of turns) t.phases = t.phases.filter(p => p.events.length);

    const pname = (idx) => playerNames[idx] || (idx === 0 ? '玩家A' : idx === 1 ? '玩家B' : '');

    const nodeHTML = (ev) => {
      if (ev.type === 'summon') {
        const c = ev.card || {};
        return `<div class="rp-ev rp-ev-card" title="${esc(c.name || '')}">
          <img src="/img/${ev.card_id}.jpg" alt="" loading="lazy" onerror="this.remove()">
          <div><b>${esc(c.name || '#' + ev.card_id)}</b>
            <span class="rp-ev-kind">${esc(ev.kind || '召唤')}</span></div>
        </div>`;
      }
      if (ev.type === 'damage') {
        return `<div class="rp-ev rp-ev-dmg" data-player="${ev.player}">
          <span class="rp-ev-badge" data-player="${ev.player}">${esc(pname(ev.player))}</span>
          <span>受 ${ev.amount} 点伤害</span></div>`;
      }
      if (ev.type === 'draw') {
        return `<div class="rp-ev rp-ev-draw" data-player="${ev.player}">
          <span class="rp-ev-badge" data-player="${ev.player}">${esc(pname(ev.player))}</span>
          <span>抽卡 +${ev.count}</span></div>`;
      }
      if (ev.type === 'recover') {
        return `<div class="rp-ev rp-ev-draw" data-player="${ev.player}">
          <span class="rp-ev-badge" data-player="${ev.player}">${esc(pname(ev.player))}</span>
          <span>回复 ${ev.amount}</span></div>`;
      }
      if (ev.type === 'win') {
        return `<div class="rp-ev rp-ev-win" data-player="${ev.player}">
          <b>${esc(pname(ev.player))}</b> 获胜！</div>`;
      }
      if (ev.type === 'phase') {
        return `<div class="rp-ev rp-ev-phase">→ ${esc(ev.phase_name || '阶段')}</div>`;
      }
      if (ev.type === 'start') {
        return `<div class="rp-ev rp-ev-phase">▶ 对局开始</div>`;
      }
      return `<div class="rp-ev">${esc(ev.type)}</div>`;
    };

    const turnHTML = (t) => {
      const pl = t.player >= 0 ? pname(t.player) : '—';
      return `<div class="rp-turn">
        <div class="rp-turn-h"><b>回合 ${t.turn}</b><span>${esc(pl)}</span></div>
        <div class="rp-turn-body">
          ${t.phases.map(p => `
            <div class="rp-phase">
              <div class="rp-phase-h">${esc(p.name)}</div>
              ${p.events.map(nodeHTML).join('')}
            </div>`).join('')}
        </div>
      </div>`;
    };

    const m = REPLAY.meta || {};
    const width = turns.length * 270 + 90;
    $('#rpCanvas').style.width = width + 'px';
    $('#rpCanvas').innerHTML = `
      <div class="rp-canvas-head">
        <b>回放全链路展开图</b>
        <span>回合 ${turns.length} · 事件 ${evs.length} · 卡组 ${m.deck_count || 0} 张</span>
      </div>
      <div class="rp-flow">${turns.map(turnHTML).join('<div class="rp-turn-arrow">▶</div>')}</div>`;

    $('#rpCanvasOverlay').classList.add('open');
    document.body.style.overflow = 'hidden';
    bindCanvasPan('#rpCanvasView', '#rpCanvas');
  }

  /* ---------------------------------------------------------- 画布拖动/缩放 */
  function bindCanvasPan(vpSel = '#ftkCanvasView', cvSel = '#ftkCanvas') {
    const vp = $(vpSel), cv = $(cvSel);
    if (!vp || !cv) return;
    if (vp.__panned) return;          // 按元素判断：同一容器只绑一次，重绘后是新元素会重新绑
    vp.__panned = true;

    let ox = 0, oy = 0, z = 1;
    let drag = false, sx = 0, sy = 0, sox = 0, soy = 0;
    const apply = () => {
      cv.style.transformOrigin = '0 0';
      cv.style.transform = `translate3d(${ox}px,${oy}px,0) scale(${z})`;
    };

    vp.addEventListener('pointerdown', (e) => {
      drag = true; sx = e.clientX; sy = e.clientY; sox = ox; soy = oy;
      vp.setPointerCapture(e.pointerId);
    });
    vp.addEventListener('pointermove', (e) => {
      if (!drag) return;
      ox = sox + (e.clientX - sx); oy = soy + (e.clientY - sy);
      apply();
    });
    const up = (e) => { drag = false; try { vp.releasePointerCapture(e.pointerId); } catch (_) { } };
    vp.addEventListener('pointerup', up);
    vp.addEventListener('pointercancel', up);

    let raf = 0;
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const step = Math.exp(-e.deltaY * 0.0021);
        z = Math.max(0.2, Math.min(4, z * step));
        apply();
      });
    }, { passive: false });

    vp.addEventListener('dblclick', () => { ox = 0; oy = 0; z = 1; apply(); });
  }

  /* ---------------------------------------------------------- 绑定 */
  function init() {
    el.overlay = $('#ftkOverlay');
    if (!el.overlay) return;
    el.path = $('#ftkPath');
    el.fps = $('#ftkFps');
    el.noimg = $('#ftkNoImg');
    el.prog = $('#ftkProg');
    el.bar = $('#ftkBar');
    el.log = $('#ftkLog');
    el.result = $('#ftkResult');
    el.videos = $('#ftkVideos');

    $('#ftkBtn')?.addEventListener('click', openPanel);
    $('#ftkClose')?.addEventListener('click', closePanel);
    el.overlay.addEventListener('click', (e) => { if (e.target === el.overlay) closePanel(); });
    $('#ftkStart')?.addEventListener('click', startAnalyze);
    $('#ftkPick')?.addEventListener('click', () => $('#ftkFile')?.click());
    $('#ftkFile')?.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      toast('i', `浏览器拿不到完整路径：把「${f.name}」放进 ftk/ 目录，或直接粘贴路径`);
      loadVideoList();
    });

    $('#ydkParse')?.addEventListener('click', parseYdk);
    $('#ydkPath')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') parseYdk(); });
    $('#ydkOpen')?.addEventListener('click', openYdkCanvas);
    $('#ydkCanvasClose')?.addEventListener('click', closeYdkCanvas);
    $('#ydkCanvasOverlay')?.addEventListener('click', (e) => {
      if (e.target.id === 'ydkCanvasOverlay') closeYdkCanvas();
    });

    $('#rpParse')?.addEventListener('click', parseReplay);
    $('#rpPath')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') parseReplay(); });

    $('#rpCanvasClose')?.addEventListener('click', closeReplayCanvas);
    $('#rpCanvasOverlay')?.addEventListener('click', (e) => {
      if (e.target.id === 'rpCanvasOverlay') closeReplayCanvas();
    });

    $('#ftkCanvasClose')?.addEventListener('click', () => {
      $('#ftkCanvasOverlay').classList.remove('open');
      document.body.style.overflow = el.overlay.classList.contains('open') ? 'hidden' : '';
    });
    $('#ftkCanvasOverlay')?.addEventListener('click', (e) => {
      if (e.target.id === 'ftkCanvasOverlay') {
        $('#ftkCanvasOverlay').classList.remove('open');
        document.body.style.overflow = el.overlay.classList.contains('open') ? 'hidden' : '';
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if ($('#ydkCanvasOverlay')?.classList.contains('open')) { closeYdkCanvas(); return; }
      if ($('#rpCanvasOverlay')?.classList.contains('open')) { closeReplayCanvas(); return; }
      if ($('#ftkCanvasOverlay')?.classList.contains('open')) {
        $('#ftkCanvasOverlay').classList.remove('open');
        document.body.style.overflow = el.overlay.classList.contains('open') ? 'hidden' : '';
        return;
      }
      if (el.overlay.classList.contains('open')) closePanel();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.FTK = { open: openPanel, loadResult };
})();
