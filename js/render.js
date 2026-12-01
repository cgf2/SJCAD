/* 手机CAD · Canvas 渲染 */
(function (global) {
  'use strict';
  const Geo = global.Geo;

  const COLORS = {
    bg: '#0d1117',
    grid: 'rgba(120, 150, 180, 0.075)',
    gridMajor: 'rgba(120, 150, 180, 0.13)',
    axis: 'rgba(120, 150, 180, 0.30)',
    entity: '#dbe7f0',
    selected: '#37c8ff',
    preview: '#ffb020',
    snap: '#37c8ff',
    label: '#9fb3c8',
    text: '#dbe7f0'
  };

  const LINE_COLORS = {
    red: '#ff5f6d', green: '#42d77d', yellow: '#ffd54a', blue: '#4aa8ff'
  };

  const FILLS = {
    blue: 'rgba(55, 200, 255, 0.15)',
    green: 'rgba(64, 220, 150, 0.15)',
    orange: 'rgba(255, 176, 32, 0.15)',
    purple: 'rgba(170, 130, 255, 0.16)'
  };

  function Renderer(canvas, app) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.app = app;
    this.W = 0;
    this.H = 0;
    this.dpr = 1;
    this.grid = true;
  }

  Renderer.prototype.resize = function () {
    const rect = this.canvas.getBoundingClientRect();
    const W = Math.max(1, Math.round(rect.width));
    const H = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(global.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.round(W * dpr);
    this.canvas.height = Math.round(H * dpr);
    this.W = W; this.H = H; this.dpr = dpr;
    return { W: W, H: H };
  };

  Renderer.prototype.screen = function (p) {
    return this.app.view.toScreen(p);
  };

  Renderer.prototype.draw = function () {
    const ctx = this.ctx;
    const app = this.app;
    const view = app.view;
    const W = this.W, H = this.H;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, W, H);

    if (this.grid) this.drawGrid(W, H);

    // 坐标轴
    ctx.save();
    ctx.setLineDash([]);
    const o = this.screen({ x: 0, y: 0 });
    ctx.strokeStyle = COLORS.axis;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, o.y + 0.5); ctx.lineTo(W, o.y + 0.5);
    ctx.moveTo(o.x + 0.5, 0); ctx.lineTo(o.x + 0.5, H);
    ctx.stroke();
    ctx.restore();

    // 图元
    const ents = app.model.entities;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < ents.length; i++) {
      if (!app.model.selected.has(ents[i].id)) this.strokeEntity(ents[i], COLORS.entity, 1.6, false);
    }
    // 选中高亮
    app.model.entities.forEach(function (e) {
      if (!app.model.selected.has(e.id)) return;
      // 青色光晕表示选择状态，线条本体仍实时显示自定义颜色
      this.strokeEntity(e, COLORS.selected, 4.0, true, true);
      this.strokeEntity(e, COLORS.selected, 1.8, false);
    }, this);

    // 尺寸标注
    if (global.CADDims) global.CADDims.draw(this, app);

    // 测量标注
    if (app.overlay) this.drawOverlay(app.overlay);

    // 几何约束标记
    if (global.CADConstraints) global.CADConstraints.drawMarks(this, app);

    // 工具预览
    if (app.tool && app.tool.onRender) {
      ctx.save();
      app.tool.onRender(ctx, this);
      ctx.restore();
    }

    // 捕捉标记
    if (app.snapInfo && performance.now() - app.snapInfo.t < 1400) {
      this.drawSnap(app.snapInfo);
    }
  };

  Renderer.prototype.drawGrid = function (W, H) {
    const view = this.app.view;
    let step = Math.pow(10, Math.floor(Math.log10(64 / view.scale)));
    const mult = [1, 2, 5, 10];
    for (let i = 0; i < mult.length; i++) {
      if (step * mult[i] * view.scale >= 56) { step *= mult[i]; break; }
    }
    const ctx = this.ctx;
    const x1 = view.toWorld({ x: 0, y: 0 }).x;
    const x2 = view.toWorld({ x: W, y: 0 }).x;
    const y1 = view.toWorld({ x: 0, y: H }).y;
    const y2 = view.toWorld({ x: 0, y: 0 }).y;
    const startX = Math.floor(x1 / step) * step;
    const startY = Math.floor(y1 / step) * step;
    if ((x2 - x1) / step > 400 || (y2 - y1) / step > 400) return;

    ctx.save();
    ctx.setLineDash([]);
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = startX; x <= x2; x += step) {
      const s = this.screen({ x: x, y: 0 }).x;
      const major = Math.abs(x / step) % 5 < 1e-6;
      if (major) continue;
      ctx.moveTo(Math.round(s) + 0.5, 0);
      ctx.lineTo(Math.round(s) + 0.5, H);
    }
    for (let y = startY; y <= y2; y += step) {
      const s = this.screen({ x: 0, y: y }).y;
      const major = Math.abs(y / step) % 5 < 1e-6;
      if (major) continue;
      ctx.moveTo(0, Math.round(s) + 0.5);
      ctx.lineTo(W, Math.round(s) + 0.5);
    }
    ctx.stroke();

    ctx.strokeStyle = COLORS.gridMajor;
    ctx.beginPath();
    for (let x = startX; x <= x2; x += step) {
      if (Math.abs(x / step) % 5 >= 1e-6) continue;
      const s = this.screen({ x: x, y: 0 }).x;
      ctx.moveTo(Math.round(s) + 0.5, 0);
      ctx.lineTo(Math.round(s) + 0.5, H);
    }
    for (let y = startY; y <= y2; y += step) {
      if (Math.abs(y / step) % 5 >= 1e-6) continue;
      const s = this.screen({ x: 0, y: y }).y;
      ctx.moveTo(0, Math.round(s) + 0.5);
      ctx.lineTo(W, Math.round(s) + 0.5);
    }
    ctx.stroke();
    ctx.restore();
  };

  Renderer.prototype.pathEntity = function (ent) {
    const ctx = this.ctx;
    ctx.beginPath();
    if (ent.type === 'region') {
      const loops = ent.loops || [];
      if (!loops.length) return false;
      loops.forEach(function (loop) {
        loop.forEach(function (q, i) {
          const s = this.screen(q);
          if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
        }, this);
        ctx.closePath();
      }, this);
      return true;
    }
    if (ent.type === 'line') {
      const a = this.screen(ent.p1), b = this.screen(ent.p2);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      return true;
    }
    if (ent.type === 'point') {
      const p = this.screen(ent.p);
      const r = 4.5;
      ctx.moveTo(p.x - r - 2, p.y); ctx.lineTo(p.x + r + 2, p.y);
      ctx.moveTo(p.x, p.y - r - 2); ctx.lineTo(p.x, p.y + r + 2);
      return true;
    }
    if (ent.type === 'circle' || ent.type === 'arc') {
      const sw = ent.type === 'arc' ? Geo.arcSweep(ent) : Geo.TAU;
      if (sw < 1e-9) return false;
      const rPx = ent.r * this.app.view.scale;
      const n = Geo.clamp(Math.ceil(sw * rPx / 6), 24, 360);
      const start = ent.type === 'arc' ? ent.a0 : 0;
      for (let i = 0; i <= n; i++) {
        const a = ent.ccw === false ? start - sw * i / n : start + sw * i / n;
        const p = this.screen(Geo.polar(ent.c, ent.r, a));
        if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      }
      if (ent.type === 'circle') ctx.closePath();
      return true;
    }
    if (ent.type === 'rect') {
      const a = this.screen({ x: ent.x1, y: ent.y2 });
      const b = this.screen({ x: ent.x2, y: ent.y1 });
      ctx.rect(a.x, a.y, b.x - a.x, b.y - a.y);
      return true;
    }
    if (ent.type === 'poly') {
      const pts = ent.pts || [];
      if (pts.length < 2) return false;
      pts.forEach(function (q, i) {
        const s = this.screen(q);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }, this);
      if (ent.closed !== false) ctx.closePath();
      return true;
    }
    if (ent.type === 'spline') {
      const pts = Geo.splinePolyline(ent, 96);
      if (pts.length < 2) return false;
      pts.forEach(function (q, i) {
        const s = this.screen(q);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }, this);
      if (ent.closed) ctx.closePath();
      return true;
    }
    return false;
  };

  Renderer.prototype.fillEntity = function (ent) {
    if (!ent.fill || ent.fill === 'none') return;
    const ctx = this.ctx;
    const color = FILLS[ent.fill];
    // 旧文档中的纯色仅作兼容渲染；新建与编辑只提供两种线纹填充
    if (color) {
      ctx.save();
      ctx.fillStyle = color;
      if (ent.type === 'region') ctx.fill('evenodd');
      else ctx.fill();
      ctx.restore();
      return;
    }
    if (ent.fill !== 'hatch45' && ent.fill !== 'grid') return;
    const bbox = Geo.entityBBox(ent);
    if (!bbox) return;
    const p1 = this.screen({ x: bbox.x1, y: bbox.y1 });
    const p2 = this.screen({ x: bbox.x2, y: bbox.y2 });
    const left = Math.min(p1.x, p2.x) - 2, right = Math.max(p1.x, p2.x) + 2;
    const top = Math.min(p1.y, p2.y) - 2, bottom = Math.max(p1.y, p2.y) + 2;
    const scale = this.app.view.scale || 1;
    const lines = [];
    let lineWidth = 1;
    if (ent.fill === 'hatch45') {
      const density = Math.min(100, Math.max(1, Number(ent.hatchDensity) || 20));
      // 20% 为标准密度：密度越高线数越多；间距独立控制基准距离
      const spacing = Math.max(2, Math.max(0.1, Number(ent.hatchSpacing) || 10) * (20 / density) * scale);
      lineWidth = 1;
      // 世界坐标 45° 映射到屏幕后为 y=-x+b，即 x+y=常数
      const minC = left + top, maxC = right + bottom;
      let start = minC;
      if (maxC - minC < spacing) start = (minC + maxC) / 2;
      for (let c = start; c <= maxC + 1e-6; c += spacing) {
        lines.push([{ x: left, y: c - left }, { x: right, y: c - right }]);
      }
    } else {
      const size = Math.max(2, Math.max(0.1, Number(ent.gridSize) || 12) * scale);
      lineWidth = Math.min(20, Math.max(0.2, Number(ent.gridWidth) || 1));
      // 45° 斜向网格：两组正交的对角线，间距 / 线宽沿用原网格参数
      function pushDiagonal(c, slope) {
        const pts = [];
        function add(x, y) {
          if (x < left - 1e-6 || x > right + 1e-6 || y < top - 1e-6 || y > bottom + 1e-6) return;
          for (let i = 0; i < pts.length; i++) {
            if (Math.abs(pts[i].x - x) < 1e-6 && Math.abs(pts[i].y - y) < 1e-6) return;
          }
          pts.push({ x: x, y: y });
        }
        if (slope > 0) {
          add(left, left + c); add(right, right + c); add(top - c, top); add(bottom - c, bottom);
        } else {
          add(left, c - left); add(right, c - right); add(c - top, top); add(c - bottom, bottom);
        }
        if (pts.length >= 2) lines.push([pts[0], pts[1]]);
      }
      [[1, top - right, bottom - left], [-1, left + top, right + bottom]].forEach(function (fam) {
        const c0 = fam[1], c1 = fam[2];
        let start = c0;
        if (c1 - c0 < size) start = (c0 + c1) / 2;
        for (let c = start; c <= c1 + 1e-6; c += size) pushDiagonal(c, fam[0]);
      });
    }
    ctx.save();
    if (ent.type === 'region') ctx.clip('evenodd');
    else ctx.clip();
    ctx.beginPath();
    lines.forEach(function (seg) {
      ctx.moveTo(seg[0].x, seg[0].y);
      ctx.lineTo(seg[1].x, seg[1].y);
    });
    ctx.strokeStyle = 'rgba(110, 190, 230, 0.58)';
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'butt';
    ctx.setLineDash([]);
    ctx.stroke();
    ctx.restore();
  };

  Renderer.prototype.strokeEntity = function (ent, color, width, glow, baseOnly) {
    const ctx = this.ctx;
    if (!baseOnly && ent.color && LINE_COLORS[ent.color]) color = LINE_COLORS[ent.color];
    if (ent.type === 'group') {
      const kids = ent.children || [];
      for (let i = 0; i < kids.length; i++) this.strokeEntity(kids[i], color, width, glow, baseOnly);
      return;
    }
    if (ent.type === 'point') {
      const p = this.screen(ent.p);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3, 0, Geo.TAU);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(p.x - 7, p.y); ctx.lineTo(p.x + 7, p.y);
      ctx.moveTo(p.x, p.y - 7); ctx.lineTo(p.x, p.y + 7);
      ctx.stroke();
      ctx.restore();
      return;
    }
    if (!this.pathEntity(ent)) return;
    if (ent.type === 'region' || ent.type === 'rect' || ent.type === 'circle' || ent.type === 'poly' ||
      (ent.type === 'spline' && ent.closed)) {
      this.fillEntity(ent);
      // 线纹使用独立的临时路径，描边前恢复原图形边界
      if (ent.fill === 'hatch45' || ent.fill === 'grid') this.pathEntity(ent);
    }
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (ent.style === 'dashed') ctx.setLineDash([8, 6]);
    else if (ent.style === 'center') ctx.setLineDash([16, 4, 3, 4]);
    else ctx.setLineDash([]);
    if (glow) {
      ctx.shadowColor = color;
      ctx.shadowBlur = 7;
    }
    ctx.stroke();
    ctx.restore();
    // 圆心标记：小圆点 + 十字，随图元一起绘制（用于初始示例圆）
    if (ent.type === 'circle' && ent.centerMark) {
      const p = this.screen(ent.c);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2.5, 0, Geo.TAU);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(p.x - 9, p.y); ctx.lineTo(p.x + 9, p.y);
      ctx.moveTo(p.x, p.y - 9); ctx.lineTo(p.x, p.y + 9);
      ctx.stroke();
      ctx.restore();
    }
  };

  /** 工具预览：保留填充与边框样式，但用预览色虚线显示 */
  Renderer.prototype.previewEntity = function (ent) {
    if (!this.pathEntity(ent)) return;
    const ctx = this.ctx;
    if (ent.type === 'region' || ent.type === 'rect' || ent.type === 'circle' || ent.type === 'poly' ||
      (ent.type === 'spline' && ent.closed)) {
      this.fillEntity(ent);
      // 线纹使用独立的临时路径，描边前恢复原图形边界
      if (ent.fill === 'hatch45' || ent.fill === 'grid') this.pathEntity(ent);
    }
    ctx.save();
    ctx.strokeStyle = COLORS.preview;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.setLineDash(ent.style === 'center' ? [16, 4, 3, 4] : ent.style === 'dashed' ? [8, 6] : [6, 5]);
    ctx.stroke();
    ctx.restore();
  };

  Renderer.prototype.ghostEntity = function (ent) {
    const ctx = this.ctx;
    if (!this.pathEntity(ent)) return;
    ctx.save();
    ctx.strokeStyle = COLORS.preview;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([6, 5]);
    ctx.stroke();
    ctx.restore();
  };

  Renderer.prototype.previewLine = function (a, b) {
    const ctx = this.ctx;
    const sa = this.screen(a), sb = this.screen(b);
    ctx.save();
    ctx.strokeStyle = COLORS.preview;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(sa.x, sa.y);
    ctx.lineTo(sb.x, sb.y);
    ctx.stroke();
    ctx.restore();
  };

  Renderer.prototype.previewCircle = function (c, r) {
    const ctx = this.ctx;
    const s = this.screen(c);
    ctx.save();
    ctx.strokeStyle = COLORS.preview;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 5]);
    ctx.beginPath();
    ctx.arc(s.x, s.y, Math.max(0.5, r * this.app.view.scale), 0, Geo.TAU);
    ctx.stroke();
    ctx.restore();
  };

  Renderer.prototype.previewArc = function (arc) {
    const ctx = this.ctx;
    const sw = Geo.arcSweep(arc);
    if (sw < 1e-9) return;
    const rPx = arc.r * this.app.view.scale;
    const n = Geo.clamp(Math.ceil(sw * rPx / 6), 16, 240);
    ctx.save();
    ctx.strokeStyle = COLORS.preview;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      const a = arc.ccw ? arc.a0 + sw * i / n : arc.a0 - sw * i / n;
      const p = this.screen(Geo.polar(arc.c, arc.r, a));
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
    ctx.restore();
  };

  Renderer.prototype.previewRect = function (rect) {
    const ctx = this.ctx;
    const a = this.screen({ x: rect.x1, y: rect.y2 });
    const b = this.screen({ x: rect.x2, y: rect.y1 });
    ctx.save();
    ctx.fillStyle = 'rgba(55, 200, 255, 0.08)';
    ctx.strokeStyle = COLORS.selected;
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
    ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    ctx.restore();
  };

  Renderer.prototype.previewMarker = function (p, text) {
    const ctx = this.ctx;
    const s = this.screen(p);
    ctx.save();
    ctx.strokeStyle = COLORS.preview;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(s.x, s.y, 6, 0, Geo.TAU);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(s.x - 10, s.y); ctx.lineTo(s.x + 10, s.y);
    ctx.moveTo(s.x, s.y - 10); ctx.lineTo(s.x, s.y + 10);
    ctx.stroke();
    if (text) this.label(text, { x: s.x + 12, y: s.y - 12 }, COLORS.preview);
    ctx.restore();
  };

  Renderer.prototype.previewLabel = function (text, worldPt) {
    const s = this.screen(worldPt);
    this.label(text, { x: s.x + 12, y: s.y - 12 }, COLORS.preview);
  };

  Renderer.prototype.drawSnap = function (info) {
    const s = this.screen(info.p);
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = COLORS.snap;
    ctx.fillStyle = 'rgba(55, 200, 255, 0.15)';
    ctx.lineWidth = 1.6;
    if (info.type === '圆心') {
      // 圆心捕捉：圆圈 + 十字，和端点/中点标记区分
      ctx.beginPath();
      ctx.arc(s.x, s.y, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(s.x - 12, s.y); ctx.lineTo(s.x + 12, s.y);
      ctx.moveTo(s.x, s.y - 12); ctx.lineTo(s.x, s.y + 12);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(s.x, s.y - 8);
      ctx.lineTo(s.x + 8, s.y);
      ctx.lineTo(s.x, s.y + 8);
      ctx.lineTo(s.x - 8, s.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    if (info.type) this.label(info.type, { x: s.x + 12, y: s.y + 18 }, COLORS.snap);
    ctx.restore();
  };

  Renderer.prototype.label = function (text, screenPt, color, opts) {
    opts = opts || {};
    const ctx = this.ctx;
    const size = opts.size > 0 ? opts.size : 11;
    const font = opts.font || '-apple-system, "PingFang SC", system-ui, sans-serif';
    ctx.save();
    ctx.font = size + 'px ' + font;
    const w = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(13, 17, 23, 0.82)';
    ctx.strokeStyle = 'rgba(42, 52, 65, 0.9)';
    ctx.lineWidth = 1;
    const x = screenPt.x, y = screenPt.y;
    const h = size + 7;
    ctx.beginPath();
    if (ctx.roundRect) {
      ctx.roundRect(x - 4, y - size - 2, w + 10, h, 5);
    } else {
      ctx.rect(x - 4, y - size - 2, w + 10, h);
    }
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color || COLORS.text;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 1, y - 3);
    ctx.restore();
  };

  Renderer.prototype.drawOverlay = function (ov) {
    const ctx = this.ctx;
    if (ov.type === 'length') {
      const p = this.screen(ov.at);
      this.label(ov.text, { x: p.x + 10, y: p.y - 14 }, COLORS.selected);
      return;
    }
    if (ov.type === 'dim') {
      const a = this.screen(ov.a), b = this.screen(ov.b);
      ctx.save();
      ctx.strokeStyle = COLORS.selected;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      [[a.x, a.y], [b.x, b.y]].forEach(function (p) {
        ctx.beginPath();
        ctx.arc(p[0], p[1], 3.5, 0, Geo.TAU);
        ctx.fillStyle = COLORS.selected;
        ctx.fill();
      });
      ctx.restore();
      const mid = { x: (a.x + b.x) / 2 + 10, y: (a.y + b.y) / 2 - 12 };
      this.label(ov.text, mid, COLORS.selected);
    }
  };

  global.CADRenderer = Renderer;
})(typeof window !== 'undefined' ? window : globalThis);
