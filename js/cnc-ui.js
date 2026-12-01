/* 手机CAD · CNC 加工面板交互 */
(function (global) {
  'use strict';

  var C = global.CADCNC;
  var S = global.CADCNCSim;
  var App = null;
  var ui = {
    job: null,
    sim: null,
    raf: 0,
    lastT: 0,
    acc: 0,
    open: false,
    sec: 'tool',
    seeking: false,
    pointers: {},
    pinch: 0,
    inited: false
  };

  var FIELDS = [
    ['cncDia', 'tool', 'dia'],
    ['cncFlute', 'tool', 'flute'],
    ['cncShank', 'tool', 'shank'],
    ['cncSafeZ', 'tool', 'safeZ'],
    ['cncFeed', 'tool', 'feed'],
    ['cncPlunge', 'tool', 'plunge'],
    ['cncSpindle', 'tool', 'spindle'],
    ['cncToolNo', 'tool', 'toolNo'],
    ['cncProgramNo', 'tool', 'programNo'],
    ['cncMargin', 'stock', 'margin'],
    ['cncThickness', 'stock', 'thickness'],
    ['cncStepover', 'face', 'stepoverPct'],
    ['cncKeepAllowance', 'face', 'keepAllowance'],
    ['cncFaceAngle', 'face', 'angle'],
    ['cncFaceDepth', 'face', 'depth'],
    ['cncFaceAp', 'face', 'ap'],
    ['cncLeadR', 'face', 'leadR'],
    ['cncOffset', 'contour', 'offset'],
    ['cncContourDepth', 'contour', 'depth'],
    ['cncContourAp', 'contour', 'ap'],
    ['cncArcR', 'contour', 'arcR']
  ];

  function $(id) { return document.getElementById(id); }
  function toast(msg) { if (App && App.toast) App.toast(msg); }
  function isNum(v) { return isFinite(Number(v)); }

  function fillInputs(p) {
    FIELDS.forEach(function (f) {
      var el = $(f[0]);
      if (el) el.value = p[f[1]][f[2]];
    });
    $('cncFaceOn').checked = !!p.face.on;
    $('cncContourOn').checked = !!p.contour.on;
    $('cncHoles').checked = !!p.contour.holes;
    $('cncFaceClimb').value = p.face.climb ? '1' : '0';
    $('cncContourClimb').value = p.contour.climb ? '1' : '0';
    $('cncLead').value = p.face.lead;
    var fm = $('cncFaceMode');
    if (fm) fm.value = p.face.mode;
  }

  function readInputs() {
    var p = C.mergeParams(null);
    FIELDS.forEach(function (f) {
      var el = $(f[0]);
      if (el) p[f[1]][f[2]] = isNum(el.value) ? Number(el.value) : p[f[1]][f[2]];
    });
    p.face.on = $('cncFaceOn').checked;
    p.contour.on = $('cncContourOn').checked;
    p.contour.holes = $('cncHoles').checked;
    p.face.climb = $('cncFaceClimb').value === '1';
    p.contour.climb = $('cncContourClimb').value === '1';
    p.face.lead = $('cncLead').value;
    var fm = $('cncFaceMode');
    if (fm) p.face.mode = fm.value;
    return C.mergeParams(p);
  }

  function expandGroups(list) {
    var out = [];
    (list || []).forEach(function (e) {
      if (!e) return;
      if (e.type === 'group') out = out.concat(expandGroups(e.children || []));
      else out.push(e);
    });
    return out;
  }

  function collectTargets() {
    var selected = App.model.selectedEntities ? App.model.selectedEntities() : [];
    selected = expandGroups(selected);
    var context = App.model.allEntities ? App.model.allEntities() : App.model.entities;
    context = expandGroups(context).filter(function (e) {
      return ['point', 'dim'].indexOf(e.type) < 0;
    });
    if (selected.length) {
      return { entities: selected, source: 'selected', count: selected.length, contextEntities: context };
    }
    var all = context.filter(function (e) { return e.type !== 'region'; });
    return { entities: all, source: 'all', count: all.length, contextEntities: context };
  }

  function updateTarget() {
    var t = collectTargets();
    var el = $('cncTarget');
    if (!el) return;
    var base = t.source === 'selected' ? '已选 ' + t.count + ' 个图元' : '自动全部 ' + t.count + ' 个图元';
    if (ui.job && ui.job.regions.length) {
      var st = ui.job.stock;
      base += ' · 区域 ' + ui.job.regions.length +
        ' · 毛坯 ' + Math.round(st.x2 - st.x1) + '×' + Math.round(st.y2 - st.y1) + 'mm';
    }
    el.textContent = '目标：' + base;
  }

  function renderIssues(issues) {
    var box = $('cncIssues');
    if (!box) return;
    box.innerHTML = '';
    if (!issues || !issues.length) {
      var ok = document.createElement('div');
      ok.className = 'cnc-issue info';
      ok.textContent = '校验通过：未发现过切或碰撞风险';
      box.appendChild(ok);
      return;
    }
    var order = { error: 0, warn: 1, info: 2 };
    issues.slice().sort(function (a, b) { return order[a.level] - order[b.level]; })
      .forEach(function (it) {
        var d = document.createElement('div');
        d.className = 'cnc-issue ' + it.level;
        d.textContent = (it.level === 'error' ? '错误：' : it.level === 'warn' ? '警告：' : '提示：') + it.msg;
        box.appendChild(d);
      });
  }

  function setSection(sec) {
    ui.sec = sec;
    Array.prototype.forEach.call(document.querySelectorAll('#cncTabs .cnc-tab'), function (b) {
      b.classList.toggle('active', b.dataset.sec === sec);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#cncBody .cnc-sec'), function (s) {
      s.classList.toggle('active', s.dataset.sec === sec);
    });
    if (sec === 'sim') {
      resizeSim();
      if (ui.sim) setSimMode(ui.sim.mode || '3d');
      else updateSimHints();
      drawSim();
    }
  }

  function resizeSim() {
    var canvas = $('cncSimCanvas');
    if (!canvas) return;
    var w = canvas.clientWidth || 300;
    var h = canvas.clientHeight || 240;
    var dpr = Math.min(2, global.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas._dpr = dpr;
    canvas._w = w;
    canvas._h = h;
  }

  function drawSim() {
    var canvas = $('cncSimCanvas');
    if (!canvas || !ui.sim) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var w = canvas._w || canvas.clientWidth;
    var h = canvas._h || canvas.clientHeight;
    ctx.setTransform(canvas._dpr || 1, 0, 0, canvas._dpr || 1, 0, 0);
    if (ui.sim.mode === '2d') S.render2D(ui.sim, ctx, w, h);
    else S.render(ui.sim, ctx, w, h);
  }

  function setSimMode(mode) {
    if (!ui.sim) return;
    ui.sim.mode = mode === '2d' ? '2d' : '3d';
    Array.prototype.forEach.call(document.querySelectorAll('[data-cnc-mode]'), function (b) {
      b.classList.toggle('active', b.dataset.cncMode === ui.sim.mode);
    });
    updateSimHints();
    drawSim();
  }

  function updateSimHints() {
    var box = $('cncSimHints');
    if (!box) return;
    box.innerHTML = '';
    var c = ui.sim && ui.sim.collisions;
    function item(level, text) {
      var d = document.createElement('div');
      d.className = 'cnc-issue ' + level;
      d.textContent = text;
      box.appendChild(d);
    }
    if (!ui.sim) {
      var d0 = document.createElement('div');
      d0.className = 'cnc-issue info';
      d0.textContent = '暂无刀路，请先点击“生成刀路”';
      box.appendChild(d0);
      return;
    }
    if (!c || !c.count) {
      item('info', '未检测到刀路碰撞风险');
      return;
    }
    if (c.keep > 0) item('error', '碰撞提示：刀心进入红色保留区 ' + c.keep + ' 处');
    if (c.overcut > 0) item('warn', '碰撞提示：作业范围边缘过切 ' + c.overcut + ' 处');
    if (c.bounds > 0) item('warn', '碰撞提示：超出毛坯范围 ' + c.bounds + ' 处');
    item('info', '共 ' + c.count + ' 个风险点，2D 视图中以彩色圆点标出');
  }

  function updateSimUI() {
    if (!ui.sim) return;
    var info = $('cncSimInfo');
    if (info) info.textContent = Math.round(ui.sim.progress * 100) + '%';
    var seek = $('cncSeek');
    if (seek && !ui.seeking) seek.value = String(Math.round(ui.sim.progress * 1000));
    var play = $('cncPlay');
    if (play) play.textContent = ui.sim.playing ? '暂停' : '播放';
  }

  function loop(t) {
    ui.raf = requestAnimationFrame(loop);
    if (!ui.open) return;
    if (t - ui.lastT < 33) return;
    var dt = Math.min(0.1, (t - ui.lastT) / 1000);
    ui.lastT = t;
    if (ui.sim && ui.sec === 'sim') {
      S.advance(ui.sim, dt);
      drawSim();
      updateSimUI();
    }
  }

  function startLoop() {
    if (ui.raf) return;
    ui.lastT = performance.now();
    ui.raf = requestAnimationFrame(loop);
  }

  function stopLoop() {
    if (ui.raf) cancelAnimationFrame(ui.raf);
    ui.raf = 0;
  }

  function generate(showToast) {
    try {
      var p = readInputs();
      C.saveParams(p);
      var t = collectTargets();
      var entCount = t.entities.length;
      if (!entCount) {
        ui.job = null;
        ui.sim = null;
        renderIssues([{ level: 'error', code: 'empty', msg: '画布中没有可加工的图元' }]);
        $('cncGcode').value = '';
        $('cncExport').disabled = true;
        updateTarget();
        if (showToast) toast('画布中没有可加工的图元');
        return;
      }
      ui.job = C.buildJob(t.entities, p, { source: t.source, count: t.count, contextEntities: t.contextEntities });
      renderIssues(ui.job.issues);
      $('cncGcode').value = ui.job.gcode;
      $('cncExport').disabled = !ui.job.canExport;
      ui.sim = ui.job.paths.length ? S.create(ui.job, { maxCell: 96 }) : null;
      if (ui.sim) {
        ui.sim.showPath = $('cncShowPath').checked;
        var mm = document.querySelector('[data-cnc-mode].active');
        ui.sim.mode = mm ? mm.dataset.cncMode : '3d';
      }
      updateSimHints();
      resizeSim();
      updateSimUI();
      drawSim();
      updateTarget();
      if (showToast) {
        var errs = ui.job.issues.filter(function (i) { return i.level === 'error'; }).length;
        var warns = ui.job.issues.filter(function (i) { return i.level === 'warn'; }).length;
        if (errs) toast('生成完成，但存在 ' + errs + ' 个错误，已禁止导出');
        else toast('刀路生成完成' + (warns ? '（' + warns + ' 条警告）' : ''));
      }
    } catch (err) {
      renderIssues([{ level: 'error', code: 'gen', msg: '生成失败：' + err.message }]);
      $('cncExport').disabled = true;
      if (showToast) toast('生成失败：' + err.message);
    }
  }

  function exportFile() {
    if (!ui.job || !ui.job.canExport) {
      toast('存在校验错误，无法导出');
      return;
    }
    var text = ui.job.gcode;
    var name = 'cnc-O' + String(ui.job.tool.programNo).padStart(4, '0') + '-' +
      new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12) + '.nc';
    try {
      var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 500);
      toast('已导出 ' + name);
    } catch (e) {
      toast('导出失败，请复制内容');
    }
  }

  function copyGcode() {
    var ta = $('cncGcode');
    if (!ta || !ta.value) { toast('暂无可复制的 G 代码'); return; }
    try {
      ta.removeAttribute('readonly');
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      var ok = document.execCommand && document.execCommand('copy');
      ta.setAttribute('readonly', 'readonly');
      if (ok) toast('G 代码已复制');
      else toast('复制失败，请长按选择文本');
    } catch (e) {
      ta.setAttribute('readonly', 'readonly');
      toast('复制失败，请长按选择文本');
    }
  }

  function open(app) {
    if (app) App = app;
    if (!App) return;
    ui.open = true;
    $('cncModal').classList.remove('hidden');
    var p = C.loadParams();
    fillInputs(p);
    setSection(ui.sec);
    generate(false);
    setSection(ui.sec);
    resizeSim();
    startLoop();
  }

  function close() {
    ui.open = false;
    $('cncModal').classList.add('hidden');
    stopLoop();
    if (ui.sim) ui.sim.playing = false;
  }

  function bindCanvas() {
    var canvas = $('cncSimCanvas');
    if (!canvas) return;
    function dist2(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
    canvas.addEventListener('pointerdown', function (e) {
      if (!ui.sim) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      ui.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
      var ids = Object.keys(ui.pointers);
      if (ids.length === 2) {
        var a = ui.pointers[ids[0]], b = ui.pointers[ids[1]];
        ui.pinch = dist2(a, b);
      }
    });
    canvas.addEventListener('pointermove', function (e) {
      if (!ui.sim || !ui.pointers[e.pointerId]) return;
      e.preventDefault();
      var ids = Object.keys(ui.pointers);
      if (ids.length === 1) {
        var last = ui.pointers[e.pointerId];
        if (ui.sim.mode !== '2d') S.rotate(ui.sim, (e.clientX - last.x) * 0.012, (e.clientY - last.y) * 0.01);
        ui.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
        drawSim();
      } else if (ids.length === 2) {
        ui.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
        var a = ui.pointers[ids[0]], b = ui.pointers[ids[1]];
        var d = dist2(a, b);
        if (ui.pinch > 0) {
          ui.sim.zoom = Math.max(0.4, Math.min(3, ui.sim.zoom * d / ui.pinch));
        }
        ui.pinch = d;
        drawSim();
      }
    });
    function up(e) {
      delete ui.pointers[e.pointerId];
      ui.pinch = 0;
    }
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('pointerleave', up);
  }

  function init(app) {
    App = app;
    if (ui.inited) return;
    ui.inited = true;

    $('cncClose').addEventListener('click', close);
    $('cncModal').addEventListener('click', function (e) {
      if (e.target && e.target.id === 'cncModal') close();
    });
    Array.prototype.forEach.call(document.querySelectorAll('#cncTabs .cnc-tab'), function (b) {
      b.addEventListener('click', function () { setSection(b.dataset.sec); });
    });
    $('cncGenerate').addEventListener('click', function () { generate(true); });
    $('cncValidate').addEventListener('click', function () {
      generate(false);
      if (!ui.job) return;
      var errs = ui.job.issues.filter(function (i) { return i.level === 'error'; }).length;
      if (errs) toast('校验未通过：' + errs + ' 个错误');
      else toast('校验通过，可安全导出');
      setSection('gcode');
    });
    $('cncSimBtn').addEventListener('click', function () {
      if (!ui.sim) generate(false);
      setSection('sim');
      if (ui.sim) { ui.sim.playing = true; updateSimUI(); }
    });
    $('cncExport').addEventListener('click', exportFile);
    $('cncPlay').addEventListener('click', function () {
      if (!ui.sim) return;
      if (!ui.sim.playing && ui.sim.progress >= 1) S.reset(ui.sim);
      ui.sim.playing = !ui.sim.playing;
      updateSimUI();
    });
    $('cncSimReset').addEventListener('click', function () {
      if (!ui.sim) return;
      S.reset(ui.sim);
      updateSimUI();
      drawSim();
    });
    $('cncSpeed').addEventListener('change', function () {
      if (ui.sim) ui.sim.speed = Number($('cncSpeed').value) || 1;
    });
    var seek = $('cncSeek');
    seek.addEventListener('pointerdown', function () { ui.seeking = true; });
    seek.addEventListener('input', function () {
      if (!ui.sim) return;
      ui.sim.playing = false;
      S.seek(ui.sim, Number(seek.value) / 1000);
      updateSimUI();
      drawSim();
    });
    seek.addEventListener('change', function () { ui.seeking = false; });
    Array.prototype.forEach.call(document.querySelectorAll('[data-cnc-view]'), function (b) {
      b.addEventListener('click', function () {
        if (!ui.sim) return;
        S.setView(ui.sim, b.dataset.cncView);
        drawSim();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-cnc-mode]'), function (b) {
      b.addEventListener('click', function () { setSimMode(b.dataset.cncMode); });
    });
    $('cncShowPath').addEventListener('change', function () {
      if (ui.sim) { ui.sim.showPath = $('cncShowPath').checked; drawSim(); }
    });

    // G 代码复制入口
    var sec = document.querySelector('.cnc-sec[data-sec="gcode"]');
    if (sec) {
      var bar = document.createElement('div');
      bar.className = 'cnc-sim-bar';
      var cp = document.createElement('button');
      cp.type = 'button';
      cp.className = 'mini';
      cp.textContent = '复制内容';
      cp.addEventListener('click', copyGcode);
      bar.appendChild(cp);
      sec.appendChild(bar);
    }

    bindCanvas();
    window.addEventListener('resize', function () {
      if (ui.open) { resizeSim(); drawSim(); }
    });
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && ui.open) close();
    });

    fillInputs(C.loadParams());
  }

  global.CADCNCUI = { init: init, open: open, close: close, generate: generate };
})(typeof window !== 'undefined' ? window : globalThis);
