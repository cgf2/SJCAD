/* 手机CAD · CNC 加工核心：闭合环、平面铣 / 轮廓铣刀路、FANUC G 代码与校验 */
(function (global) {
  'use strict';

  var Geo = global.Geo;
  var TAU = Math.PI * 2;

  var DEFAULTS = {
    tool: {
      dia: 6, flute: 20, shank: 6, safeZ: 10,
      feed: 600, plunge: 200, spindle: 8000, toolNo: 1, programNo: 1
    },
    stock: { margin: 5, thickness: 10 },
    face: {
      on: true, mode: 'zigzag', stepoverPct: 60, angle: 0, climb: true,
      lead: 'vertical', leadR: 3, depth: 2, ap: 1, keepAllowance: 0.1
    },
    contour: {
      on: true, offset: 0, depth: 5, ap: 1, climb: true, arcR: 3, holes: true
    }
  };

  function num(v, d) {
    var n = Number(v);
    return isFinite(n) ? n : d;
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function round3(v) { return Math.round(v * 1000) / 1000; }
  function fmt(v) {
    var s = Number(v).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }

  /* ---------- 参数 ---------- */
  function mergeParams(raw) {
    var p = clone(DEFAULTS);
    if (!raw) return p;
    ['tool', 'stock', 'face', 'contour'].forEach(function (sec) {
      if (!raw[sec]) return;
      Object.keys(p[sec]).forEach(function (k) {
        if (raw[sec][k] !== undefined) p[sec][k] = raw[sec][k];
      });
    });
    p.tool.dia = Math.max(0.1, num(p.tool.dia, 6));
    p.tool.flute = Math.max(0.1, num(p.tool.flute, 20));
    p.tool.shank = Math.max(0.1, num(p.tool.shank, p.tool.dia));
    p.tool.safeZ = num(p.tool.safeZ, 10);
    p.tool.feed = num(p.tool.feed, 600);
    p.tool.plunge = num(p.tool.plunge, 200);
    p.tool.spindle = num(p.tool.spindle, 8000);
    p.tool.toolNo = Math.max(1, Math.round(num(p.tool.toolNo, 1)));
    p.tool.programNo = Math.max(1, Math.round(num(p.tool.programNo, 1)));
    p.stock.margin = Math.max(0, num(p.stock.margin, 5));
    p.stock.thickness = Math.max(0.1, num(p.stock.thickness, 10));
    p.face.stepoverPct = Math.max(1, Math.min(100, num(p.face.stepoverPct, 60)));
    p.face.angle = num(p.face.angle, 0);
    p.face.leadR = Math.max(0.1, num(p.face.leadR, 3));
    p.face.depth = Math.max(0.01, num(p.face.depth, 2));
    p.face.ap = Math.max(0.01, num(p.face.ap, 1));
    p.face.on = p.face.on !== false;
    p.face.climb = p.face.climb !== false;
    p.face.mode = p.face.mode === 'arc' ? 'arc' : 'zigzag';
    p.face.keepAllowance = Math.max(0, num(p.face.keepAllowance, 0.1));
    if (['vertical', 'ramp', 'arc'].indexOf(p.face.lead) < 0) p.face.lead = 'vertical';
    p.contour.offset = num(p.contour.offset, 0);
    p.contour.depth = Math.max(0.01, num(p.contour.depth, 5));
    p.contour.ap = Math.max(0.01, num(p.contour.ap, 1));
    p.contour.arcR = Math.max(0.1, num(p.contour.arcR, 3));
    p.contour.on = p.contour.on !== false;
    p.contour.climb = p.contour.climb !== false;
    p.contour.holes = p.contour.holes !== false;
    return p;
  }

  function loadParams() {
    try {
      var raw = global.localStorage ? global.localStorage.getItem('cad.cnc.params') : null;
      return mergeParams(raw ? JSON.parse(raw) : null);
    } catch (e) { return mergeParams(null); }
  }

  function saveParams(p) {
    try {
      if (global.localStorage) global.localStorage.setItem('cad.cnc.params', JSON.stringify(p));
    } catch (e) { /* 忽略存储异常 */ }
  }

  /* ---------- 基础几何 ---------- */
  function bboxPts(pts) {
    var b = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
    pts.forEach(function (p) {
      if (p.x < b.x1) b.x1 = p.x;
      if (p.y < b.y1) b.y1 = p.y;
      if (p.x > b.x2) b.x2 = p.x;
      if (p.y > b.y2) b.y2 = p.y;
    });
    return b;
  }
  function orient(pts, ccw) {
    var a = Geo.polyArea(pts);
    var isCCW = a > 0;
    return isCCW === !!ccw ? pts.slice() : pts.slice().reverse();
  }
  function rotatePts(pts, ang) {
    var c = Math.cos(ang), s = Math.sin(ang);
    return pts.map(function (p) {
      return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
    });
  }
  function pointInPoly(p, pts) {
    var inside = false;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      var a = pts[i], b = pts[j];
      if ((a.y > p.y) !== (b.y > p.y) &&
        p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }
  function distToLoop(p, pts) {
    var best = Infinity;
    for (var i = 0; i < pts.length; i++) {
      var q = Geo.closestOnSeg(p, pts[i], pts[(i + 1) % pts.length]);
      if (q && q.dist < best) best = q.dist;
    }
    return best;
  }
  function offsetLoop(pts, d) {
    var segs = Geo.offsetPolyline(pts, true, d);
    if (!segs || !segs.length) return null;
    var out = [Geo.cloneP(segs[0].p1)];
    segs.forEach(function (sg) { out.push(Geo.cloneP(sg.p2)); });
    if (out.length > 1 && Geo.dist(out[0], out[out.length - 1]) < 1e-7) out.pop();
    return out.length >= 3 ? out : null;
  }
  function insideRegion(p, outer, holes, tol) {
    if (!pointInPoly(p, outer)) return false;
    for (var i = 0; i < holes.length; i++) {
      if (pointInPoly(p, holes[i]) && distToLoop(p, holes[i]) > (tol || 0)) return false;
    }
    return true;
  }
  function unit(a, b) {
    var dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy);
    if (L < 1e-9) return { x: 1, y: 0 };
    return { x: dx / L, y: dy / L };
  }
  function arcDelta(a0, a1, ccw) {
    var d = a1 - a0;
    if (ccw) { while (d <= 1e-12) d += TAU; while (d > TAU) d -= TAU; }
    else { while (d >= -1e-12) d -= TAU; while (d < -TAU) d += TAU; }
    return d;
  }
  function bboxPolys(polys) {
    var b = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
    (polys || []).forEach(function (p) {
      p.forEach(function (pt) {
        if (pt.x < b.x1) b.x1 = pt.x;
        if (pt.y < b.y1) b.y1 = pt.y;
        if (pt.x > b.x2) b.x2 = pt.x;
        if (pt.y > b.y2) b.y2 = pt.y;
      });
    });
    return b;
  }
  function centroidOf(pts) {
    var a = Geo.polyArea(pts), cx = 0, cy = 0;
    if (Math.abs(a) < 1e-9) return null;
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i], q = pts[(i + 1) % pts.length];
      var cross = p.x * q.y - q.x * p.y;
      cx += (p.x + q.x) * cross; cy += (p.y + q.y) * cross;
    }
    return { x: cx / (6 * a), y: cy / (6 * a) };
  }

  /* ---------- 闭合区域 ---------- */
  function buildRegions(loopObjs) {
    var regions = [];
    (loopObjs || []).forEach(function (l, i) {
      if (l.parent !== -1) return;
      var holes = [];
      (loopObjs || []).forEach(function (h, j) {
        if (h.parent === i) holes.push(orient(h.pts, false));
      });
      regions.push({
        outer: orient(l.pts, true),
        holes: holes,
        area: Math.abs(l.area || Geo.polyArea(l.pts))
      });
    });
    return regions;
  }

  /* ---------- 颜色 / 网格规则辅助 ---------- */
  function flattenEntities(list) {
    var out = [];
    (list || []).forEach(function (e) {
      if (!e) return;
      if (e.type === 'group') out = out.concat(flattenEntities(e.children || []));
      else out.push(e);
    });
    return out;
  }

  /** 图元离散为点列（补全 contour 等 Geo 未覆盖的类型），保证网格区域可提取闭合环 */
  function entityPolylineAny(e, segs) {
    if (!e) return [];
    if (e.type === 'contour') {
      var src = e.pts || e.points || [];
      var pts = src.map(function (p) { return { x: p.x, y: p.y }; });
      // 去重闭合点：保留唯一顶点，避免零长度边导致偏置失败
      if (pts.length >= 2 && Geo.dist(pts[0], pts[pts.length - 1]) < 1e-9) pts.pop();
      return pts;
    }
    return Geo.entityPolyline(e, segs || 64) || [];
  }

  function loopProbe(pts) {
    var n = pts.length, best = -1, bi = 0;
    for (var i = 0; i < n; i++) {
      var a = pts[i], b = pts[(i + 1) % n];
      var L = Geo.dist(a, b);
      if (L > best) { best = L; bi = i; }
    }
    var p1 = pts[bi], p2 = pts[(bi + 1) % n];
    var dx = p2.x - p1.x, dy = p2.y - p1.y;
    var len = Math.hypot(dx, dy) || 1;
    var eps = Math.min(0.01, len * 0.1);
    return {
      x: (p1.x + p2.x) / 2 - dy / len * eps,
      y: (p1.y + p2.y) / 2 + dx / len * eps
    };
  }

  function regionsFromRawLoops(raw) {
    var loops = [];
    (raw || []).forEach(function (p) {
      if (!p || p.length < 3) return;
      var a = Geo.polyArea(p);
      if (Math.abs(a) < 1e-6) return;
      loops.push({ pts: orient(p, true), area: Math.abs(a) });
    });
    loops.sort(function (a, b) { return a.area - b.area; });
    loops.forEach(function (l, i) {
      l.parent = -1;
      var probe = loopProbe(l.pts);
      for (var j = i + 1; j < loops.length; j++) {
        if (pointInPoly(probe, loops[j].pts)) { l.parent = j; break; }
      }
    });
    return buildRegions(loops);
  }

  function sameLoop(a, b) {
    if (a.length !== b.length) return false;
    var n = a.length;
    for (var start = 0; start < n; start++) {
      if (Geo.dist(a[0], b[start]) > 1e-7) continue;
      for (var dir = -1; dir <= 1; dir += 2) {
        var same = true;
        for (var k = 1; k < n; k++) {
          if (Geo.dist(a[k], b[(start + dir * k + n) % n]) > 1e-7) { same = false; break; }
        }
        if (same) return true;
      }
    }
    return false;
  }

  function addRawLoop(raw, pts) {
    if (!pts || pts.length < 3) return;
    var clean = [];
    pts.forEach(function (p) {
      if (!p || !isFinite(p.x) || !isFinite(p.y)) return;
      if (!clean.length || Geo.dist(clean[clean.length - 1], p) > 1e-9) clean.push(Geo.cloneP(p));
    });
    if (clean.length > 1 && Geo.dist(clean[0], clean[clean.length - 1]) < 1e-7) clean.pop();
    if (clean.length < 3) return;
    for (var i = 0; i < raw.length; i++) if (sameLoop(raw[i], clean)) return;
    raw.push(clean);
  }

  function rawLoopsFromEntities(entities) {
    var raw = [];
    var planarInput = [];
    var flat = flattenEntities(entities);
    flat.forEach(function (e) {
      if (e.type === 'region') {
        (e.loops || []).forEach(function (lp) { addRawLoop(raw, lp); });
      } else if (['line', 'arc', 'rect', 'poly', 'circle', 'spline', 'contour'].indexOf(e.type) >= 0) {
        planarInput.push(e);
      }
    });
    if (planarInput.length && global.CADTools && typeof global.CADTools.planarLoops === 'function') {
      try {
        (global.CADTools.planarLoops(planarInput) || []).forEach(function (l) { addRawLoop(raw, l.pts); });
      } catch (e) { /* 交由下方兜底 */ }
    }
    if (!raw.length) {
      flat.forEach(function (e) {
        var closed = e.type === 'rect' || e.type === 'circle' ||
          ((e.type === 'poly' || e.type === 'contour') && e.closed !== false) ||
          (e.type === 'spline' && e.closed === true);
        if (!closed) return;
        addRawLoop(raw, entityPolylineAny(e, 64));
      });
    }
    return raw;
  }

  /** 判断所选图元是否贴在上下文闭合环边界上，避免只选部分边时误报 */
  function entityOnLoop(e, loop) {
    var pts = entityPolylineAny(e, 48);
    if (!pts || pts.length < 2) return false;
    for (var i = 0; i < pts.length - 1; i++) {
      for (var k = 0; k < 4; k++) {
        var t = k / 4;
        var q = { x: pts[i].x + (pts[i + 1].x - pts[i].x) * t, y: pts[i].y + (pts[i + 1].y - pts[i].y) * t };
        if (distToLoop(q, loop) > 1e-5) return false;
      }
    }
    return distToLoop(pts[pts.length - 1], loop) <= 1e-5;
  }

  /** 按图元集合提取闭合区域；可用画布上下文补全仅选中的部分边界 */
  function regionsFromEntities(entities, issues, label, contextRaw) {
    var flat = flattenEntities(entities);
    var raw = rawLoopsFromEntities(flat);
    if (!raw.length && contextRaw && contextRaw.length && flat.length) {
      contextRaw.forEach(function (lp) {
        if (flat.some(function (e) { return entityOnLoop(e, lp); })) addRawLoop(raw, lp);
      });
    }
    var regions = regionsFromRawLoops(raw);
    if (!regions.length && issues) {
      issues.push({ level: 'warn', code: 'loops', msg: label + '未形成闭合轮廓，已忽略' });
    }
    return regions;
  }

  /** 奇偶规则判断点是否位于多边形集合内（可含孔） */
  function insidePolys(p, polys) {
    var cross = 0;
    (polys || []).forEach(function (pts) {
      for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        var a = pts[i], b = pts[j];
        if ((a.y > p.y) !== (b.y > p.y) &&
          p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) cross++;
      }
    });
    return cross % 2 === 1;
  }

  function spansAtPolys(polys, y) {
    var xs = [];
    (polys || []).forEach(function (poly) {
      for (var i = 0; i < poly.length; i++) {
        var a = poly[i], b = poly[(i + 1) % poly.length];
        if ((a.y > y) === (b.y > y)) continue;
        xs.push(a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y));
      }
    });
    xs.sort(function (a, b) { return a - b; });
    var spans = [];
    for (var k = 0; k + 1 < xs.length; k += 2) {
      if (xs[k + 1] - xs[k] > 1e-4) spans.push([xs[k], xs[k + 1]]);
    }
    return spans;
  }

  function intersectSpans(a, b) {
    var out = [], i = 0, j = 0;
    while (i < a.length && j < b.length) {
      var lo = Math.max(a[i][0], b[j][0]);
      var hi = Math.min(a[i][1], b[j][1]);
      if (hi - lo > 1e-4) out.push([lo, hi]);
      if (a[i][1] < b[j][1]) i++; else j++;
    }
    return out;
  }

  function subtractSpans(a, b) {
    var out = [];
    a.forEach(function (sp) {
      var segs = [[sp[0], sp[1]]];
      b.forEach(function (cut) {
        var next = [];
        segs.forEach(function (s) {
          if (cut[1] <= s[0] || cut[0] >= s[1]) { next.push(s); return; }
          if (cut[0] > s[0]) next.push([s[0], cut[0]]);
          if (cut[1] < s[1]) next.push([cut[1], s[1]]);
        });
        segs = next;
      });
      segs.forEach(function (s) { if (s[1] - s[0] > 1e-4) out.push(s); });
    });
    return out;
  }

  /** 保留区域外扩 m：外环外扩、孔洞收缩 */
  function keepPolygons(regions, m) {
    var out = [];
    (regions || []).forEach(function (reg) {
      var o = offsetLoop(reg.outer, -m);
      if (o) out.push(o);
      reg.holes.forEach(function (h) {
        var hh = offsetLoop(h, m);
        if (hh) out.push(hh);
      });
    });
    return out;
  }

  function yellowPathsOf(entities) {
    var out = [];
    flattenEntities(entities).forEach(function (e) {
      if (e.type === 'region') {
        (e.loops || []).forEach(function (lp) {
          if (lp && lp.length >= 2) out.push({
            pts: lp.map(function (p) { return { x: p.x, y: p.y }; }),
            closed: true
          });
        });
        return;
      }
      if (['line', 'arc', 'circle', 'rect', 'poly', 'spline', 'contour'].indexOf(e.type) < 0) return;
      var pts = entityPolylineAny(e, 64);
      if (!pts || pts.length < 2) return;
      var closed = e.type === 'circle' ||
        ((e.type === 'rect' || e.type === 'poly' || e.type === 'spline' || e.type === 'contour') && e.closed !== false);
      out.push({ pts: pts, closed: closed });
    });
    return out;
  }

  function extractRegions(entities, issues) {
    var loops = [];
    if (!global.CADTools || typeof global.CADTools.planarLoops !== 'function') {
      if (issues) issues.push({ level: 'error', code: 'loops', msg: '闭合环提取模块未加载' });
      return [];
    }
    try { loops = global.CADTools.planarLoops(entities) || []; }
    catch (e) {
      if (issues) issues.push({ level: 'error', code: 'loops', msg: '闭合轮廓解析失败：' + e.message });
      return [];
    }
    var regions = buildRegions(loops);
    if (!regions.length && issues) {
      issues.push({ level: 'error', code: 'loops', msg: '未找到闭合加工轮廓' });
    }
    return regions;
  }

  /* ---------- 刀路 ---------- */
  function newPath(kind) {
    return {
      kind: kind, moves: [], length: 0, minutes: 0,
      _cur: null, srcPts: null, regions: null
    };
  }

  function pushMove(path, mv, tool) {
    var cur = path._cur;
    var len = 0;
    if (cur) {
      if (mv.m === 'arcCW' || mv.m === 'arcCCW') {
        var a0 = Math.atan2(cur.y - mv.cy, cur.x - mv.cx);
        var a1 = Math.atan2(mv.y - mv.cy, mv.x - mv.cx);
        var sweep = Math.abs(arcDelta(a0, a1, mv.m === 'arcCCW'));
        var r = Math.hypot(cur.x - mv.cx, cur.y - mv.cy);
        len = r * sweep;
      } else {
        len = Math.hypot(mv.x - cur.x, mv.y - cur.y, mv.z - cur.z);
      }
    }
    path.length += len;
    if (mv.m === 'feed' || mv.m === 'arcCW' || mv.m === 'arcCCW') {
      var f = mv.plunge ? tool.plunge : tool.feed;
      if (f > 0) path.minutes += len / f;
    }
    path._cur = { x: mv.x, y: mv.y, z: mv.z };
    path.moves.push(mv);
  }

  function rapidTo(path, x, y, z, tool) {
    pushMove(path, { m: 'rapid', x: x, y: y, z: z }, tool);
  }
  function feedTo(path, x, y, z, tool, plunge) {
    pushMove(path, { m: 'feed', x: x, y: y, z: z, plunge: !!plunge }, tool);
  }
  function arcTo(path, x, y, z, cx, cy, ccw, tool) {
    pushMove(path, {
      m: ccw ? 'arcCCW' : 'arcCW', x: x, y: y, z: z, cx: cx, cy: cy
    }, tool);
  }

  /** 半径 R 上落在切削区内的角度区间；首尾采样均在区内，避免圆弧端部越界 */
  function arcRuns(ctr, R, inCut) {
    var N = 180;
    var inside = new Array(N);
    var falseAt = -1;
    for (var i = 0; i < N; i++) {
      var a = i / N * TAU;
      inside[i] = inCut({ x: ctr.x + R * Math.cos(a), y: ctr.y + R * Math.sin(a) });
      if (!inside[i] && falseAt < 0) falseAt = i;
    }
    var runs = [];
    if (falseAt < 0) {
      runs.push({ a0: 0, a1: TAU });
    } else {
      var start = -1;
      for (var k = 1; k <= N; k++) {
        var idx = (falseAt + k) % N;
        if (inside[idx] && start < 0) start = k;
        if (!inside[idx] && start >= 0) {
          var a0 = (falseAt + start) / N * TAU;
          var a1 = (falseAt + k - 1) / N * TAU;
          if (a1 - a0 >= 0.02) runs.push({ a0: a0, a1: a1 });
          start = -1;
        }
      }
    }
    return runs;
  }

  /** 圆弧段入刀 / 出刀点：ccw 由 a0 转到 a1，cw 反向 */
  function arcEnds(ctr, R, run, ccw) {
    var s = { x: ctr.x + R * Math.cos(run.a0), y: ctr.y + R * Math.sin(run.a0) };
    var e = { x: ctr.x + R * Math.cos(run.a1), y: ctr.y + R * Math.sin(run.a1) };
    return ccw ? { inP: s, outP: e } : { inP: e, outP: s };
  }

  /** 相邻切削段连接：区内短距离保持下刀，跨区或远距离抬刀到安全高度 */
  function linkMove(path, from, to, z, safeZ, tool, canStay) {
    if (from && Geo.dist(from, to) < 1e-9) return;
    if (from && canStay && canStay(from, to)) {
      feedTo(path, to.x, to.y, z, tool, false);
      return;
    }
    rapidTo(path, to.x, to.y, safeZ, tool);
    feedTo(path, to.x, to.y, z, tool, true);
  }

  /** 黄色强制路径：无论颜色规则，每层都沿黄色线段切削到底 */
  function appendForced(path, forced, tool, safeZ, depth, ap, layers) {
    if (!forced || !forced.length) return;
    for (var li = 0; li < layers; li++) {
      var z = -Math.min(depth, (li + 1) * ap);
      forced.forEach(function (f) {
        var pts = f.pts;
        if (!pts || pts.length < 2) return;
        rapidTo(path, pts[0].x, pts[0].y, safeZ, tool);
        feedTo(path, pts[0].x, pts[0].y, z, tool, true);
        for (var i = 1; i < pts.length; i++) feedTo(path, pts[i].x, pts[i].y, z, tool, false);
        if (f.closed) feedTo(path, pts[0].x, pts[0].y, z, tool, false);
        rapidTo(path, pts[0].x, pts[0].y, safeZ, tool);
      });
    }
    // 强制路径标记为 forced：校验时豁免作业范围过切判定（其本身即为必须执行的补刀）
    for (var m = 0; m < path.moves.length; m++) {
      if (path.moves[m].m === 'feed') path.moves[m].forced = true;
    }
  }

  /** 区域多边形集合（外环 + 孔） */
  function regionPolys(reg) {
    return [reg.outer].concat(reg.holes || []);
  }

  /** 内缩结果有效性：每个顶点距原边界不小于 d，避免窄区偏置产生“虚假可达区” */
  function insetValid(polys, reg, d) {
    if (!polys || !polys.length) return false;
    var eps = Math.max(1e-3, d * 0.02);
    for (var i = 0; i < polys.length; i++) {
      var poly = polys[i];
      var src = i === 0 ? reg.outer : (reg.holes || [])[i - 1];
      if (!src) return false;
      for (var k = 0; k < poly.length; k++) {
        if (distToLoop(poly[k], src) < d - eps) return false;
      }
    }
    return true;
  }

  /** 单个区域按刀具半径内缩，窄区 / 退化时返回 null（交由中心线补刀） */
  function erodedRegion(reg, r) {
    var o = offsetLoop(reg.outer, r);
    if (!o) return null;
    var polys = [o];
    for (var i = 0; i < (reg.holes || []).length; i++) {
      var hh = offsetLoop(reg.holes[i], r);
      if (!hh) return null;
      polys.push(hh);
    }
    return insetValid(polys, reg, r) ? polys : null;
  }

  /** 窄区 / 无法内缩区域：沿中心线生成单刀路径，保证网格区域一定有刀路 */
  function emitNarrowPath(path, reg, tool, safeZ, depth, ap, layers, loose) {
    var bb = bboxPts(reg.outer);
    var horizontal = (bb.x2 - bb.x1) >= (bb.y2 - bb.y1);
    var cx = (bb.x1 + bb.x2) / 2, cy = (bb.y1 + bb.y2) / 2;
    var span = horizontal ? (bb.y2 - bb.y1) : (bb.x2 - bb.x1);
    var seed = null;
    if (loose({ x: cx, y: cy })) seed = { x: cx, y: cy };
    if (!seed) {
      var n = Math.max(3, Math.min(24, Math.ceil(span / 0.5)));
      for (var t = 1; t <= n && !seed; t++) {
        var off = (t % 2 ? 1 : -1) * Math.ceil(t / 2) * (span / (2 * n));
        var q = horizontal ? { x: cx, y: cy + off } : { x: cx + off, y: cy };
        if (loose(q)) seed = q;
      }
    }
    if (!seed) return false;
    var step = Math.max(0.2, tool.dia * 0.25);
    var neg = seed, pos = seed;
    for (var k = 1; k <= 4000; k++) {
      var np = horizontal ? { x: seed.x - k * step, y: seed.y } : { x: seed.x, y: seed.y - k * step };
      if (!loose(np)) break;
      neg = np;
    }
    for (var k2 = 1; k2 <= 4000; k2++) {
      var pp = horizontal ? { x: seed.x + k2 * step, y: seed.y } : { x: seed.x, y: seed.y + k2 * step };
      if (!loose(pp)) break;
      pos = pp;
    }
    for (var li = 0; li < layers; li++) {
      var z = -Math.min(depth, (li + 1) * ap);
      var start = path.moves.length;
      rapidTo(path, neg.x, neg.y, safeZ, tool);
      feedTo(path, neg.x, neg.y, z, tool, true);
      feedTo(path, pos.x, pos.y, z, tool, false);
      rapidTo(path, pos.x, pos.y, safeZ, tool);
      for (var m = start; m < path.moves.length; m++) {
        if (path.moves[m].m === 'feed') path.moves[m].loose = true;
      }
    }
    return true;
  }

  /** 平面铣：区域填充，支持行切 / 同心圆弧两种模式，并按颜色规则约束切削区 */
  function facePath(regions, tool, fp, issues, rules) {
    var path = newPath('face');
    if (!fp.on) return path;
    var r = tool.dia / 2;
    var step = Math.max(0.05, tool.dia * fp.stepoverPct / 100);
    var ang = fp.angle * Math.PI / 180;
    var safeZ = tool.safeZ;
    var depth = fp.depth;
    var ap = Math.min(fp.ap, depth);
    var layers = Math.max(1, Math.ceil(depth / ap - 1e-9));
    var keepM = r + Math.max(0, fp.keepAllowance || 0);
    path.regions = regions;

    if (step > tool.dia + 1e-6) {
      issues.push({ level: 'warn', code: 'stepover', msg: '平面铣步距大于刀具直径，可能残留未切材料' });
    }

    var hasRules = !!(rules && rules.hasRules);
    var fillRegions = (hasRules && rules.jobRange && rules.jobRange.length) ? rules.jobRange : regions;
    var allowedRegions = hasRules ? rules.allowed : null;
    var keepRegions = hasRules ? rules.keep : null;
    var forced = hasRules ? rules.forced : null;

    var allowedPolys = null;
    if (allowedRegions && allowedRegions.length) {
      allowedPolys = [];
      allowedRegions.forEach(function (reg) { allowedPolys = allowedPolys.concat(regionPolys(reg)); });
    }
    var keepExp = (keepRegions && keepRegions.length) ? keepPolygons(keepRegions, keepM) : null;

    // 逐区域按刀具半径内缩；窄区无法内缩时记录，随后用中心线补刀
    var eroded = [];
    var fillPolys = [];
    fillRegions.forEach(function (reg) {
      var polys = erodedRegion(reg, r);
      eroded.push(polys);
      if (polys) fillPolys = fillPolys.concat(polys);
    });

    // 判定刀心点是否落在允许切削区：作业范围 ∩ 绿色允许 − 红色保留
    function inCut(p) {
      if (!insidePolys(p, fillPolys)) return false;
      if (allowedPolys && !insidePolys(p, allowedPolys)) return false;
      if (keepExp && insidePolys(p, keepExp)) return false;
      return true;
    }

    if (fp.mode === 'arc') {
      // 同心圆弧填充：先为区域挑选“圆弧段数少、跨段距离短”的圆心，再逐圈发射
      fillRegions.forEach(function (reg, idx) {
        var polys = eroded[idx];
        if (!polys) return;
        var outer = reg.outer;
        var bb = bboxPts(outer);
        var ccw = !!fp.climb;

        // 连接线是否可保持下刀：短距离且整段都在切削区内（不越界、不进保留区）
        function stayOk(a, b) {
          if (Geo.dist(a, b) > step * 2.5) return false;
          for (var i = 1; i < 12; i++) {
            var t = i / 12;
            if (!inCut({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })) return false;
          }
          return true;
        }

        function planFor(ctr) {
          var rMax = 0;
          polys.forEach(function (poly) {
            poly.forEach(function (pt) {
              var d = Geo.dist(ctr, pt);
              if (d > rMax) rMax = d;
            });
          });
          if (!isFinite(rMax) || rMax < step * 0.5) return null;
          var rings = [], score = 0, gapSum = 0;
          for (var R = rMax - step * 0.5; R > step * 0.2; R -= step) {
            var runs = arcRuns(ctr, R, inCut);
            if (!runs.length) continue;
            rings.push({ R: R, runs: runs });
            score += runs.length;
            for (var k = 1; k < runs.length; k++) {
              var a0 = ccw ? runs[k - 1].a1 : runs[k - 1].a0;
              var a1 = ccw ? runs[k].a0 : runs[k].a1;
              gapSum += Math.abs(R * (a1 - a0));
            }
          }
          if (!rings.length) return null;
          return { ctr: ctr, rings: rings, total: score * 1000 + gapSum };
        }

        // 候选圆心：形心、包围盒中心、外轮廓明显拐点（扇形角点等）
        var cands = [];
        var cen = centroidOf(outer) || { x: (bb.x1 + bb.x2) / 2, y: (bb.y1 + bb.y2) / 2 };
        cands.push(cen, { x: (bb.x1 + bb.x2) / 2, y: (bb.y1 + bb.y2) / 2 });
        for (var vi = 0; vi < outer.length && cands.length < 10; vi++) {
          var vp = outer[vi], vq = outer[(vi + 1) % outer.length], vr = outer[(vi + 2) % outer.length];
          var u1 = unit(vp, vq), u2 = unit(vq, vr);
          if (u1.x * u2.x + u1.y * u2.y < 0.9) cands.push({ x: vq.x, y: vq.y });
        }
        var best = null;
        cands.forEach(function (c) {
          var plan = planFor(c);
          if (plan && (!best || plan.total < best.total)) best = plan;
        });
        if (!best) {
          issues.push({ level: 'warn', code: 'arc', msg: '圆弧模式在某区域找不到允许切削的中心，已跳过该区域' });
          return;
        }
        var ctr = best.ctr;

        var cur = null;
        for (var li = 0; li < layers; li++) {
          var z = -Math.min(depth, (li + 1) * ap);
          // 每层交替由外向内 / 由内向外，层间衔接距离最短
          var seq = (li % 2) ? best.rings.slice().reverse() : best.rings;
          for (var qi = 0; qi < seq.length; qi++) {
            var ring = seq[qi];
            // 相邻圈反向切削（与行切往返一致），连接线落在同一侧，避免斜穿整个区域
            var ringCcw = ((li + qi) % 2 === 0) ? ccw : !ccw;
            // 整圈闭合环可旋转起点：落在上一段出口的角度上，连接线缩短为径向步距
            var runs = ring.runs.map(function (r) {
              if (!cur || r.a1 - r.a0 < TAU - 1e-9) return r;
              var th = Math.atan2(cur.y - ctr.y, cur.x - ctr.x);
              return ringCcw ? { a0: th, a1: th + TAU } : { a0: th + TAU, a1: th };
            });
            var list = runs.slice().sort(function (a, b) {
              return ringCcw ? a.a0 - b.a0 : b.a0 - a.a0;
            });
            // 从离上一段出口最近的圆弧开始，按角度顺序首尾相接
            var start = 0, bd = Infinity;
            for (var k2 = 0; k2 < list.length; k2++) {
              var cand = arcEnds(ctr, ring.R, list[k2], ringCcw);
              var dd = cur ? Geo.dist(cur, cand.inP) : 0;
              if (dd < bd) { bd = dd; start = k2; }
            }
            var ordered = list.slice(start).concat(list.slice(0, start));
            for (var ri = 0; ri < ordered.length; ri++) {
              var ends = arcEnds(ctr, ring.R, ordered[ri], ringCcw);
              linkMove(path, cur, ends.inP, z, safeZ, tool, stayOk);
              arcTo(path, ends.outP.x, ends.outP.y, z, ctr.x, ctr.y, ringCcw, tool);
              cur = ends.outP;
            }
          }
        }
      });
    } else if (fillPolys.length) {
      // 行切填充：扫描线区间与颜色规则求交 / 差
      var jobRot = fillPolys.map(function (p) { return rotatePts(p, -ang); });
      var allowedRot = allowedPolys ? allowedPolys.map(function (p) { return rotatePts(p, -ang); }) : null;
      var keepRot = keepExp ? keepExp.map(function (p) { return rotatePts(p, -ang); }) : null;
      var bbR = bboxPolys(jobRot);
      if (!isFinite(bbR.x1)) bbR = { x1: 0, y1: 0, x2: 0, y2: 0 };
      var rows = [];
      for (var yv0 = bbR.y1 + step * 0.5; yv0 <= bbR.y2 - 1e-9; yv0 += step) rows.push(yv0);
      if (!rows.length) rows.push((bbR.y1 + bbR.y2) / 2);
      var cc = Math.cos(ang), ss = Math.sin(ang);

      for (var li2 = 0; li2 < layers; li2++) {
        var z2 = -Math.min(depth, (li2 + 1) * ap);
        for (var ri = 0; ri < rows.length; ri++) {
          var yv = rows[ri];
          var spans = spansAtPolys(jobRot, yv);
          if (allowedRot) spans = intersectSpans(spans, spansAtPolys(allowedRot, yv));
          if (keepRot) spans = subtractSpans(spans, spansAtPolys(keepRot, yv));
          if (!spans.length) continue;
          var forward = (ri % 2 === 0) === !!fp.climb;
          if (!forward) spans.reverse();
          spans.forEach(function (sp) {
            var ax = forward ? sp[0] : sp[1];
            var bx = forward ? sp[1] : sp[0];
            var S = { x: ax * cc - yv * ss, y: ax * ss + yv * cc };
            var E = { x: bx * cc - yv * ss, y: bx * ss + yv * cc };
            var u = unit(S, E);
            var spanLen = Geo.dist(S, E);
            var lead = fp.lead;
            if (lead !== 'vertical' && spanLen < Math.max(1, fp.leadR * 2)) lead = 'vertical';
            rapidTo(path, S.x, S.y, safeZ, tool);
            if (lead === 'ramp') {
              var rl = Math.min(fp.leadR, spanLen * 0.5);
              feedTo(path, S.x, S.y, 0, tool, false);
              feedTo(path, S.x + u.x * rl, S.y + u.y * rl, z2, tool, false);
              feedTo(path, E.x, E.y, z2, tool, false);
            } else if (lead === 'arc') {
              var n = { x: u.y, y: -u.x };
              var R2 = fp.leadR;
              var C = { x: S.x + n.x * R2, y: S.y + n.y * R2 };
              var EN = { x: C.x + u.x * R2, y: C.y + u.y * R2 };
              var ok = true;
              for (var s = 0; s <= 6; s++) {
                var aa = s / 6 * Math.PI / 2;
                var q = {
                  x: C.x + (EN.x - C.x) * Math.cos(aa) - (EN.y - C.y) * Math.sin(aa),
                  y: C.y + (EN.x - C.x) * Math.sin(aa) + (EN.y - C.y) * Math.cos(aa)
                };
                if (!inCut(q)) { ok = false; break; }
              }
              if (ok) {
                rapidTo(path, EN.x, EN.y, safeZ, tool);
                feedTo(path, EN.x, EN.y, z2, tool, true);
                arcTo(path, S.x, S.y, z2, C.x, C.y, true, tool);
                feedTo(path, E.x, E.y, z2, tool, false);
              } else {
                feedTo(path, S.x, S.y, z2, tool, true);
                feedTo(path, E.x, E.y, z2, tool, false);
              }
            } else {
              feedTo(path, S.x, S.y, z2, tool, true);
              feedTo(path, E.x, E.y, z2, tool, false);
            }
            rapidTo(path, E.x, E.y, safeZ, tool);
          });
        }
      }
    }

    // 强制补刀：所有网格区域必须产出刀路；未被正常填充覆盖的区域沿中心线补刀
    var cutMoves = [];
    path.moves.forEach(function (mv) {
      if (mv.m === 'feed' || mv.m === 'arcCW' || mv.m === 'arcCCW') cutMoves.push(mv);
    });
    var fellBack = 0, noSpace = 0;
    fillRegions.forEach(function (reg) {
      var has = false;
      for (var i = 0; i < cutMoves.length; i++) {
        if (insideRegion(cutMoves[i], reg.outer, reg.holes || [], 0.05)) { has = true; break; }
      }
      if (has) return;
      var loose = function (p) {
        if (!insideRegion(p, reg.outer, reg.holes || [], 0)) return false;
        if (allowedPolys && !insidePolys(p, allowedPolys)) return false;
        if (keepExp && insidePolys(p, keepExp)) return false;
        return true;
      };
      if (emitNarrowPath(path, reg, tool, safeZ, depth, ap, layers, loose)) fellBack++;
      else noSpace++;
    });
    if (fellBack > 0) {
      issues.push({ level: 'warn', code: 'narrow', msg: '有 ' + fellBack + ' 个网格区域宽度小于刀具直径，已沿中心线生成单刀路径（可能侧向过切）' });
    }
    if (noSpace > 0) {
      issues.push({ level: 'warn', code: 'emptyArea', msg: '有 ' + noSpace + ' 个区域被保留区覆盖或与允许区无交集，未生成切削路径' });
    }

    appendForced(path, forced, tool, safeZ, depth, ap, layers);
    return path;
  }


  /** 轮廓铣：偏置 + 分层 + 圆弧进退刀 */
  function contourPath(regions, tool, cp, issues) {
    var path = newPath('contour');
    if (!cp.on) return path;
    var r = tool.dia / 2;
    var safeZ = tool.safeZ;
    var depth = cp.depth;
    var ap = Math.min(cp.ap, depth);
    var layers = Math.max(1, Math.ceil(depth / ap - 1e-9));
    var d = -(r + cp.offset);

    regions.forEach(function (reg) {
      var loops = [{ pts: reg.outer, outer: true }];
      if (cp.holes) {
        reg.holes.forEach(function (h) { loops.push({ pts: h, outer: false }); });
      }
      loops.forEach(function (L) {
        var src = orient(L.pts, L.outer ? true : false);
        var off = offsetLoop(src, d);
        if (!off) {
          issues.push({
            level: 'error', code: 'offset',
            msg: (L.outer ? '外轮廓' : '孔轮廓') + '偏置失败，请减小偏移量或刀具半径'
          });
          return;
        }
        var pts = cp.climb ? off : off.slice().reverse();
        var n = pts.length;
        if (n < 3) return;
        var P0 = pts[0], P1 = pts[1];
        var u = unit(P0, P1);
        var right = { x: u.y, y: -u.x };
        var R = cp.arcR;
        var C = { x: P0.x + right.x * R, y: P0.y + right.y * R };
        var EN = { x: C.x + u.x * R, y: C.y + u.y * R };
        var EX = { x: C.x - u.x * R, y: C.y - u.y * R };
        for (var li = 0; li < layers; li++) {
          var z = -Math.min(depth, (li + 1) * ap);
          rapidTo(path, EN.x, EN.y, safeZ, tool);
          feedTo(path, EN.x, EN.y, z, tool, true);
          arcTo(path, P0.x, P0.y, z, C.x, C.y, true, tool);
          for (var i = 1; i < n; i++) feedTo(path, pts[i].x, pts[i].y, z, tool, false);
          feedTo(path, P0.x, P0.y, z, tool, false);
          arcTo(path, EX.x, EX.y, z, C.x, C.y, true, tool);
          rapidTo(path, EX.x, EX.y, safeZ, tool);
        }
      });
    });
    if (!path.moves.length) {
      // 没有可用刀路时不额外报错，交由校验汇总
    }
    return path;
  }

  /* ---------- 采样 ---------- */
  function moveSamples(prev, mv, step) {
    var out = [];
    if (!prev) return out;
    if (mv.m === 'arcCW' || mv.m === 'arcCCW') {
      var a0 = Math.atan2(prev.y - mv.cy, prev.x - mv.cx);
      var a1 = Math.atan2(mv.y - mv.cy, mv.x - mv.cx);
      var sweep = arcDelta(a0, a1, mv.m === 'arcCCW');
      var r = Math.hypot(prev.x - mv.cx, prev.y - mv.cy);
      var count = Math.max(2, Math.ceil(Math.abs(sweep) * r / Math.max(0.1, step)));
      count = Math.min(count, 400);
      for (var i = 0; i <= count; i++) {
        var a = a0 + sweep * (i / count);
        out.push({
          x: mv.cx + r * Math.cos(a),
          y: mv.cy + r * Math.sin(a),
          z: prev.z + (mv.z - prev.z) * (i / count)
        });
      }
    } else {
      var L = Math.hypot(mv.x - prev.x, mv.y - prev.y, mv.z - prev.z);
      var cnt = Math.max(1, Math.min(400, Math.ceil(L / Math.max(0.1, step))));
      for (var j = 1; j <= cnt; j++) {
        var t = j / cnt;
        out.push({
          x: prev.x + (mv.x - prev.x) * t,
          y: prev.y + (mv.y - prev.y) * t,
          z: prev.z + (mv.z - prev.z) * t
        });
      }
    }
    return out;
  }

  function samplePath(path, step) {
    var pts = [];
    var prev = null;
    path.moves.forEach(function (mv) {
      if (mv.m === 'feed' || mv.m === 'arcCW' || mv.m === 'arcCCW') {
        pts = pts.concat(moveSamples(prev, mv, step));
      }
      prev = { x: mv.x, y: mv.y, z: mv.z };
    });
    if (pts.length > 8000) {
      var out = [], stride = Math.ceil(pts.length / 8000);
      for (var i = 0; i < pts.length; i += stride) out.push(pts[i]);
      return out;
    }
    return pts;
  }

  /* ---------- 校验 ---------- */
  function validate(job) {
    var issues = job.issues;
    var tool = job.tool, stock = job.stock, p = job.params;
    var r = tool.dia / 2;
    var totalDepth = Math.max(p.face.on ? p.face.depth : 0, p.contour.on ? p.contour.depth : 0);
    if (!job.regions.length) return;
    if (totalDepth > tool.flute + 1e-6) {
      issues.push({ level: 'error', code: 'flute', msg: '总切深 ' + round3(totalDepth) + 'mm 超过刃长 ' + round3(tool.flute) + 'mm，刀柄会碰撞工件' });
    }
    if (tool.shank > tool.dia && totalDepth > tool.flute + 1e-6) {
      issues.push({ level: 'error', code: 'shank', msg: '刀柄直径大于刀具直径，深腔加工会碰壁' });
    }
    if (!(tool.feed > 0) || !(tool.plunge > 0) || !(tool.spindle > 0)) {
      issues.push({ level: 'error', code: 'speed', msg: '进给速度 / 下刀进给 / 主轴转速需大于 0' });
    }
    if (tool.safeZ <= 0) {
      issues.push({ level: 'error', code: 'safe', msg: '安全高度需高于毛坯顶面（> 0）' });
    }
    if (totalDepth > stock.thickness + 1e-6) {
      issues.push({ level: 'error', code: 'stock', msg: '切深超过毛坯厚度，请加厚毛坯或减小切深' });
    }
    if (p.face.on && tool.dia * p.face.stepoverPct / 100 > tool.dia + 1e-6) {
      issues.push({ level: 'warn', code: 'stepover', msg: '步距大于刀具直径' });
    }
    if (p.face.on && p.face.ap > tool.dia + 1e-6) {
      issues.push({ level: 'warn', code: 'ap', msg: '每层切深大于刀具直径' });
    }
    if (p.contour.on && p.contour.ap > tool.dia + 1e-6) {
      issues.push({ level: 'warn', code: 'apc', msg: '轮廓每层切深大于刀具直径' });
    }

    var b = { x1: stock.x1 - 0.1, y1: stock.y1 - 0.1, x2: stock.x2 + 0.1, y2: stock.y2 + 0.1 };
    var overcut = 0, rapidLow = 0, outside = 0, keepOvercut = 0;
    // 红色保留区外扩（刀半径 + 保留余量），刀心不得进入；校验区再内缩 0.02，避免边界点误报
    var keepM = r + Math.max(0, p.face.keepAllowance || 0);
    var keepExp = (job.rules && job.rules.hasRules && job.rules.keep && job.rules.keep.length && keepM > 0.02)
      ? keepPolygons(job.rules.keep, keepM - 0.02) : null;

    job.paths.forEach(function (path) {
      var prev = null;
      path.moves.forEach(function (mv) {
        if (mv.m === 'rapid' && Math.abs(mv.z - tool.safeZ) > 1e-6) rapidLow++;
        // 按 move 采样并携带 loose / forced 标记：中心线补刀与强制路径豁免作业范围过切判定
        if (prev && (mv.m === 'feed' || mv.m === 'arcCW' || mv.m === 'arcCCW')) {
          moveSamples(prev, mv, 0.6).forEach(function (sp) {
            if (sp.x < b.x1 || sp.x > b.x2 || sp.y < b.y1 || sp.y > b.y2) { outside++; return; }
            if (sp.z < -stock.thickness + 1e-6) { outside++; return; }
            if (keepExp && insidePolys(sp, keepExp)) { keepOvercut++; return; }
            if (mv.loose || mv.forced) return;
            if (path.kind === 'face') {
              var ok = false;
              for (var i = 0; i < job.regions.length; i++) {
                var reg = job.regions[i];
                if (!insideRegion(sp, reg.outer, reg.holes, 1e-6)) continue;
                if (distToLoop(sp, reg.outer) < r - 0.15) { overcut++; return; }
                var holeBad = false;
                for (var h = 0; h < reg.holes.length; h++) {
                  if (distToLoop(sp, reg.holes[h]) < r - 0.15) { holeBad = true; break; }
                }
                if (holeBad) { overcut++; return; }
                ok = true;
                break;
              }
              if (!ok) overcut++;
            } else if (path.kind === 'contour' && path.srcLoops && path.srcLoops.length) {
              var md = Infinity;
              path.srcLoops.forEach(function (lp) {
                var d = distToLoop(sp, lp);
                if (d < md) md = d;
              });
              if (md < r - 0.15) overcut++;
            }
          });
        }
        prev = { x: mv.x, y: mv.y, z: mv.z };
      });
    });

    if (rapidLow > 0) {
      issues.push({ level: 'error', code: 'rapid', msg: '存在低于安全高度的快速移动（' + rapidLow + ' 处）' });
    }
    if (outside > 0) {
      issues.push({ level: 'error', code: 'bounds', msg: '存在超出毛坯范围或深度的切削点（' + outside + ' 处）' });
    }
    if (overcut > 0) {
      issues.push({ level: 'error', code: 'overcut', msg: '检测到过切风险（' + overcut + ' 处刀心距边界小于刀具半径）' });
    }
    if (keepOvercut > 0) {
      issues.push({ level: 'error', code: 'keep', msg: '刀心进入红色保留区（含保留余量 ' + round3(p.face.keepAllowance) + 'mm），共 ' + keepOvercut + ' 处，已禁止导出' });
    }
  }

  /* ---------- FANUC G 代码 ---------- */
  function postGcode(job) {
    var tool = job.tool, stock = job.stock;
    var lines = [];
    var seq = 10;
    function push(s) { lines.push('N' + seq + ' ' + s); seq += 10; }
    lines.push('%');
    lines.push('O' + String(tool.programNo).padStart(4, '0'));
    lines.push('(CNC FACE AND CONTOUR)');
    lines.push('(GENERATED BY TIANHAI CAD)');
    push('G21 G17 G40 G49 G80 G90 G94');
    push('G54');
    push('T' + tool.toolNo + ' M06');
    push('S' + Math.round(tool.spindle) + ' M03');
    push('G00 Z' + fmt(tool.safeZ));

    var cur = null, lastF = null;
    function gx(x) { return fmt(x - stock.x1); }
    function gy(y) { return fmt(y - stock.y1); }
    job.paths.forEach(function (path) {
      path.moves.forEach(function (mv) {
        if (mv.m === 'rapid') {
          push('G00 X' + gx(mv.x) + ' Y' + gy(mv.y) + ' Z' + fmt(mv.z));
          lastF = null;
        } else if (mv.m === 'feed') {
          var f = mv.plunge ? tool.plunge : tool.feed;
          var s = 'G01 X' + gx(mv.x) + ' Y' + gy(mv.y) + ' Z' + fmt(mv.z);
          if (lastF !== f) { s += ' F' + fmt(f); lastF = f; }
          push(s);
        } else {
          var code = mv.m === 'arcCCW' ? 'G03' : 'G02';
          var i = cur ? mv.cx - cur.x : 0;
          var j = cur ? mv.cy - cur.y : 0;
          push(code + ' X' + gx(mv.x) + ' Y' + gy(mv.y) + ' I' + fmt(i) + ' J' + fmt(j));
        }
        cur = { x: mv.x, y: mv.y, z: mv.z };
      });
    });

    push('G00 Z' + fmt(tool.safeZ));
    push('M05');
    push('M30');
    lines.push('%');
    return lines.join('\n');
  }

  /* ---------- 作业 ---------- */
  function buildJob(entities, params, meta) {
    var p = mergeParams(params);
    var issues = [];
    // 颜色 / 网格规则分类：网格=作业范围，绿=允许区，红=保留区，黄=强制路径
    var flat = flattenEntities(entities || []);
    var gridEnts = flat.filter(function (e) { return e && e.fill === 'grid'; });
    var greenEnts = flat.filter(function (e) { return e && e.color === 'green'; });
    var redEnts = flat.filter(function (e) { return e && e.color === 'red'; });
    var yellowEnts = flat.filter(function (e) { return e && e.color === 'yellow'; });
    var hasRules = !!(gridEnts.length || greenEnts.length || redEnts.length || yellowEnts.length);
    var defaultEnts = flat.filter(function (e) {
      return e && e.fill !== 'grid' && e.color !== 'green' && e.color !== 'red' && e.color !== 'yellow';
    });
    var contextFlat = meta && meta.contextEntities ? flattenEntities(meta.contextEntities) : flat;
    var contextRaw = rawLoopsFromEntities(contextFlat);

    var regions, rules;
    if (hasRules) {
      var rangeEnts = gridEnts.length ? gridEnts : (defaultEnts.length ? defaultEnts : greenEnts);
      regions = rangeEnts.length ? regionsFromEntities(rangeEnts, issues, '作业范围', contextRaw) : [];
      if (!regions.length && greenEnts.length && rangeEnts !== greenEnts) {
        regions = regionsFromEntities(greenEnts, null, '绿色范围', contextRaw);
      }
      if (!regions.length) regions = extractRegions(flat, issues);
      rules = {
        hasRules: true,
        jobRange: regions,
        allowed: greenEnts.length ? regionsFromEntities(greenEnts, issues, '绿色允许区', contextRaw) : null,
        keep: redEnts.length ? regionsFromEntities(redEnts, issues, '红色保留区', contextRaw) : null,
        forced: yellowPathsOf(yellowEnts)
      };
    } else {
      regions = extractRegions(entities || [], issues);
      rules = { hasRules: false, jobRange: regions, allowed: null, keep: null, forced: [] };
    }
    var job = {
      params: p, tool: p.tool, regions: regions, rules: rules,
      paths: [], issues: issues, gcode: '', canExport: false,
      stock: { x1: 0, y1: 0, x2: 0, y2: 0, topZ: 0, bottomZ: -p.stock.thickness },
      stats: { length: 0, minutes: 0, loops: regions.length, layers: 0 },
      meta: meta || {}
    };
    if (regions.length) {
      var bb = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
      regions.forEach(function (reg) {
        var rb = bboxPts(reg.outer);
        bb.x1 = Math.min(bb.x1, rb.x1); bb.y1 = Math.min(bb.y1, rb.y1);
        bb.x2 = Math.max(bb.x2, rb.x2); bb.y2 = Math.max(bb.y2, rb.y2);
      });
      var r = p.tool.dia / 2;
      // 强制黄色路径可能位于作业范围之外，毛坯需覆盖其走向，避免误报越界
      (rules.forced || []).forEach(function (f) {
        (f.pts || []).forEach(function (q) {
          bb.x1 = Math.min(bb.x1, q.x); bb.y1 = Math.min(bb.y1, q.y);
          bb.x2 = Math.max(bb.x2, q.x); bb.y2 = Math.max(bb.y2, q.y);
        });
      });
      // 毛坯余量需覆盖轮廓外偏置与圆弧进退刀的活动范围
      var margin = Math.max(
        p.stock.margin,
        r + (p.contour.on ? p.contour.arcR : 0) + 2
      );
      job.stock = {
        x1: bb.x1 - margin, y1: bb.y1 - margin,
        x2: bb.x2 + margin, y2: bb.y2 + margin,
        topZ: 0, bottomZ: -p.stock.thickness
      };
      var face = facePath(regions, p.tool, p.face, issues, rules);
      var contour = contourPath(regions, p.tool, p.contour, issues);
      // 轮廓路径关联全部源轮廓，供过切校验取最近边界
      var contourLoops = [];
      regions.forEach(function (reg) {
        contourLoops.push(orient(reg.outer, true));
        if (p.contour.holes) reg.holes.forEach(function (h) { contourLoops.push(orient(h, false)); });
      });
      contour.srcLoops = contourLoops;
      job.paths = [face, contour].filter(function (pa) { return pa.moves.length > 0; });
      job.stats.loops = regions.length;
      job.stats.layers = Math.max(
        p.face.on ? Math.ceil(p.face.depth / Math.min(p.face.ap, p.face.depth) - 1e-9) : 0,
        p.contour.on ? Math.ceil(p.contour.depth / Math.min(p.contour.ap, p.contour.depth) - 1e-9) : 0
      );
    }
    var totalLen = 0, minutes = 0;
    job.paths.forEach(function (pa) { totalLen += pa.length; minutes += pa.minutes; });
    job.stats.length = totalLen;
    job.stats.minutes = minutes;
    validate(job);
    job.canExport = !job.issues.some(function (it) { return it.level === 'error'; });
    job.gcode = postGcode(job);
    return job;
  }

  global.CADCNC = {
    DEFAULTS: DEFAULTS,
    mergeParams: mergeParams,
    loadParams: loadParams,
    saveParams: saveParams,
    buildRegions: buildRegions,
    extractRegions: extractRegions,
    facePath: facePath,
    contourPath: contourPath,
    buildJob: buildJob,
    validate: validate,
    postGcode: postGcode,
    samplePath: samplePath,
    moveSamples: moveSamples,
    distToLoop: distToLoop,
    pointInPoly: pointInPoly,
    insidePolys: insidePolys,
    keepPolygons: keepPolygons,
    regionPolys: regionPolys,
    orient: orient,
    offsetLoop: offsetLoop,
    fmt: fmt
  };
})(typeof window !== 'undefined' ? window : globalThis);
