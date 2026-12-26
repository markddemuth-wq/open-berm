// Original shaded-relief topographic & terrain Canvas map engine
// Supports Topo & Terrain layers, marching-squares contours, rivers, forest shading,
// smooth curved trail routes, directional chevrons, scale bar, compass rose, and ride map covers.

const DIFFICULTY_COLORS = {
  Beginner: '#16a34a',
  Intermediate: '#0284c7',
  Advanced: '#ea580c',
  Expert: '#1e293b',
};

// Deterministic multi-octave 2D terrain elevation & moisture field
function hash2d(ix, iy) {
  const n = Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function smoothNoise(x, y) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);

  const a = hash2d(ix, iy);
  const b = hash2d(ix + 1, iy);
  const c = hash2d(ix, iy + 1);
  const d = hash2d(ix + 1, iy + 1);

  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm(x, y) {
  let val = 0;
  let amp = 0.55;
  let freq = 1;
  for (let i = 0; i < 4; i += 1) {
    val += amp * smoothNoise(x * freq, y * freq);
    freq *= 2.05;
    amp *= 0.48;
  }
  return val;
}

function detectBiome(lat, lng) {
  // Moab / Sedona desert canyon regions
  if (lat > 33 && lat < 40 && lng < -108 && lng > -114) {
    return 'desert';
  }
  // Pacific Northwest / Bellingham alpine forest
  if (lat > 45 && lng < -118) {
    return 'pnw';
  }
  return 'forest';
}

function sampleElevationFeet(lat, lng) {
  const x = lng * 42;
  const y = lat * 42;
  const ridge = 1 - Math.abs(fbm(x * 0.75 + 3.1, y * 0.75 - 1.7) * 2 - 1);
  const base = fbm(x * 1.15 - 2.4, y * 1.15 + 5.2);
  const detail = fbm(x * 3.1 + 7.4, y * 3.1 + 2.9) * 0.25;
  const raw = base * 0.55 + ridge * 0.35 + detail;
  return 780 + raw * 1950;
}

function sampleMoisture(lat, lng) {
  return fbm(lng * 36 + 11.2, lat * 36 - 4.8);
}

function lerp(a, b, t) {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

function getBiomeRgb(elevFt, moisture, biome, layer) {
  const norm = Math.max(0, Math.min(1, (elevFt - 900) / 1700));
  if (biome === 'desert') {
    if (layer === 'relief') {
      return [
        lerp(186, 224, norm) - moisture * 18,
        lerp(122, 168, norm) - moisture * 8,
        lerp(88, 126, norm),
      ];
    }
    return [
      lerp(245, 232, norm),
      lerp(236, 214, norm),
      lerp(220, 194, norm),
    ];
  }

  if (layer === 'relief') {
    const forestBoost = moisture > 0.52 ? 1 : 0.4;
    if (norm < 0.14) return [112, 148, 110];
    if (norm < 0.62) {
      return [
        lerp(72, 108, norm) - forestBoost * 16,
        lerp(116, 142, norm) + forestBoost * 6,
        lerp(76, 98, norm) - forestBoost * 10,
      ];
    }
    return [
      lerp(128, 188, (norm - 0.62) / 0.38),
      lerp(144, 192, (norm - 0.62) / 0.38),
      lerp(124, 182, (norm - 0.62) / 0.38),
    ];
  }

  // Topo map style: clean alpine cream + woodland green tint + sunlit highlands
  if (moisture > 0.54 && norm < 0.72) {
    return [
      lerp(217, 206, norm),
      lerp(234, 226, norm),
      lerp(210, 202, norm),
    ];
  }
  return [
    lerp(242, 234, norm),
    lerp(244, 236, norm),
    lerp(235, 224, norm),
  ];
}

function renderTerrainAndContours(ctx, width, height, center, zoom, layer = 'topo') {
  const scale = 3600 * zoom;
  const cell = 5;
  const cols = Math.ceil(width / cell) + 2;
  const rows = Math.ceil(height / cell) + 2;
  const biome = detectBiome(center.lat, center.lng);

  // Sample elevation grid
  const elevGrid = new Float32Array(cols * rows);
  const moistGrid = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r += 1) {
    const py = r * cell;
    const lat = center.lat - (py - height / 2) / scale;
    for (let c = 0; c < cols; c += 1) {
      const px = c * cell;
      const lng = center.lng + (px - width / 2) / scale;
      const idx = r * cols + c;
      elevGrid[idx] = sampleElevationFeet(lat, lng);
      moistGrid[idx] = sampleMoisture(lat, lng);
    }
  }

  // Paint shaded-relief offscreen buffer
  const off = document.createElement('canvas');
  off.width = cols;
  off.height = rows;
  const octx = off.getContext('2d');
  const imgData = octx.createImageData(cols, rows);
  const data = imgData.data;

  // Sun vector from NW
  const sunX = -0.65;
  const sunY = -0.65;
  const sunZ = 0.42;

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const idx = r * cols + c;
      const eL = elevGrid[r * cols + Math.max(0, c - 1)];
      const eR = elevGrid[r * cols + Math.min(cols - 1, c + 1)];
      const eU = elevGrid[Math.max(0, r - 1) * cols + c];
      const eD = elevGrid[Math.min(rows - 1, r + 1) * cols + c];

      const dx = (eR - eL) * 0.015;
      const dy = (eD - eU) * 0.015;
      const nx = -dx;
      const ny = -dy;
      const nz = 1;
      const len = Math.hypot(nx, ny, nz) || 1;
      const shade = (nx * sunX + ny * sunY + nz * sunZ) / len;
      const hillFactor = layer === 'relief' ? 0.72 + shade * 0.56 : 0.88 + shade * 0.22;

      const [baseR, baseG, baseB] = getBiomeRgb(elevGrid[idx], moistGrid[idx], biome, layer);
      const pIdx = idx * 4;
      data[pIdx] = Math.max(0, Math.min(255, baseR * hillFactor));
      data[pIdx + 1] = Math.max(0, Math.min(255, baseG * hillFactor));
      data[pIdx + 2] = Math.max(0, Math.min(255, baseB * hillFactor));
      data[pIdx + 3] = 255;
    }
  }
  octx.putImageData(imgData, 0, 0);

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, 0, 0, (cols - 1) * cell, (rows - 1) * cell);
  ctx.restore();

  // Draw winding creek / river along terrain valley curve
  const riverAnchorLat = Math.round(center.lat * 25) / 25;
  const riverAnchorLng = Math.round(center.lng * 25) / 25;
  ctx.save();
  ctx.beginPath();
  for (let i = -14; i <= 14; i += 1) {
    const t = i * 0.006;
    const rLat = riverAnchorLat + t * 0.75 + Math.sin(i * 0.55) * 0.0045;
    const rLng = riverAnchorLng + t + Math.cos(i * 0.4) * 0.0055;
    const px = width / 2 + (rLng - center.lng) * scale;
    const py = height / 2 - (rLat - center.lat) * scale;
    if (i === -14) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.strokeStyle = layer === 'relief' ? 'rgba(56, 146, 204, 0.72)' : 'rgba(96, 165, 220, 0.55)';
  ctx.lineWidth = Math.max(2.5, Math.min(7, zoom * 3.5));
  ctx.lineCap = 'round';
  ctx.stroke();

  // Subtle dashed fire-road / county connector in background
  ctx.beginPath();
  for (let i = -12; i <= 12; i += 1) {
    const t = i * 0.007;
    const fLat = riverAnchorLat - 0.014 - t * 0.45 + Math.sin(i * 0.35) * 0.003;
    const fLng = riverAnchorLng + t * 1.1;
    const px = width / 2 + (fLng - center.lng) * scale;
    const py = height / 2 - (fLat - center.lat) * scale;
    if (i === -12) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.strokeStyle = layer === 'relief' ? 'rgba(255,255,255,0.28)' : 'rgba(130, 125, 110, 0.38)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 5]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();

  // Marching-squares contour lines (every 120 ft; bold index every 360 ft)
  const interval = 120;
  const minElev = 960;
  const maxElev = 2640;
  const labeledLevels = new Set();

  for (let level = minElev; level <= maxElev; level += interval) {
    const isIndex = (level - minElev) % (interval * 3) === 0;
    ctx.beginPath();
    let labelPt = null;

    for (let r = 0; r < rows - 1; r += 1) {
      for (let c = 0; c < cols - 1; c += 1) {
        const v0 = elevGrid[r * cols + c];
        const v1 = elevGrid[r * cols + c + 1];
        const v2 = elevGrid[(r + 1) * cols + c + 1];
        const v3 = elevGrid[(r + 1) * cols + c];

        let mask = 0;
        if (v0 >= level) mask |= 1;
        if (v1 >= level) mask |= 2;
        if (v2 >= level) mask |= 4;
        if (v3 >= level) mask |= 8;
        if (mask === 0 || mask === 15) continue;

        const interp = (a, b) => (level - a) / (b - a || 1e-6);
        const x0 = c * cell;
        const y0 = r * cell;
        const top = { x: x0 + interp(v0, v1) * cell, y: y0 };
        const right = { x: x0 + cell, y: y0 + interp(v1, v2) * cell };
        const bottom = { x: x0 + interp(v3, v2) * cell, y: y0 + cell };
        const left = { x: x0, y: y0 + interp(v0, v3) * cell };

        const addSeg = (p, q) => {
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          if (
            isIndex &&
            !labelPt &&
            p.x > 60 &&
            p.x < width - 70 &&
            p.y > 40 &&
            p.y < height - 40
          ) {
            labelPt = p;
          }
        };

        switch (mask) {
          case 1:
          case 14:
            addSeg(left, top);
            break;
          case 2:
          case 13:
            addSeg(top, right);
            break;
          case 3:
          case 12:
            addSeg(left, right);
            break;
          case 4:
          case 11:
            addSeg(right, bottom);
            break;
          case 5:
            addSeg(left, top);
            addSeg(right, bottom);
            break;
          case 6:
          case 9:
            addSeg(top, bottom);
            break;
          case 7:
          case 8:
            addSeg(left, bottom);
            break;
          case 10:
            addSeg(top, right);
            addSeg(left, bottom);
            break;
          default:
            break;
        }
      }
    }

    if (layer === 'topo') {
      ctx.strokeStyle = isIndex ? 'rgba(122, 98, 72, 0.42)' : 'rgba(138, 116, 90, 0.2)';
    } else {
      ctx.strokeStyle = isIndex ? 'rgba(255, 255, 255, 0.25)' : 'rgba(255, 255, 255, 0.1)';
    }
    ctx.lineWidth = isIndex ? 1.25 : 0.7;
    ctx.stroke();

    if (labelPt && !labeledLevels.has(level) && layer === 'topo') {
      labeledLevels.add(level);
      ctx.save();
      ctx.font = '600 9px -apple-system, BlinkMacSystemFont, sans-serif';
      const txt = `${level.toLocaleString()} ft`;
      const tw = ctx.measureText(txt).width;
      ctx.fillStyle = 'rgba(244, 245, 238, 0.85)';
      ctx.fillRect(labelPt.x - 2, labelPt.y - 7, tw + 4, 11);
      ctx.fillStyle = 'rgba(105, 84, 62, 0.9)';
      ctx.fillText(txt, labelPt.x, labelPt.y + 1);
      ctx.restore();
    }
  }
}

function drawSmoothCurve(ctx, pts) {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 2) {
    ctx.lineTo(pts[1].x, pts[1].y);
    return;
  }
  for (let i = 1; i < pts.length - 1; i += 1) {
    const mx = (pts[i].x + pts[i + 1].x) / 2;
    const my = (pts[i].y + pts[i + 1].y) / 2;
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x, last.y);
}

function drawChevrons(ctx, pts, color) {
  if (pts.length < 4) return;
  const step = Math.max(4, Math.floor(pts.length / 6));
  ctx.save();
  ctx.strokeStyle = '#ffffff';
  ctx.fillStyle = color;
  ctx.lineWidth = 1.6;
  for (let i = step; i < pts.length - 2; i += step) {
    const a = pts[i - 1];
    const b = pts[i + 1];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    ctx.save();
    ctx.translate(pts[i].x, pts[i].y);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.moveTo(-4, -3.5);
    ctx.lineTo(3.5, 0);
    ctx.lineTo(-4, 3.5);
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

function drawMapHud(ctx, width, height, zoom, layer, showCompass = true) {
  ctx.save();

  // Dynamic Scale Bar (bottom-left)
  const pixelsPerDeg = 3600 * zoom;
  const milesPerDeg = 60; // approximate mid-latitude scale
  const milesPerPx = milesPerDeg / pixelsPerDeg;
  const targetPx = 76;
  const rawMiles = milesPerPx * targetPx;
  const niceSteps = [0.25, 0.5, 1, 2, 5, 10, 20, 50];
  const niceMiles = niceSteps.find((s) => s >= rawMiles * 0.75) || 5;
  const barPx = Math.max(36, Math.min(110, niceMiles / milesPerPx));

  const bx = 14;
  const by = height - 16;
  ctx.fillStyle = layer === 'relief' ? 'rgba(15, 24, 19, 0.72)' : 'rgba(255, 255, 255, 0.88)';
  ctx.beginPath();
  ctx.roundRect(bx - 6, by - 20, barPx + 14, 26, 7);
  ctx.fill();

  ctx.strokeStyle = layer === 'relief' ? '#f8fafc' : '#1e293b';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(bx, by - 5);
  ctx.lineTo(bx, by);
  ctx.lineTo(bx + barPx, by);
  ctx.lineTo(bx + barPx, by - 5);
  ctx.stroke();

  ctx.font = '700 10px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillStyle = layer === 'relief' ? '#f8fafc' : '#1e293b';
  ctx.fillText(`${niceMiles} mi`, bx + 4, by - 7);

  // Compass Rose (top-right)
  if (showCompass && width > 300) {
    const cx = width - 26;
    const cy = 26;
    ctx.fillStyle = layer === 'relief' ? 'rgba(15, 24, 19, 0.75)' : 'rgba(255, 255, 255, 0.9)';
    ctx.beginPath();
    ctx.arc(cx, cy, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(15, 118, 110, 0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(cx, cy - 10);
    ctx.lineTo(cx - 4, cy + 2);
    ctx.lineTo(cx + 4, cy + 2);
    ctx.closePath();
    ctx.fillStyle = '#ea580c';
    ctx.fill();

    ctx.font = '800 8px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillStyle = layer === 'relief' ? '#f8fafc' : '#18231c';
    ctx.textAlign = 'center';
    ctx.fillText('N', cx, cy + 11);
  }

  ctx.restore();
}

export class TopoMap {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.center = options.center || { lat: 36.3729, lng: -94.2088 };
    this.zoom = options.zoom || 1;
    this.layer = options.layer || 'topo';
    this.showHud = options.showHud !== false;
    this.routes = [];
    this.pins = [];
    this.userLocation = null;
    this.selectedId = null;
    this.interactivePinMode = Boolean(options.interactivePinMode);
    this.onPinClick = options.onPinClick || null;
    this.onRouteClick = options.onRouteClick || null;
    this.onMapClick = options.onMapClick || null;
    this.onViewportChange = options.onViewportChange || null;
    this._wheelTimer = null;

    this.isDragging = false;
    this.dragMoved = false;
    this.lastPointer = { x: 0, y: 0 };
    this.hoverItem = null;

    this._terrainCache = null;
    this._terrainKey = '';

    this._bindEvents();
    this.resize();
  }

  _bindEvents() {
    window.addEventListener('resize', () => this.resize());

    this.canvas.addEventListener('pointerdown', (e) => {
      this.isDragging = true;
      this.dragMoved = false;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.canvas.setPointerCapture?.(e.pointerId);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;

      if (this.isDragging) {
        const dx = e.clientX - this.lastPointer.x;
        const dy = e.clientY - this.lastPointer.y;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          this.dragMoved = true;
        }
        const scale = this._pixelsPerDegree();
        this.center.lng -= dx / scale;
        this.center.lat += dy / scale;
        this.lastPointer = { x: e.clientX, y: e.clientY };
        this.render();
        return;
      }

      const hit = this._hitTest(px, py);
      if (hit !== this.hoverItem) {
        this.hoverItem = hit;
        this.canvas.style.cursor = hit ? 'pointer' : this.interactivePinMode ? 'crosshair' : 'grab';
        this.render();
      }
    });

    this.canvas.addEventListener('pointerup', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const wasDrag = this.dragMoved;
      this.isDragging = false;

      if (!wasDrag) {
        const hit = this._hitTest(px, py);
        if (hit?.kind === 'pin' && this.onPinClick) {
          this.onPinClick(hit.item);
        } else if (hit?.kind === 'route' && this.onRouteClick) {
          this.onRouteClick(hit.item);
        } else if (this.interactivePinMode && this.onMapClick) {
          const coords = this.pixelToLatLng(px, py);
          this.onMapClick(coords);
        }
      } else if (this.onViewportChange) {
        this.onViewportChange({ center: { ...this.center }, zoom: this.zoom });
      }
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        this.zoom = Math.max(0.08, Math.min(8, this.zoom * factor));
        this.render();
        if (this.onViewportChange) {
          clearTimeout(this._wheelTimer);
          this._wheelTimer = setTimeout(() => {
            this.onViewportChange({ center: { ...this.center }, zoom: this.zoom });
          }, 260);
        }
      },
      { passive: false }
    );
  }

  getViewportCenter() {
    return { ...this.center };
  }

  zoomIn() {
    this.zoom = Math.min(8, this.zoom * 1.3);
    this.render();
    this.onViewportChange?.({ center: { ...this.center }, zoom: this.zoom });
  }

  zoomOut() {
    this.zoom = Math.max(0.08, this.zoom / 1.3);
    this.render();
    this.onViewportChange?.({ center: { ...this.center }, zoom: this.zoom });
  }

  setLayer(layer) {
    this.layer = layer === 'relief' ? 'relief' : 'topo';
    this._terrainKey = '';
    this.render();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(240, Math.round(rect.width));
    const height = Math.max(180, Math.round(rect.height));
    this.canvas.width = width * dpr;
    this.canvas.height = height * dpr;
    this.width = width;
    this.height = height;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._terrainKey = '';
    this.render();
  }

  _pixelsPerDegree() {
    return 3600 * this.zoom;
  }

  latLngToPixel(lat, lng) {
    const scale = this._pixelsPerDegree();
    return {
      x: this.width / 2 + (lng - this.center.lng) * scale,
      y: this.height / 2 - (lat - this.center.lat) * scale,
    };
  }

  pixelToLatLng(x, y) {
    const scale = this._pixelsPerDegree();
    return {
      lat: Number((this.center.lat - (y - this.height / 2) / scale).toFixed(5)),
      lng: Number((this.center.lng + (x - this.width / 2) / scale).toFixed(5)),
    };
  }

  setData({ center, routes, pins, userLocation, selectedId, fitBounds = false }) {
    if (center) this.center = { ...center };
    if (Array.isArray(routes)) this.routes = routes;
    if (Array.isArray(pins)) this.pins = pins;
    if (userLocation !== undefined) this.userLocation = userLocation;
    if (selectedId !== undefined) this.selectedId = selectedId;

    if (fitBounds) {
      this.fitAll();
    } else {
      this.render();
    }
  }

  fitAll() {
    const points = [];
    for (const p of this.pins) {
      if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) points.push({ lat: p.lat, lng: p.lng });
    }
    for (const r of this.routes) {
      for (const pt of r.route || []) points.push(pt);
    }
    if (this.userLocation) points.push(this.userLocation);

    if (!points.length) {
      this.render();
      return;
    }

    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    for (const pt of points) {
      if (pt.lat < minLat) minLat = pt.lat;
      if (pt.lat > maxLat) maxLat = pt.lat;
      if (pt.lng < minLng) minLng = pt.lng;
      if (pt.lng > maxLng) maxLng = pt.lng;
    }

    this.center = {
      lat: (minLat + maxLat) / 2,
      lng: (minLng + maxLng) / 2,
    };

    const spanLat = Math.max(0.018, maxLat - minLat);
    const spanLng = Math.max(0.018, maxLng - minLng);
    const zoomLat = (this.height * 0.68) / (spanLat * 3600);
    const zoomLng = (this.width * 0.68) / (spanLng * 3600);
    this.zoom = Math.max(0.08, Math.min(2.4, Math.min(zoomLat, zoomLng)));
    this.render();
  }

  _hitTest(px, py) {
    for (const pin of this.pins) {
      const pt = this.latLngToPixel(pin.lat, pin.lng);
      const dist = Math.hypot(px - pt.x, py - pt.y);
      if (dist <= 14) return { kind: 'pin', item: pin, x: pt.x, y: pt.y };
    }
    for (const route of this.routes) {
      const pts = (route.route || []).map((p) => this.latLngToPixel(p.lat, p.lng));
      for (let i = 0; i < pts.length; i += 1) {
        const dist = Math.hypot(px - pts[i].x, py - pts[i].y);
        if (dist <= 16) return { kind: 'route', item: route, x: pts[i].x, y: pts[i].y };
      }
    }
    return null;
  }

  _drawCachedTerrain() {
    const key = `${this.width}x${this.height}|${this.center.lat.toFixed(5)},${this.center.lng.toFixed(5)}|${this.zoom.toFixed(4)}|${this.layer}`;
    if (this._terrainKey !== key || !this._terrainCache) {
      const cache = document.createElement('canvas');
      cache.width = this.width;
      cache.height = this.height;
      const cctx = cache.getContext('2d');
      renderTerrainAndContours(cctx, this.width, this.height, this.center, this.zoom, this.layer);
      this._terrainCache = cache;
      this._terrainKey = key;
    }
    this.ctx.drawImage(this._terrainCache, 0, 0, this.width, this.height);
  }

  render() {
    if (!this.width || !this.height) return;
    const ctx = this.ctx;
    this._drawCachedTerrain();

    // Draw non-selected routes first, selected route on top
    const orderedRoutes = [...this.routes].sort((a, b) =>
      a.id === this.selectedId ? 1 : b.id === this.selectedId ? -1 : 0
    );

    for (const route of orderedRoutes) {
      const pts = (route.route || []).map((p) => this.latLngToPixel(p.lat, p.lng));
      if (pts.length < 2) continue;

      const isSelected = route.id === this.selectedId;
      const isClosedTrail = route.status === 'closed';
      const color = isClosedTrail
        ? '#dc2626'
        : route.color || DIFFICULTY_COLORS[route.difficulty] || '#0f766e';

      // Soft drop shadow / outer casing
      drawSmoothCurve(ctx, pts);
      ctx.strokeStyle = isSelected ? 'rgba(15, 24, 19, 0.45)' : 'rgba(255, 255, 255, 0.85)';
      ctx.lineWidth = isSelected ? 9 : 6;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();

      if (isSelected) {
        drawSmoothCurve(ctx, pts);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 6.8;
        ctx.stroke();
      }

      drawSmoothCurve(ctx, pts);
      ctx.strokeStyle = color;
      ctx.lineWidth = isSelected ? 4.2 : 2.8;
      if (isClosedTrail) ctx.setLineDash([7, 6]);
      ctx.stroke();
      ctx.setLineDash([]);

      if (isSelected && !isClosedTrail) {
        drawChevrons(ctx, pts, color);
      }

      // Trailhead marker
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, isSelected ? 7.5 : 5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    // Draw user GPS pulse
    if (this.userLocation) {
      const up = this.latLngToPixel(this.userLocation.lat, this.userLocation.lng);
      ctx.beginPath();
      ctx.arc(up.x, up.y, 16, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(15, 118, 110, 0.22)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(up.x, up.y, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = '#0f766e';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    // Draw ride pins
    for (const pin of this.pins) {
      const pt = this.latLngToPixel(pin.lat, pin.lng);
      const isSelected = pin.id === this.selectedId;

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, isSelected ? 9.5 : 7, 0, Math.PI * 2);
      ctx.fillStyle = pin.color || '#ea580c';
      ctx.fill();
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    if (this.showHud) {
      drawMapHud(ctx, this.width, this.height, this.zoom, this.layer, true);
    }

    // Hover tooltip
    if (this.hoverItem) {
      const item = this.hoverItem.item;
      const title = item.title || item.name || 'Trail';
      const statusTag = item.status === 'closed' ? 'Closed · ' : item.status === 'open' ? 'Open · ' : '';
      const subtitle = item.lengthMiles
        ? `${statusTag}${item.lengthMiles} mi · ${item.difficulty}${item.distanceAwayMiles ? ` · ${item.distanceAwayMiles} mi away` : ''}`
        : '';
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, sans-serif';
      const titleW = ctx.measureText(title).width;
      ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, sans-serif';
      const subW = subtitle ? ctx.measureText(subtitle).width : 0;
      const pad = 10;
      const boxW = Math.max(titleW, subW) + pad * 2;
      const boxH = subtitle ? 40 : 26;
      const bx = Math.min(this.width - boxW - 8, Math.max(8, this.hoverItem.x - boxW / 2));
      const by = Math.max(8, this.hoverItem.y - boxH - 12);

      ctx.fillStyle = 'rgba(18, 28, 22, 0.92)';
      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 8);
      ctx.fill();

      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillStyle = '#ffffff';
      ctx.fillText(title, bx + pad, by + 16);
      if (subtitle) {
        ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.fillStyle = '#a7f3d0';
        ctx.fillText(subtitle, bx + pad, by + 31);
      }
    }
  }
}

// Renders a static, high-detail route cover map for each Ride Card on the Home page
export function renderRideMapCover(canvas, ride) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(300, Math.round(rect.width || 680));
  const height = Math.max(190, Math.round(rect.height || 240));
  const dpr = window.devicePixelRatio || 1;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Privacy-safe locked cover when location is stripped by server
  if (!ride.location) {
    renderTerrainAndContours(ctx, width, height, { lat: 37.5, lng: -96.0 }, 0.85, 'topo');
    ctx.fillStyle = 'rgba(244, 246, 242, 0.65)';
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.fillStyle = 'rgba(24, 35, 28, 0.86)';
    ctx.beginPath();
    ctx.roundRect(width / 2 - 148, height / 2 - 22, 296, 44, 12);
    ctx.fill();
    ctx.font = '700 12.5px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.fillText('Route & GPS Location Kept Private by Rider', width / 2, height / 2 + 5);
    ctx.restore();
    return;
  }

  const route =
    Array.isArray(ride.location.route) && ride.location.route.length >= 2
      ? ride.location.route
      : [{ lat: ride.location.lat, lng: ride.location.lng }];

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const pt of route) {
    if (pt.lat < minLat) minLat = pt.lat;
    if (pt.lat > maxLat) maxLat = pt.lat;
    if (pt.lng < minLng) minLng = pt.lng;
    if (pt.lng > maxLng) maxLng = pt.lng;
  }

  const center = {
    lat: (minLat + maxLat) / 2,
    lng: (minLng + maxLng) / 2,
  };
  const spanLat = Math.max(0.01, maxLat - minLat);
  const spanLng = Math.max(0.012, maxLng - minLng);
  const zoomLat = (height * 0.56) / (spanLat * 3600);
  const zoomLng = (width * 0.64) / (spanLng * 3600);
  const zoom = Math.max(0.15, Math.min(2.6, Math.min(zoomLat, zoomLng)));

  renderTerrainAndContours(ctx, width, height, center, zoom, 'topo');

  const scale = 3600 * zoom;
  const pts = route.map((p) => ({
    x: width / 2 + (p.lng - center.lng) * scale,
    y: height / 2 - (p.lat - center.lat) * scale,
  }));

  if (pts.length >= 2) {
    // Route casing
    drawSmoothCurve(ctx, pts);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.lineWidth = 7.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Signature glowing trail orange route
    drawSmoothCurve(ctx, pts);
    ctx.strokeStyle = '#ea580c';
    ctx.lineWidth = 4.2;
    ctx.stroke();

    drawChevrons(ctx, pts, '#ea580c');

    // Finish pin (draw first so Start sits cleanly above on closed loops)
    const end = pts[pts.length - 1];
    ctx.beginPath();
    ctx.arc(end.x, end.y, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#18231c';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }

  // Start pin
  const start = pts[0];
  ctx.beginPath();
  ctx.arc(start.x, start.y, 8, 0, Math.PI * 2);
  ctx.fillStyle = '#16a34a';
  ctx.fill();
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  // Subtle bottom gradient scrim so overlaid stats bar reads crisply
  const scrim = ctx.createLinearGradient(0, height - 68, 0, height);
  scrim.addColorStop(0, 'rgba(16, 26, 20, 0)');
  scrim.addColorStop(1, 'rgba(16, 26, 20, 0.62)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, height - 68, width, 68);

  drawMapHud(ctx, width, height - 48, zoom, 'topo', false);
}
