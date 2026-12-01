// Route planner: pure functions, no drawing, no network.
// Coordinates are grid cells of a Floor (1 cell = 1 plan point); a byte in the grid is the
// clearance to the nearest wall, 0 = not walkable.

const STAIR_COST = 150, LIFT_COST = 250, LIFT_PER_FLOOR = 30, LINK_COST = 20; // in cells, so a short walk beats a ride

/** Decode binary varint-RLE grid bytes into a Uint8Array of length `expectedLen`. */
export function decodeRleGrid(buf, expectedLen) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const out = new Uint8Array(expectedLen);
  let pos = 0, i = 0;
  const n = bytes.length;
  while (i < n) {
    let cnt = 0, shift = 0;
    for (;;) {
      const b = bytes[i++];
      cnt |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    const val = bytes[i++];
    out.fill(val, pos, pos + cnt);
    pos += cnt;
  }
  return out;
}

/** Chunked non-blocking RLE decode fallback so the main thread never freezes if Worker fails. */
async function decodeRleGridChunked(buf, expectedLen) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const out = new Uint8Array(expectedLen);
  let pos = 0, i = 0, ops = 0;
  const n = bytes.length;
  while (i < n) {
    let cnt = 0, shift = 0;
    for (;;) {
      const b = bytes[i++];
      cnt |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    const val = bytes[i++];
    out.fill(val, pos, pos + cnt);
    pos += cnt;
    if (++ops % 4096 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return out;
}

let _gridWorker = (typeof window !== "undefined" && window.__qrPreload?.worker) || null;
let _gridJobId = 0;
const _gridJobs = new Map();
const _floorLoads = new Map();

function ensureWorker() {
  if (typeof Worker === "undefined") return null;
  if (!_gridWorker) _gridWorker = new Worker("./grid-worker.js");
  if (!_gridWorker._wayinWired) {
    _gridWorker._wayinWired = true;
    _gridWorker.onmessage = (e) => {
      const { id, ok, buffer, error } = e.data;
      const job = _gridJobs.get(id);
      if (!job) return;
      _gridJobs.delete(id);
      if (ok) job.resolve(new Uint8Array(buffer));
      else job.reject(new Error(error));
    };
    _gridWorker.onerror = () => {
      for (const [, job] of _gridJobs) job.reject(new Error("Worker error"));
      _gridJobs.clear();
      _gridWorker = null;
    };
  }
  return _gridWorker;
}

function decodeInWorker({ url, buffer, expectedLen }) {
  try {
    const w = ensureWorker();
    if (!w) return null;
    return new Promise((resolve, reject) => {
      const id = ++_gridJobId;
      _gridJobs.set(id, { resolve, reject });
      if (buffer) w.postMessage({ id, buffer, expectedLen }, [buffer]);
      else w.postMessage({ id, url, expectedLen });
    });
  } catch {
    return null;
  }
}

/** Snap hand-marked points (connectors, entrances, links) for a single floor once its cells are decoded. */
export function snapFloorPoints(pkg, floorId) {
  const fl = floorOf(pkg, floorId);
  if (!fl || !fl.cells || fl._snapped) return;
  fl._snapped = true;
  const fix = (p) => { if (p.f === floorId) Object.assign(p, snap(fl, p.x, p.y) || {}); };
  pkg.connectors.forEach((c) => c.stops.forEach(fix));
  pkg.entrances.forEach(fix);
  pkg.links.forEach(fix);
}

/** Load and decode a single floor's grid (from inline base64 or split .rle file), off the main thread when possible. */
export async function loadFloorGrid(pkg, floorId) {
  const fl = floorOf(pkg, floorId);
  if (!fl || fl.missing) return fl;
  if (fl.cells) { snapFloorPoints(pkg, floorId); return fl; }
  if (fl.grid) {
    const bin = atob(fl.grid);
    fl.cells = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    delete fl.grid;
    snapFloorPoints(pkg, floorId);
    return fl;
  }
  if (!fl.gridFile) return fl;

  const key = `${pkg.code}/${floorId}`;
  if (!_floorLoads.has(key)) {
    _floorLoads.set(key, (async () => {
      const url = new URL(`data/${pkg.code}/${fl.gridFile}`, location.href).href;
      const expectedLen = fl.w * fl.h;
      const pre = typeof window !== "undefined" ? window.__qrPreload : null;
      const preBuffer = (pre && pre.b === pkg.code && pre.f === floorId && pre.gridPromise)
        ? await pre.gridPromise
        : null;
      let cells = null;
      try {
        const wProm = decodeInWorker(preBuffer ? { buffer: preBuffer.slice(0), expectedLen } : { url, expectedLen });
        if (wProm) cells = await wProm;
      } catch {
        cells = null;
      }
      if (!cells) {
        if (preBuffer) {
          cells = await decodeRleGridChunked(preBuffer, expectedLen);
        } else {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`Failed to load ${url}`);
          cells = await decodeRleGridChunked(await res.arrayBuffer(), expectedLen);
        }
      }
      if (pre && pre.b === pkg.code && pre.f === floorId && !pre.decodeLogged) {
        pre.decodeLogged = true;
        console.log(`[WAYin timing] worker decode done: ${Math.round(performance.now() - (window.__WAYIN_T0 || 0))} ms`);
      }
      fl.cells = cells;
      snapFloorPoints(pkg, floorId);
      return fl;
    })());
  }
  return _floorLoads.get(key);
}

/** Decode the grids of a Building package in place and snap hand-marked points to walkable cells. */
export function loadBuilding(pkg) {
  for (const fl of pkg.floors) {
    if (!fl.grid || fl.cells) continue;
    const bin = atob(fl.grid);
    fl.cells = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    delete fl.grid;
  }
  const fix = (p) => Object.assign(p, snap(floorOf(pkg, p.f), p.x, p.y) || {});
  pkg.connectors.forEach((c) => c.stops.forEach(fix));
  pkg.entrances.forEach(fix);
  pkg.links.forEach(fix);
  return pkg;
}

export const floorOf = (pkg, id) => pkg.floors.find((f) => f.id === id);

/** Nearest walkable cell within `max` cells, or null. */
export function snap(fl, x, y, max = 40) {
  if (!fl || !fl.cells) return null;
  x = Math.round(x); y = Math.round(y);
  let best = null, bd = Infinity;
  for (let r = 0; r <= max && r <= bd; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const cx = x + dx, cy = y + dy;
      if (cx < 0 || cy < 0 || cx >= fl.w || cy >= fl.h || !fl.cells[cy * fl.w + cx]) continue;
      const d = Math.hypot(dx, dy);
      if (d < bd) { bd = d; best = { x: cx, y: cy }; }
    }
  }
  return best;
}

/** Find a Room by number, tolerant of case and spacing. Returns {b, f, x, y, label} or null. */
export function findRoom(pkg, text) {
  const n = String(text).toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/^ROOM/, "");
  for (const fl of pkg.floors) for (const r of fl.rooms || [])
    if (r.kind === "room" && r.n === n) return { b: pkg.code, f: fl.id, x: r.sx, y: r.sy, label: `Room ${r.n}` };
  return null;
}

// Dijkstra over one Floor grid from (sx, sy); stops once every target cell is settled.
function flood(fl, sx, sy, targets, hazardZones = null) {
  const { w, h, cells } = fl, n = w * h;
  const dist = new Float32Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1);
  let penalty = null;
  if (hazardZones && hazardZones.length) {
    penalty = new Uint16Array(n);
    for (const hz of hazardZones) {
      const hx = Math.round(hz.x), hy = Math.round(hz.y), r = hz.r;
      const r2 = r * r;
      const x0 = Math.max(0, hx - r), x1 = Math.min(w - 1, hx + r);
      const y0 = Math.max(0, hy - r), y1 = Math.min(h - 1, hy + r);
      for (let yy = y0; yy <= y1; yy++) {
        const dy2 = (yy - hy) * (yy - hy);
        for (let xx = x0; xx <= x1; xx++) {
          const d2 = (xx - hx) * (xx - hx) + dy2;
          if (d2 <= r2) {
            // Do not trap the user if their start cell is inside the hazard radius: allow stepping outward at lower cost
            const startDist2 = (xx - sx) * (xx - sx) + (yy - sy) * (yy - sy);
            penalty[yy * w + xx] = Math.max(penalty[yy * w + xx], startDist2 <= 4 ? 40 : 600);
          }
        }
      }
    }
  }
  const heapD = [], heapI = [];
  const push = (d, i) => {
    let k = heapD.length; heapD.push(d); heapI.push(i);
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heapD[p] <= d) break;
      heapD[k] = heapD[p]; heapI[k] = heapI[p]; k = p;
    }
    heapD[k] = d; heapI[k] = i;
  };
  const pop = () => {
    const top = heapI[0], d = heapD.pop(), i = heapI.pop(), len = heapD.length;
    if (len) {
      let k = 0;
      for (;;) {
        let c = 2 * k + 1;
        if (c >= len) break;
        if (c + 1 < len && heapD[c + 1] < heapD[c]) c++;
        if (heapD[c] >= d) break;
        heapD[k] = heapD[c]; heapI[k] = heapI[c]; k = c;
      }
      heapD[k] = d; heapI[k] = i;
    }
    return top;
  };
  const want = new Set(targets.map((t) => t.y * w + t.x));
  const s = sy * w + sx;
  dist[s] = 0; push(0, s);
  const done = new Uint8Array(n);
  while (heapD.length && want.size) {
    const d0 = heapD[0], i = pop();
    if (done[i]) continue;
    done[i] = 1; want.delete(i);
    const x = i % w, y = (i - x) / w;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx, c = cells[j];
      if (!c || done[j]) continue;
      if (dx && dy && (!cells[y * w + nx] || !cells[ny * w + x])) continue; // no cutting corners
      const stepCost = (dx && dy ? 1.4142 : 1) * (1 + 3 / c) + (penalty ? penalty[j] : 0);
      const nd = d0 + stepCost; // hugging a wall or crossing a reported hazard costs more
      if (nd < dist[j]) { dist[j] = nd; prev[j] = i; push(nd, j); }
    }
  }
  return { dist, prev, w };
}

function trace(field, x, y) {
  const pts = [];
  for (let i = y * field.w + x; i >= 0; i = field.prev[i]) pts.push([i % field.w, Math.floor(i / field.w)]);
  return simplify(pts.reverse(), 2.5);
}

// Douglas-Peucker
function simplify(p, eps) {
  if (p.length < 3) return p;
  const [a, b] = [p[0], p[p.length - 1]];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  let worst = 0, at = 0;
  for (let i = 1; i < p.length - 1; i++) {
    const d = Math.abs((b[0] - a[0]) * (a[1] - p[i][1]) - (a[0] - p[i][0]) * (b[1] - a[1])) / len;
    if (d > worst) { worst = d; at = i; }
  }
  if (worst <= eps) return [a, b];
  return simplify(p.slice(0, at + 1), eps).slice(0, -1).concat(simplify(p.slice(at), eps));
}

const pathLen = (p) => p.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - p[i][0], q[1] - p[i][1]), 0);

const ROUTE_BLOCKING_CATS = new Set(["inaccessible_route", "closed_entrance", "elevator_stair_issue", "incorrect_route"]);

/**
 * Plan a Route.
 * buildings: {code: loaded package}. start: {b, f, x, y, label}.
 * dest: {b, f, x, y, label} or {nearest: "washroom" | "elevator" | "exit", type?: "M" | "W" | "N"} (type: washrooms only).
 * hazards: optional active report items [{building_id|b, floor_id|f, coord_x|x, coord_y|y, category, blocks_navigation}].
 * Returns {ok: true, legs, metres, minutes, instructions, dest, avoidedHazards} or {ok: false, reason}.
 */
export function planRoute(buildings, start, dest, { stepFree = false, hazards = [] } = {}) {
  if (!start) return { ok: false, reason: "Tell us where you are first: enter a room number or tap the map." };
  if (!dest) return { ok: false, reason: "Choose where you want to go." };
  const key = (b, f) => b + "/" + f;

  // Normalize active hazards into floor-indexed zones and connector/POI blockers
  const normHazards = (hazards || [])
    .map((h) => ({
      b: h.building_id || h.b,
      f: String(h.floor_id ?? h.f ?? ""),
      x: Number(h.coord_x ?? h.x),
      y: Number(h.coord_y ?? h.y),
      category: h.category || "other",
      blocks: Boolean(h.blocks_navigation || ROUTE_BLOCKING_CATS.has(h.category)),
    }))
    .filter((h) => h.b && h.f && Number.isFinite(h.x) && Number.isFinite(h.y));

  const floorHazards = new Map();
  for (const h of normHazards) {
    if (!h.blocks) continue;
    const pkg = buildings[h.b];
    const mpp = pkg?.geo?.metresPerPt || 0.1063;
    const r = Math.max(2, Math.min(28, Math.round(2.4 / mpp)));
    const fk = key(h.b, h.f);
    if (!floorHazards.has(fk)) floorHazards.set(fk, []);
    floorHazards.get(fk).push({ x: h.x, y: h.y, r, category: h.category });
  }

  // nodes of the high-level graph: start, goals, every connector stop and Link end
  const nodes = [{ ...start, role: "start" }];
  const goals = dest.nearest ? nearest(buildings[start.b], dest.nearest, dest.type, normHazards) : [dest];
  if (!goals.length) return { ok: false, reason: `There is no ${dest.type ? WC_TYPES[dest.type].toLowerCase() + " " : ""}${dest.nearest} on the plans for this building.` };
  goals.forEach((g) => nodes.push({ ...g, role: "goal" }));
  for (const pkg of Object.values(buildings)) {
    const mpp = pkg?.geo?.metresPerPt || 0.1063;
    const connBlockR = Math.max(3, Math.round(3.2 / mpp));
    pkg.connectors.forEach((c, ci) => {
      if (stepFree && c.kind === "stair") return;
      const connBlocked = normHazards.some((h) =>
        h.b === pkg.code &&
        (h.blocks || h.category === "elevator_stair_issue") &&
        c.stops.some((s) => String(s.f) === h.f && Math.hypot(s.x - h.x, s.y - h.y) <= connBlockR)
      );
      c.stops.forEach((s) => nodes.push({
        b: pkg.code, f: s.f, x: s.x, y: s.y, role: "stop", conn: c,
        connPenalty: connBlocked ? 8000 : 0,
        group: pkg.code + "#" + ci, level: pkg.floors.findIndex((f) => f.id === s.f),
      }));
    });
    pkg.links.forEach((l) => nodes.push({ b: pkg.code, f: l.f, x: l.x, y: l.y, role: "link", link: l, group: "link:" + l.id }));
  }
  const byFloor = new Map();
  nodes.forEach((n, i) => { const k = key(n.b, n.f); byFloor.has(k) || byFloor.set(k, []); byFloor.get(k).push(i); });

  const best = nodes.map(() => Infinity), from = nodes.map(() => -1), fields = new Map();
  const open = new Set([0]);
  best[0] = 0;
  let goal = -1;
  while (open.size) {
    let u = -1;
    for (const i of open) if (u < 0 || best[i] < best[u]) u = i;
    open.delete(u);
    const n = nodes[u];
    if (n.role === "goal") { goal = u; break; }
    const relax = (v, cost) => { if (best[u] + cost < best[v]) { best[v] = best[u] + cost; from[v] = u; open.add(v); } };
    // walk on this Floor
    const fl = floorOf(buildings[n.b], n.f);
    if (fl && fl.cells) {
      const fk = key(n.b, n.f);
      const peers = byFloor.get(fk).filter((v) => v !== u);
      const field = flood(fl, n.x, n.y, peers.map((v) => nodes[v]), floorHazards.get(fk) || null);
      fields.set(u, field);
      for (const v of peers) {
        const d = field.dist[nodes[v].y * fl.w + nodes[v].x];
        if (d < Infinity) relax(v, d);
      }
    }
    // ride a connector or cross a Link
    if (n.group) nodes.forEach((m, v) => {
      if (v === u || m.group !== n.group) return;
      if (n.role === "link") relax(v, LINK_COST);
      else {
        const base = n.conn.kind === "stair" ? STAIR_COST * Math.abs(m.level - n.level) : LIFT_COST + LIFT_PER_FLOOR * Math.abs(m.level - n.level);
        relax(v, base + (n.connPenalty || 0));
      }
    });
  }
  if (goal < 0) {
    return { ok: false, reason: stepFree
      ? "No step-free route was found. The plans show no elevator connection between these places."
      : "No route was found between these places on the plans we have." };
  }
  const chain = [];
  for (let v = goal; v >= 0; v = from[v]) chain.unshift(v);
  // split the chain into walking legs
  const legs = [];
  for (let i = 1; i < chain.length; i++) {
    const a = nodes[chain[i - 1]], b = nodes[chain[i]];
    if (a.b === b.b && a.f === b.f && !(a.group && a.group === b.group)) {
      const pkg = buildings[a.b];
      const points = trace(fields.get(chain[i - 1]), b.x, b.y);
      legs.push({ b: a.b, f: a.f, points, metres: pathLen(points) * pkg.geo.metresPerPt, to: b });
    }
  }
  const metres = legs.reduce((s, l) => s + l.metres, 0);
  const end = nodes[goal];
  return { ok: true, legs, metres, minutes: Math.max(1, Math.round(metres / 70 + (legs.length - 1) * 0.5)), dest: end,
    instructions: instructions(buildings, start, end, legs) };
}

// washroom types a person can ask for -> the plan labels that count (S single-use, A all-gender)
export const WC_TYPES = { M: "Men's", W: "Women's", N: "All-gender or single-use" };
const WC_LABELS = { M: ["M"], W: ["W"], N: ["S", "A"] };

function nearest(pkg, kind, type, normHazards = []) {
  const mpp = pkg?.geo?.metresPerPt || 0.1063;
  const blockR = Math.max(3, Math.round(3.5 / mpp));
  if (kind === "exit") {
    const all = pkg.entrances.map((e) => ({ b: pkg.code, f: e.f, x: e.x, y: e.y, label: cap(e.name) }));
    const open = all.filter((e) => !normHazards.some((h) =>
      h.b === pkg.code && h.f === String(e.f) && (h.blocks || h.category === "closed_entrance") && Math.hypot(h.x - e.x, h.y - e.y) <= blockR
    ));
    return open.length ? open : all;
  }
  const all = [];
  for (const fl of pkg.floors) for (const r of fl.rooms || [])
    if (r.kind === kind && (kind !== "washroom" || !type || WC_LABELS[type].includes(r.n))) all.push({ b: pkg.code, f: fl.id, x: r.sx, y: r.sy, label: kind === "elevator" ? "The elevator" : cap(r.label) });
  const badCat = kind === "washroom" ? "washroom_issue" : kind === "elevator" ? "elevator_stair_issue" : "";
  const open = all.filter((cand) => !normHazards.some((h) =>
    h.b === pkg.code && h.f === String(cand.f) && (h.blocks || h.category === badCat) && Math.hypot(h.x - cand.x, h.y - cand.y) <= blockR
  ));
  return open.length ? open : all;
}

function resample(p, step) {
  const out = [p[0]];
  let carry = 0;
  for (let i = 1; i < p.length; i++) {
    const dx = p[i][0] - p[i - 1][0], dy = p[i][1] - p[i - 1][1], len = Math.hypot(dx, dy);
    for (let d = step - carry; d <= len; d += step) out.push([p[i - 1][0] + dx * d / len, p[i - 1][1] + dy * d / len]);
    carry = (carry + len) % step;
  }
  return out;
}
// signed heading change at q[i] in degrees; y points down, so positive = right
function turnAt(q, i, w) {
  const ax = q[i][0] - q[i - w][0], ay = q[i][1] - q[i - w][1], bx = q[i + w][0] - q[i][0], by = q[i + w][1] - q[i][1];
  return Math.atan2(ax * by - ay * bx, ax * bx + ay * by) * 180 / Math.PI;
}

const cap = (s) => s[0].toUpperCase() + s.slice(1);
const metresText = (m) => (m < 10 ? "a few steps" : `about ${Math.round(m / 5) * 5} m`);

// Landmark-based Instructions from the legs. Each: {text, icon, b, f, at: [x, y]}.
function instructions(buildings, start, end, legs) {
  const out = [];
  const floorName = (b, f) => floorOf(buildings[b], f).name;
  legs.forEach((leg, li) => {
    const pkg = buildings[leg.b], k = pkg.geo.metresPerPt, p = leg.points;
    const rooms = (floorOf(pkg, leg.f).rooms || []).filter((r) => r.kind === "room");
    const landmark = (pt) => {
      let best = null, bd = 70;
      for (const r of rooms) { const d = Math.hypot(r.x - pt[0], r.y - pt[1]); if (d < bd) { bd = d; best = r; } }
      return best ? ` by Room ${best.n}` : "";
    };
    if (li === 0) out.push({ text: `Start at ${start.label}, ${floorName(leg.b, leg.f)}.`, icon: "start", b: leg.b, f: leg.f, at: p[0] });
    // resample every metre, then look for sharp heading changes over a 4 m window either side
    const q = resample(p, 1 / k), W = 4;
    let since = 0, mark = 0;
    for (let i = W; i < q.length - W; i++) {
      const turn = turnAt(q, i, W);
      if (Math.abs(turn) < 55 || i - mark < 6) continue;
      let peak = i; // slide to the sharpest point of this bend
      while (peak + 1 < q.length - W && Math.abs(turnAt(q, peak + 1, W)) > Math.abs(turnAt(q, peak, W))) peak++;
      const t = turnAt(q, peak, W);
      out.push({ text: `Walk ${metresText(peak - mark)}, then turn ${t > 0 ? "right" : "left"}${landmark(q[peak])}.`, icon: t > 0 ? "right" : "left", b: leg.b, f: leg.f, at: q[peak] });
      mark = peak; i = peak + W;
    }
    since = (q.length - 1 - mark) / k;
    const last = p[p.length - 1], to = leg.to;
    if (to.role === "goal") {
      out.push({ text: `Walk ${metresText(since * k)}. ${end.label} is here.`, icon: "arrive", b: leg.b, f: leg.f, at: last });
    } else if (to.role === "link") {
      const other = legs[li + 1];
      out.push({ text: `Walk ${metresText(since * k)} to ${to.link.name}.`, icon: "straight", b: leg.b, f: leg.f, at: last });
      if (other) out.push({ text: `Cross into ${buildings[other.b].name}, ${floorName(other.b, other.f)}.`, icon: "link", b: other.b, f: other.f, at: other.points[0] });
    } else {
      const other = legs[li + 1], lift = to.conn.kind === "elevator";
      out.push({ text: `Walk ${metresText(since * k)} to ${to.conn.name}${landmark(last)}.`, icon: "straight", b: leg.b, f: leg.f, at: last });
      if (other) {
        const up = pkg.floors.findIndex((f) => f.id === other.f) > pkg.floors.findIndex((f) => f.id === leg.f);
        out.push({ text: lift ? `Take the elevator ${up ? "up" : "down"} to ${floorName(other.b, other.f)}.` : `Take ${to.conn.name} ${up ? "up" : "down"} to ${floorName(other.b, other.f)}.`,
          icon: lift ? "lift" : up ? "up" : "down", b: other.b, f: other.f, at: other.points[0] });
      }
    }
  });
  return out;
}
