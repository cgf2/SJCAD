/* 手机CAD · CNC 2.5D 高度图模拟与三维投影渲染 */
(function (global) {
  'use strict';

  var C = global.CADCNC;
  var TAU = Math.PI * 2;
  var DEG = Math.PI / 180;

  var COLOR_TOP = [207, 216, 227];
  var COLOR_DEEP = [52, 74, 96];

  function create(job, opts) {
    opts = opts || {};
    var stock = job.stock;
    var w = Math.max(1, stock.x2 - stock.x1);
    var d = Math.max(1, stock.y2 - stock.y1);
    var maxCell = opts.maxCell || 96;
    var cell = Math.max(w, d) / maxCell;
    var nx = Math.max(2, Math.ceil(w / cell));
    var ny = Math.max(2, Math.ceil(d / cell));
    nx = Math.min(nx, maxCell);
    ny = Math.min(ny, maxCell);
    cell = Math.max(w / nx, d / ny);
    var sim = {
      job: job,
      stock: stock,
      nx: nx, ny: ny, cell: cell,
      h: new Float32Array(nx * ny),
      r: job.tool.dia / 2,
      depth: Math.max(0.1, stock.topZ - stock.bottomZ),
      samples: buildSamples(job, Math.max(0.2, Math.min(1, job.tool.dia / 6))),
      cursor: 0,
      progress: 0,
      playing: false,
      speed: 1,
      mode: opts.mode || '3d',
      yaw: -35 * DEG,
      pitch: 35 * DEG,
      zoom: 1,
      showPath: true,
      tool: null,
      collisions: null,
      _order: null,
      _viewKey: ''
    };
    reset(sim);
    sim.collisions = detectCollisions(sim);
    return sim;
  }

  function lineSamples(prev, mv, step) {
    var L = Math.hypot(mv.x - prev.x, mv.y - prev.y, mv.z - prev.z);
    var count = Math.max(1, Math.ceil(L / step));
    var out = [];
    for (var i = 1; i <= count; i++) {
      var t = i / count;
      out.push({
        x: prev.x + (mv.x - prev.x) * t,
        y: prev.y + (mv.y - prev.y) * t,
        z: prev.z + (mv.z - prev.z) * t
      });
    }
    return out;
  }

  function buildSamples(job, step) {
    var out = [];
    job.paths.forEach(function (path) {
      var prev = null;
      path.moves.forEach(function (mv) {
        var cut = mv.m === 'feed' || mv.m === 'arcCW' || mv.m === 'arcCCW';
        if (prev) {
          var arr = cut ? C.moveSamples(prev, mv, step) : lineSamples(prev, mv, step);
          arr.forEach(function (p) {
            out.push({
              x: p.x, y: p.y, z: p.z, cut: cut,
              kind: path.kind, loose: !!mv.loose, forced: !!mv.forced
            });
          });
        }
        prev = { x: mv.x, y: mv.y, z: mv.z };
      });
    });
    if (!out.length) {
      out.push({ x: job.stock.x1, y: job.stock.y1, z: 0, cut: false, kind: '', loose: false, forced: false });
    }
    return out;
  }

  /** 2D 刀路碰撞检测：越界 / 进入保留区 / 作业范围过切 */
  function detectCollisions(sim) {
    var job = sim.job, st = sim.stock, r = sim.r;
    var p = (job && job.params) || {};
    var keepExp = null;
    if (job && job.rules && job.rules.hasRules && job.rules.keep && job.rules.keep.length) {
      var keepM = r + Math.max(0, (p.face && p.face.keepAllowance) || 0);
      // 与校验保持一致：边界处再内缩 0.02，避免刀路恰好贴边被误判为碰撞
      if (keepM > 0.02) keepExp = C.keepPolygons(job.rules.keep, keepM - 0.02);
    }
    var regions = (job && job.regions) || [];
    var list = [];
    var byType = { bounds: 0, keep: 0, overcut: 0 };
    sim.samples.forEach(function (s) {
      if (!s.cut) return;
      if (s.x < st.x1 - 1e-6 || s.x > st.x2 + 1e-6 ||
        s.y < st.y1 - 1e-6 || s.y > st.y2 + 1e-6 || s.z < st.bottomZ + 1e-6) {
        byType.bounds++; list.push({ x: s.x, y: s.y, type: 'bounds' }); return;
      }
      if (keepExp && C.insidePolys(s, keepExp)) {
        byType.keep++; list.push({ x: s.x, y: s.y, type: 'keep' }); return;
      }
      if (s.kind !== 'face' || s.loose || s.forced) return;
      var ok = false;
      for (var i = 0; i < regions.length; i++) {
        var reg = regions[i];
        if (!C.pointInPoly(s, reg.outer)) continue;
        if (C.distToLoop(s, reg.outer) < r - 0.15) break;
        var holeBad = false;
        for (var k = 0; k < (reg.holes || []).length; k++) {
          if (C.distToLoop(s, reg.holes[k]) < r - 0.15) { holeBad = true; break; }
        }
        if (!holeBad) ok = true;
        break;
      }
      if (!ok) { byType.overcut++; list.push({ x: s.x, y: s.y, type: 'overcut' }); }
    });
    var compact = [];
    var stride = Math.max(1, Math.floor(list.length / 160));
    for (var i = 0; i < list.length; i += stride) compact.push(list[i]);
    return {
      list: compact,
      count: list.length,
      bounds: byType.bounds,
      keep: byType.keep,
      overcut: byType.overcut
    };
  }

  function reset(sim) {
    sim.h.fill(0);
    sim.cursor = 0;
    sim.progress = 0;
    sim.playing = false;
    var s0 = sim.samples[0];
    if (s0 && s0.cut) carve(sim, s0.x, s0.y, s0.z);
    sim.tool = { x: s0.x, y: s0.y, z: s0.z };
  }

  function carve(sim, x, y, z) {
    var stock = sim.stock;
    var r = sim.r, cell = sim.cell;
    var i0 = Math.floor((x - r - stock.x1) / cell) - 1;
    var i1 = Math.ceil((x + r - stock.x1) / cell) + 1;
    var j0 = Math.floor((y - r - stock.y1) / cell) - 1;
    var j1 = Math.ceil((y + r - stock.y1) / cell) + 1;
    i0 = Math.max(0, i0); j0 = Math.max(0, j0);
    i1 = Math.min(sim.nx - 1, i1); j1 = Math.min(sim.ny - 1, j1);
    var r2 = r * r;
    for (var j = j0; j <= j1; j++) {
      var cy = stock.y1 + (j + 0.5) * cell;
      for (var i = i0; i <= i1; i++) {
        var cx = stock.x1 + (i + 0.5) * cell;
        var dx = cx - x, dy = cy - y;
        if (dx * dx + dy * dy > r2) continue;
        var idx = j * sim.nx + i;
        if (z < sim.h[idx]) sim.h[idx] = z;
      }
    }
  }

  function applySample(sim, s) {
    if (s.cut) carve(sim, s.x, s.y, s.z);
  }

  function seek(sim, ratio) {
    var n = sim.samples.length;
    var target = Math.max(0, Math.min(n - 1, Math.round(ratio * (n - 1))));
    if (target < Math.floor(sim.cursor)) reset(sim);
    var start = Math.floor(sim.cursor);
    for (var i = start + 1; i <= target; i++) applySample(sim, sim.samples[i]);
    sim.cursor = target;
    sim.progress = n > 1 ? target / (n - 1) : 1;
    var s = sim.samples[target];
    sim.tool = { x: s.x, y: s.y, z: s.z };
  }

  function advance(sim, dt) {
    if (!sim.playing) return;
    var n = sim.samples.length;
    var rate = 160 * sim.speed; // 采样点/秒（视觉速度）
    var target = Math.min(n - 1, sim.cursor + dt * rate);
    var from = Math.floor(sim.cursor);
    var to = Math.floor(target);
    for (var i = from + 1; i <= to; i++) applySample(sim, sim.samples[i]);
    sim.cursor = target;
    sim.progress = n > 1 ? target / (n - 1) : 1;
    var a = sim.samples[Math.floor(target)];
    var b = sim.samples[Math.min(n - 1, Math.floor(target) + 1)];
    var f = target - Math.floor(target);
    sim.tool = {
      x: a.x + (b.x - a.x) * f,
      y: a.y + (b.y - a.y) * f,
      z: a.z + (b.z - a.z) * f
    };
    if (target >= n - 1) sim.playing = false;
  }

  function getHeightAt(sim, x, y) {
    var i = Math.floor((x - sim.stock.x1) / sim.cell);
    var j = Math.floor((y - sim.stock.y1) / sim.cell);
    i = Math.max(0, Math.min(sim.nx - 1, i));
    j = Math.max(0, Math.min(sim.ny - 1, j));
    return sim.h[j * sim.nx + i];
  }

  /* ---------- 视角 ---------- */
  function setView(sim, preset) {
    if (preset === 'top') { sim.yaw = 0; sim.pitch = 89.9 * DEG; }
    else if (preset === 'front') { sim.yaw = 0; sim.pitch = 2 * DEG; }
    else { sim.yaw = -35 * DEG; sim.pitch = 35 * DEG; }
    sim._order = null;
  }

  function rotate(sim, dyaw, dpitch) {
    sim.yaw += dyaw;
    sim.pitch = Math.max(2 * DEG, Math.min(89.9 * DEG, sim.pitch + dpitch));
    sim._order = null;
  }

  function makeProjector(sim, w, h) {
    var st = sim.stock;
    var cx = (st.x1 + st.x2) / 2;
    var cy = (st.y1 + st.y2) / 2;
    var cz = (st.topZ + st.bottomZ) / 2;
    var cyaw = Math.cos(sim.yaw), syaw = Math.sin(sim.yaw);
    var cp = Math.cos(sim.pitch), sp = Math.sin(sim.pitch);
    function raw(x, y, z) {
      var dx = x - cx, dy = y - cy, dz = z - cz;
      var xr = dx * cyaw - dy * syaw;
      var yr = dx * syaw + dy * cyaw;
      return {
        x: xr,
        y: -(dz * cp - yr * sp),
        d: yr * cp + dz * sp
      };
    }
    // 以毛坯 8 角点自动取景
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    [[st.x1, st.y1, st.topZ], [st.x2, st.y1, st.topZ], [st.x2, st.y2, st.topZ], [st.x1, st.y2, st.topZ],
    [st.x1, st.y1, st.bottomZ], [st.x2, st.y1, st.bottomZ], [st.x2, st.y2, st.bottomZ], [st.x1, st.y2, st.bottomZ]]
      .forEach(function (c) {
        var p = raw(c[0], c[1], c[2]);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      });
    var pad = 18;
    var scale = Math.min((w - pad * 2) / Math.max(1e-6, maxX - minX), (h - pad * 2) / Math.max(1e-6, maxY - minY)) * sim.zoom;
    var ox = w / 2 - (minX + maxX) / 2 * scale;
    var oy = h / 2 - (minY + maxY) / 2 * scale;
    return function (x, y, z) {
      var p = raw(x, y, z);
      return { x: ox + p.x * scale, y: oy + p.y * scale, d: p.d };
    };
  }

  function colorFor(sim, z) {
    var t = Math.max(0, Math.min(1, (sim.stock.topZ - z) / sim.depth));
    var r = Math.round(COLOR_TOP[0] + (COLOR_DEEP[0] - COLOR_TOP[0]) * t);
    var g = Math.round(COLOR_TOP[1] + (COLOR_DEEP[1] - COLOR_TOP[1]) * t);
    var b = Math.round(COLOR_TOP[2] + (COLOR_DEEP[2] - COLOR_TOP[2]) * t);
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  function cellOrder(sim, project) {
    var key = sim.nx + 'x' + sim.ny + '@' + sim.yaw.toFixed(4) + ',' + sim.pitch.toFixed(4) + ',' + sim.zoom.toFixed(3);
    if (sim._order && sim._viewKey === key) return sim._order;
    var stride = Math.max(1, Math.ceil(Math.max(sim.nx, sim.ny) / 56));
    var list = [];
    for (var j = 0; j < sim.ny; j += stride) {
      for (var i = 0; i < sim.nx; i += stride) {
        var x = sim.stock.x1 + (i + 0.5) * sim.cell;
        var y = sim.stock.y1 + (j + 0.5) * sim.cell;
        var z = sim.h[j * sim.nx + i];
        var pc = project(x, y, sim.stock.topZ);
        list.push({ i: i, j: j, x: x, y: y, z: z, d: pc.d, s: stride });
      }
    }
    list.sort(function (a, b) { return b.d - a.d; });
    sim._order = list;
    sim._viewKey = key;
    return list;
  }

  function render(sim, ctx, w, h) {
    var project = makeProjector(sim, w, h);
    var st = sim.stock;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);

    // 毛坯底面与边框
    function quad(a, b, c, d, fill, stroke) {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.lineTo(d.x, d.y);
      ctx.closePath();
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke(); }
    }
    var B = [
      project(st.x1, st.y1, st.bottomZ), project(st.x2, st.y1, st.bottomZ),
      project(st.x2, st.y2, st.bottomZ), project(st.x1, st.y2, st.bottomZ)
    ];
    quad(B[0], B[1], B[2], B[3], '#1a2330', '#2a3441');

    // 高度图顶面
    var order = cellOrder(sim, project);
    order.forEach(function (c) {
      var hs = c.s * sim.cell / 2;
      var p1 = project(c.x - hs, c.y - hs, c.z);
      var p2 = project(c.x + hs, c.y - hs, c.z);
      var p3 = project(c.x + hs, c.y + hs, c.z);
      var p4 = project(c.x - hs, c.y + hs, c.z);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.lineTo(p3.x, p3.y); ctx.lineTo(p4.x, p4.y);
      ctx.closePath();
      ctx.fillStyle = colorFor(sim, c.z);
      ctx.fill();
      if (c.z < -0.05) {
        ctx.strokeStyle = 'rgba(10,16,24,0.18)';
        ctx.lineWidth = 0.6;
        ctx.stroke();
      }
    });

    // 毛坯顶部边框
    var T = [
      project(st.x1, st.y1, st.topZ), project(st.x2, st.y1, st.topZ),
      project(st.x2, st.y2, st.topZ), project(st.x1, st.y2, st.topZ)
    ];
    ctx.strokeStyle = 'rgba(120,150,180,0.7)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(T[0].x, T[0].y); ctx.lineTo(T[1].x, T[1].y);
    ctx.lineTo(T[2].x, T[2].y); ctx.lineTo(T[3].x, T[3].y); ctx.closePath();
    ctx.stroke();

    // 刀路（已完成部分高亮）
    if (sim.showPath && sim.samples.length > 1) {
      var n = sim.samples.length;
      var stride = Math.max(1, Math.floor(n / 1600));
      function strokeRange(from, to, color, width) {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        var started = false;
        for (var i = from; i <= to; i += stride) {
          var s = sim.samples[i];
          var p = project(s.x, s.y, s.z);
          if (!started) { ctx.moveTo(p.x, p.y); started = true; }
          else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }
      strokeRange(0, n - 1, 'rgba(80,170,220,0.28)', 1);
      strokeRange(0, Math.floor(sim.cursor), 'rgba(70,220,255,0.9)', 1.4);
    }

    // 刀具：仅显示一个与刀具直径完全一致的圆形（屏幕空间）
    if (sim.tool) {
      var tip = project(sim.tool.x, sim.tool.y, sim.tool.z);
      var ref = project(sim.tool.x + sim.r, sim.tool.y, sim.tool.z);
      var screenR = Math.hypot(ref.x - tip.x, ref.y - tip.y);
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, Math.max(1, screenR), 0, TAU);
      ctx.fillStyle = 'rgba(255,180,32,0.32)';
      ctx.fill();
      ctx.strokeStyle = '#ffb020';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // 视角信息
    ctx.fillStyle = 'rgba(139,152,168,0.9)';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('进度 ' + Math.round(sim.progress * 100) + '%  Z ' + sim.tool.z.toFixed(2) + 'mm', 10, h - 10);
  }

  /* ---------- 2D 刀路模拟 ---------- */
  function makePlanarView(sim, w, h) {
    var st = sim.stock;
    var pad = 16;
    var sw = Math.max(1e-6, st.x2 - st.x1);
    var sh = Math.max(1e-6, st.y2 - st.y1);
    var scale = Math.min((w - pad * 2) / sw, (h - pad * 2) / sh) * (sim.zoom || 1);
    var ox = w / 2 - sw * scale / 2;
    var oy = h / 2 - sh * scale / 2;
    return {
      scale: scale,
      x: function (x) { return ox + (x - st.x1) * scale; },
      y: function (y) { return oy + (st.y2 - y) * scale; }
    };
  }

  function tracePolys(ctx, view, regs) {
    (regs || []).forEach(function (reg) {
      var polys = [reg.outer].concat(reg.holes || []);
      polys.forEach(function (poly) {
        if (!poly || poly.length < 2) return;
        ctx.moveTo(view.x(poly[0].x), view.y(poly[0].y));
        for (var i = 1; i < poly.length; i++) ctx.lineTo(view.x(poly[i].x), view.y(poly[i].y));
        ctx.closePath();
      });
    });
  }

  function render2D(sim, ctx, w, h) {
    var st = sim.stock;
    var view = makePlanarView(sim, w, h);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);

    var px1 = view.x(st.x1), py1 = view.y(st.y2);
    var px2 = view.x(st.x2), py2 = view.y(st.y1);
    ctx.fillStyle = '#18222e';
    ctx.fillRect(px1, py1, px2 - px1, py2 - py1);

    var job = sim.job;
    if (job && job.rules && job.rules.hasRules) {
      ctx.beginPath(); tracePolys(ctx, view, job.rules.jobRange);
      ctx.fillStyle = 'rgba(88,158,220,0.10)'; ctx.fill('evenodd');
      ctx.beginPath(); tracePolys(ctx, view, job.rules.allowed);
      ctx.fillStyle = 'rgba(64,200,120,0.16)'; ctx.fill('evenodd');
      ctx.beginPath(); tracePolys(ctx, view, job.rules.keep);
      ctx.fillStyle = 'rgba(232,72,72,0.20)'; ctx.fill('evenodd');
      // 区域边框
      ctx.beginPath(); tracePolys(ctx, view, job.rules.keep);
      ctx.strokeStyle = 'rgba(255,110,110,0.75)'; ctx.lineWidth = 1.2; ctx.stroke();
      ctx.beginPath(); tracePolys(ctx, view, job.rules.jobRange);
      ctx.strokeStyle = 'rgba(120,170,220,0.5)'; ctx.lineWidth = 1; ctx.stroke();
    } else if (job && job.regions) {
      // 无颜色规则时也显示原始设计区域，便于直接核对刀路覆盖范围
      ctx.beginPath(); tracePolys(ctx, view, job.regions);
      ctx.fillStyle = 'rgba(88,158,220,0.10)'; ctx.fill('evenodd');
      ctx.strokeStyle = 'rgba(120,200,240,0.85)'; ctx.lineWidth = 1.2; ctx.stroke();
    }
    // 毛坯边框
    ctx.strokeStyle = 'rgba(120,150,180,0.75)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(px1, py1, px2 - px1, py2 - py1);

    var n = sim.samples.length;
    var stride = Math.max(1, Math.floor(n / 2400));
    // 按“切削 / 空走”分别绘制：空走用细虚线，避免被误认为交叉切削
    function strokeRange(upto, cutFlag, color, width, dash) {
      if (upto < 1) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash || []);
      ctx.beginPath();
      var started = false;
      for (var i = 1; i <= upto && i < n; i += stride) {
        var a = sim.samples[i - 1], b = sim.samples[i];
        if (!!a.cut !== cutFlag || !!b.cut !== cutFlag) { started = false; continue; }
        if (!started) { ctx.moveTo(view.x(a.x), view.y(a.y)); started = true; }
        ctx.lineTo(view.x(b.x), view.y(b.y));
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (sim.showPath && n > 1) {
      strokeRange(n - 1, false, 'rgba(130,160,190,0.30)', 1, [3, 3]);
      strokeRange(n - 1, true, 'rgba(70,220,255,0.30)', 1);
      strokeRange(Math.floor(sim.cursor), true, 'rgba(70,220,255,0.95)', 1.6);
    }

    // 碰撞标记
    if (sim.collisions && sim.collisions.list && sim.collisions.list.length) {
      sim.collisions.list.forEach(function (c) {
        ctx.beginPath();
        ctx.arc(view.x(c.x), view.y(c.y), 3, 0, TAU);
        ctx.fillStyle = c.type === 'keep' ? 'rgba(255,90,90,0.9)' : 'rgba(255,170,60,0.9)';
        ctx.fill();
      });
    }

    // 刀具：与刀具直径完全一致的圆形
    if (sim.tool) {
      var tx = view.x(sim.tool.x), ty = view.y(sim.tool.y);
      var rr = Math.max(1, sim.r * view.scale);
      ctx.beginPath();
      ctx.arc(tx, ty, rr, 0, TAU);
      ctx.fillStyle = 'rgba(255,180,32,0.30)';
      ctx.fill();
      ctx.strokeStyle = '#ffb020';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(tx, ty, 1.5, 0, TAU);
      ctx.fillStyle = '#ffe08a';
      ctx.fill();
    }

    ctx.fillStyle = 'rgba(139,152,168,0.92)';
    ctx.font = '11px system-ui, sans-serif';
    var hit = sim.collisions ? sim.collisions.count : 0;
    ctx.fillText('2D 刀路 · 进度 ' + Math.round(sim.progress * 100) + '% · Z ' +
      sim.tool.z.toFixed(2) + 'mm' + (hit ? ' · 碰撞 ' + hit : ''), 10, h - 10);
  }

  global.CADCNCSim = {
    create: create,
    reset: reset,
    carve: carve,
    seek: seek,
    advance: advance,
    getHeightAt: getHeightAt,
    setView: setView,
    rotate: rotate,
    render: render,
    render2D: render2D,
    detectCollisions: detectCollisions,
    buildSamples: buildSamples
  };
})(typeof window !== 'undefined' ? window : globalThis);
