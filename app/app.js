// App shell: Campus Map, Floor Plan view, Start/Destination entry, Instruction stepper.
import { loadBuilding, loadFloorGrid, floorOf, snap, findRoom, planRoute } from "./route.js";
import { interpret } from "./chat.js";
import { initFeedback, trackFeedbackTrigger } from "./feedback.js";
import { initSupport } from "./support.js";
import { initReport, REPORT_CATEGORY_META } from "./report.js";
import { initPdr } from "./pdr.js";

let pdr = null;

const T0 = (typeof window !== "undefined" && window.__WAYIN_T0) || performance.now();
const logTiming = (label) => console.log(`[WAYin timing] ${label}: ${Math.round(performance.now() - T0)} ms`);

const urlParams = new URLSearchParams(location.search);
const deepWant = urlParams.get("b");
const deepAt = urlParams.get("at");
const deepFloor = deepAt ? deepAt.split(",")[0]?.trim() : null;

// Reuse inline <head> preloads when available
const pre = (typeof window !== "undefined" && window.__qrPreload) || null;
const campusPromise = deepWant
  ? null
  : fetch("data/campus.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
const deepBuildingPromise = deepWant
  ? (pre?.buildingPromise || fetch(`data/${deepWant}/building.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null))
  : null;
const deepImagePromise = (deepWant && deepFloor)
  ? (pre?.imagePromise || new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(true);
      img.onerror = () => resolve(false);
      img.src = `data/${deepWant}/${deepFloor}.png`;
    }))
  : null;

const $ = (id) => document.getElementById(id);
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
// University of Waterloo campus bounds:
// Southwest: Westmount Rd North / Erb St West
// Northeast: King St North / Bearinger Rd (covers RA2, TJB, CIF, OPT, EC1-EC5, AL, and outer campus bounds)
const CAMPUS_BOUNDS = [
  [-80.564, 43.460],
  [-80.528, 43.485],
];
const CAMPUS = { center: [-80.5460, 43.4725], zoom: 15 };
const S = {
  index: [], buildings: {}, b: null, f: null, start: null, nearest: null, wc: "",
  route: null, lastDestSpec: null, step: 0, pin: false,
  test: { qr: "", id: null }, chat: [], chatFrom: "campus",
  reports: [], votedReports: new Set(), promptedReports: new Set(), activeWazeId: null,
};

// Auto-activate custom logo image across all .brand-logo blocks if app/logo.png or app/logo.svg is present
(function initBrandLogo() {
  const applyLogo = (src) => {
    document.querySelectorAll(".brand-logo").forEach((wrap) => {
      const img = wrap.querySelector(".brand-logo-img");
      const wm = wrap.querySelector(".brand-wordmark");
      if (img) { img.src = src; img.hidden = false; }
      if (wm) wm.hidden = true;
    });
  };
  for (const cand of ["logo.svg", "logo.png"]) {
    fetch(cand, { method: "HEAD" }).then((r) => {
      if (r.ok && (r.headers.get("content-type") || "").startsWith("image/")) applyLogo(cand);
    }).catch(() => {});
  }
})();

const ICONS = {
  start: "M12 21s-6-5.3-6-10a6 6 0 0112 0c0 4.7-6 10-6 10z M12 11h.01",
  left: "M9 6l-5 5 5 5 M4 11h9a6 6 0 016 6v2",
  right: "M15 6l5 5-5 5 M20 11h-9a6 6 0 00-6 6v2",
  straight: "M12 20V5 M6 11l6-6 6 6",
  up: "M4 20h4v-4h4v-4h4V8h4 M14 4h6v6",
  down: "M4 8h4v4h4v4h4v4h4 M20 14v6h-6",
  lift: "M6 3h12v18H6z M12 3v18 M9 9l-1.5 2h3z M15 15l1.5-2h-3z",
  link: "M3 12h18 M15 6l6 6-6 6 M3 5v14",
  arrive: "M5 12l5 5 9-10",
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name] || ICONS.straight}"/></svg>`;

const OSM_SOURCE = {
  type: "raster",
  tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
  tileSize: 256,
  bounds: CAMPUS_BOUNDS.flat(),
  minzoom: 14,
  maxzoom: 19,
  attribution: "© OpenStreetMap contributors",
};

let map = null;
function createMap() {
  const m = new maplibregl.Map({
    container: "map",
    bounds: CAMPUS_BOUNDS,
    fitBoundsOptions: { padding: 24 },
    maxBounds: CAMPUS_BOUNDS,
    minZoom: 14,
    maxZoom: 22,
    renderWorldCopies: false,
    attributionControl: { compact: true },
    style: {
      version: 8,
      glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
      // On QR links, skip OSM tiles initially so the floor plan + pin aren't delayed by tile fetches
      sources: deepWant ? {} : { osm: OSM_SOURCE },
      layers: deepWant ? [] : [
        { id: "osm", type: "raster", source: "osm", paint: { "raster-opacity": 0.45, "raster-saturation": -0.85, "raster-brightness-min": 0.25 } },
      ],
    },
  });
  m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-left");
  window.wayfindingMap = m;
  return m;
}
function addOsmLayer() {
  if (!map || map.getSource("osm")) return;
  map.addSource("osm", OSM_SOURCE);
  const before = map.getLayer("plan") ? "plan" : (map.getLayer("labels") ? "labels" : undefined);
  map.addLayer({ id: "osm", type: "raster", source: "osm", paint: { "raster-opacity": 0.45, "raster-saturation": -0.85, "raster-brightness-min": 0.25 } }, before);
}

// plan point <-> lon/lat
const toGeo = (pkg, x, y) => { const m = pkg.geo.m; return [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]]; };
const toPlan = (pkg, lon, lat) => {
  const m = pkg.geo.m, det = m[0] * m[4] - m[1] * m[3], a = lon - m[2], b = lat - m[5];
  return [(a * m[4] - m[1] * b) / det, (m[0] * b - a * m[3]) / det];
};
// a view-only Floor is a whole sheet centred on the Building; a prepared one shares the Building's frame
const corners = (pkg, fl) => {
  const [w, h] = fl?.page || [pkg.w, pkg.h], [x, y] = fl?.page ? [-w / 2, -h / 2] : [0, 0];
  return [toGeo(pkg, x, y), toGeo(pkg, x + w, y), toGeo(pkg, x + w, y + h), toGeo(pkg, x, y + h)];
};
const empty = { type: "FeatureCollection", features: [] };

const CAMPUS_LAYERS = ["campus-fill", "campus-line", "campus-label"];

// Building colour palette: matches each building's list dot colour to its Campus Map footprint & label
const BLDG_PALETTE = [
  { dot: "#1A73E8", fill: "#DBEAFE", stroke: "#1A73E8", text: "#1557B0" }, // Blue
  { dot: "#1E8E3E", fill: "#DCFCE7", stroke: "#1E8E3E", text: "#166534" }, // Green
  { dot: "#F9AB00", fill: "#FEF3C7", stroke: "#D97706", text: "#B45309" }, // Amber
  { dot: "#D93025", fill: "#FEE2E2", stroke: "#D93025", text: "#B3261E" }, // Red
  { dot: "#8430CE", fill: "#F3E8FD", stroke: "#8430CE", text: "#6B21A8" }, // Purple
  { dot: "#007B83", fill: "#CCFBF1", stroke: "#007B83", text: "#0F766E" }, // Teal
];
const BLDG_MUTED = { dot: "#9CA3AF", fill: "#F8FAFC", stroke: "#94A3B8", text: "#5F6368" };
const _bldgThemeByCode = new Map();
const getBldgTheme = (code) => _bldgThemeByCode.get(code) || BLDG_MUTED;

function renderPick(q) {
  q = q.trim().toUpperCase();
  const match = (p) => !q || p.code.startsWith(q) || p.name.toUpperCase().includes(q);
  const item = (p) => {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "pick" });
    const theme = p.dotColor ? { dot: p.dotColor, text: p.textColor, fill: p.fillColor } : getBldgTheme(p.code);
    b.innerHTML = `<span class="pick-dot" style="background:${theme.dot}" aria-hidden="true"></span><b></b><span></span><small>${p.routable ? "Directions" : "Floor plans only"}</small>`;
    b.children[1].textContent = p.code;
    b.children[2].textContent = p.name;
    if (p.routable) {
      b.children[1].style.backgroundColor = theme.fill;
      b.children[1].style.color = theme.text;
      b.children[3].style.color = theme.text;
    }
    b.classList.toggle("routable", p.routable);
    b.onclick = () => { closeBldgSheet(); openBuilding(p.code); };
    return Object.assign(document.createElement("li"), {}).appendChild(b).parentElement;
  };
  const byCode = (x, y) => x.code.localeCompare(y.code, "en", { numeric: true });
  const hits = S.index.filter(match).sort(byCode), ready = hits.filter((p) => p.routable), rest = hits.filter((p) => !p.routable);
  $("pickready").replaceChildren(...ready.map((p) => item(p)));
  $("pickrest").replaceChildren(...rest.map((p) => item(p)));
  $("pickmore").hidden = !rest.length;
  $("pickmore").open = !!q; // typing shows every match; otherwise the long list stays folded away
  $("pickcount").textContent = q ? `Other buildings (${rest.length})` : `All other buildings (${rest.length})`;
  $("bmsg").textContent = hits.length ? "" : `No building matches “${$("bsearch").value}”. Try its code, like E7.`;
  return hits;
}

function openBldgSheet() {
  const modal = $("bldg-modal"), host = $("bldg-modal-host"), inlineHost = $("bldg-inline-host");
  if (!modal || !host || !inlineHost) return;
  if (inlineHost.children.length) host.append(...inlineHost.childNodes);
  modal.hidden = false;
  $("bsearch").value = "";
  renderPick("");
  $("bsearch").focus();
}
function closeBldgSheet() {
  const modal = $("bldg-modal"), host = $("bldg-modal-host"), inlineHost = $("bldg-inline-host");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  if (host && inlineHost && host.children.length) inlineHost.append(...host.childNodes);
}

let _currentView = "campus";
let _startOpenedFromMap = false;

function show(view) {
  const prev = _currentView;
  _currentView = view;
  for (const v of ["campus", "start", "building", "route", "chat", "rate"]) {
    const el = $("v-" + v);
    if (el) el.hidden = v !== view;
  }
  document.body.classList.toggle("in-start", view === "start");
  document.body.classList.toggle("is-navigating", view === "route");
  document.body.classList.toggle("in-building", view === "building");
  if ($("mapwrap")) $("mapwrap").hidden = view === "start";
  if ($("topbar")) $("topbar").hidden = !(view === "building" || view === "route");
  if ($("nav-card")) $("nav-card").hidden = view !== "route";
  if ($("floors")) $("floors").hidden = view !== "building";
  if (view === "campus" || view === "start" || view === "chat" || view === "rate") closeWazeCard();
  $("panel").scrollTop = 0;
  if (view !== "start" && map && typeof map.resize === "function") {
    map.resize(); // the panel / map visibility changed: keep map size & centre true
    if (prev === "start" && view === "building" && S.b && S.f) {
      showFloor(S.b, S.f, true, 0);
    }
  }
}

function hideQrLoading() {
  const el = $("qr-loading");
  if (el) el.hidden = true;
}

function showMapLoading(text = "Loading map…", isError = false) {
  const el = $("map-loading");
  if (!el) return;
  $("map-loading-text").textContent = text;
  el.classList.toggle("is-error", isError);
  el.onclick = isError ? retryMapLoad : null;
  el.hidden = false;
}

function hideMapLoading() {
  const el = $("map-loading");
  if (el) el.hidden = true;
}

function loadMaplibreScript() {
  if (typeof window.maplibregl !== "undefined") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/maplibre-gl.js";
    s.onload = () => {
      logTiming("MapLibre script loaded");
      resolve();
    };
    s.onerror = () => reject(new Error("Failed to load MapLibre script"));
    document.head.appendChild(s);
  });
}

function retryMapLoad() {
  if (!window.maplibregl) {
    location.reload();
    return;
  }
  showMapLoading("Loading map…", false);
  if (map) {
    map.resize();
    if (S.b && S.f) showFloor(S.b, S.f, true, 0);
    hideMapLoading();
  } else {
    location.reload();
  }
}

function addCampusLayers(campus) {
  if (!campus || map.getSource("campus")) return;
  const byCode = (x, y) => (x.properties?.code || "").localeCompare(y.properties?.code || "", "en", { numeric: true });
  const routableFeats = (campus.features || []).filter((f) => f.properties?.routable).sort(byCode);
  routableFeats.forEach((f, idx) => {
    const theme = BLDG_PALETTE[idx % BLDG_PALETTE.length];
    _bldgThemeByCode.set(f.properties.code, theme);
  });
  for (const f of campus.features || []) {
    const p = f.properties || {};
    const theme = p.routable ? getBldgTheme(p.code) : BLDG_MUTED;
    p.dotColor = theme.dot;
    p.fillColor = theme.fill;
    p.strokeColor = theme.stroke;
    p.textColor = theme.text;
  }
  S.campusFeatures = campus.features || [];
  S.index = campus.features.map((f) => f.properties);
  map.addSource("campus", { type: "geojson", data: campus });
  const before = map.getLayer("labels") ? "labels" : undefined;
  const vis = S.b ? "none" : "visible";
  map.addLayer({
    id: "campus-fill",
    type: "fill",
    source: "campus",
    layout: { visibility: vis },
    paint: {
      "fill-color": ["coalesce", ["get", "fillColor"], "#F8FAFC"],
      "fill-opacity": ["case", ["get", "routable"], 0.92, 0.85],
    },
  }, before);
  map.addLayer({
    id: "campus-line",
    type: "line",
    source: "campus",
    layout: { visibility: vis },
    paint: {
      "line-color": ["coalesce", ["get", "strokeColor"], "#94A3B8"],
      "line-width": ["case", ["get", "routable"], 2.4, 1.4],
    },
  }, before);
  map.addLayer({
    id: "campus-label",
    type: "symbol",
    source: "campus",
    layout: {
      visibility: vis,
      "text-field": ["get", "code"],
      "text-font": ["Open Sans Semibold"],
      "symbol-sort-key": ["case", ["get", "routable"], 0, 1],
      "text-size": ["case", ["get", "routable"], 15, 12],
      "text-padding": 4,
    },
    paint: {
      "text-color": ["coalesce", ["get", "textColor"], "#5F6368"],
      "text-halo-color": "#FFFFFF",
      "text-halo-width": 2,
    },
  });
  map.on("click", "campus-fill", (e) => openBuilding(e.features[0].properties.code));
  map.on("mouseenter", "campus-fill", () => (map.getCanvas().style.cursor = "pointer"));
  map.on("mouseleave", "campus-fill", () => (map.getCanvas().style.cursor = ""));
  if (S.b && $("bldgchip")) {
    $("bldgchip").style.backgroundColor = getBldgTheme(S.b).stroke;
  }
  renderPick("");
}

function renderFloorButtons(pkg, activeId) {
  const onRoute = new Set((S.route?.legs || []).filter((l) => l.b === pkg.code).map((l) => l.f));
  $("floors").hidden = _currentView === "route" || Boolean(S.route);
  $("floors").replaceChildren(...pkg.floors.map((fl) => {
    const b = Object.assign(document.createElement("button"), { type: "button", textContent: fl.id, disabled: !!fl.missing });
    b.setAttribute("aria-label", fl.name + (fl.missing ? ", plan not available" : onRoute.has(fl.id) ? ", on your route" : ""));
    b.setAttribute("aria-pressed", fl.id === activeId);
    b.classList.toggle("onroute", onRoute.has(fl.id));
    b.onclick = () => showFloor(pkg.code, fl.id, !pkg.routable);
    return b;
  }));
}

function addMapIcons() {
  if (!map || map.hasImage("route-arrow")) return;
  const makeIcon = (size, drawFn) => {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const ctx = c.getContext("2d");
    drawFn(ctx, size);
    return ctx.getImageData(0, 0, size, size);
  };
  const makeBadge = (bg, drawGlyph) => makeIcon(40, (ctx) => {
    ctx.fillStyle = "rgba(15, 23, 42, 0.18)";
    ctx.beginPath(); ctx.arc(20, 21.5, 16, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = bg;
    ctx.beginPath(); ctx.arc(20, 20, 15.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.strokeStyle = "#FFFFFF";
    ctx.fillStyle = "#FFFFFF";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    drawGlyph(ctx);
  });

  // White directional chevron pointing right (0 deg for MapLibre line symbol-placement) with crisp green outline
  map.addImage("route-arrow", makeIcon(28, (ctx) => {
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#137333";
    ctx.lineWidth = 6.2;
    ctx.beginPath(); ctx.moveTo(9, 7); ctx.lineTo(18, 14); ctx.lineTo(9, 21); ctx.stroke();
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 3.4;
    ctx.beginPath(); ctx.moveTo(9, 7); ctx.lineTo(18, 14); ctx.lineTo(9, 21); ctx.stroke();
  }));

  // Blue Google-Maps-style map pin icon for final destination
  map.addImage("dest-flag", makeIcon(52, (ctx) => {
    ctx.fillStyle = "rgba(15, 23, 42, 0.22)";
    ctx.beginPath(); ctx.ellipse(26, 46, 8, 3.5, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#1A73E8";
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(26, 46);
    ctx.bezierCurveTo(21, 37, 10, 29, 10, 19);
    ctx.arc(26, 19, 16, Math.PI, 0, false);
    ctx.bezierCurveTo(42, 29, 31, 37, 26, 46);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#FFFFFF";
    ctx.beginPath(); ctx.arc(26, 19, 6, 0, Math.PI * 2); ctx.fill();
  }));

  // Blue radius arrow for the person's live location (pointing UP = 0 deg North for map alignment)
  map.addImage("pdr-puck", makeIcon(72, (ctx) => {
    const grad = ctx.createRadialGradient(36, 38, 4, 36, 38, 34);
    grad.addColorStop(0, "rgba(26, 115, 232, 0.48)");
    grad.addColorStop(1, "rgba(26, 115, 232, 0.0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(36, 38);
    ctx.arc(36, 38, 34, -Math.PI * 0.75, -Math.PI * 0.25);
    ctx.closePath();
    ctx.fill();
    // Crisp blue navigation arrow with white halo
    ctx.fillStyle = "#1A73E8";
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(36, 13);
    ctx.lineTo(49, 46);
    ctx.lineTo(36, 39);
    ctx.lineTo(23, 46);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }));

  // Google-Maps-style Floor Plan POI Badges
  map.addImage("poi-washroom", makeBadge("#1A73E8", (ctx) => {
    ctx.beginPath(); ctx.arc(15.5, 13.5, 2, 0, Math.PI * 2); ctx.arc(24.5, 13.5, 2, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    ctx.moveTo(15.5, 17.5); ctx.lineTo(15.5, 27);
    ctx.moveTo(13, 20); ctx.lineTo(18, 20);
    ctx.moveTo(24.5, 17.5); ctx.lineTo(22, 24); ctx.lineTo(27, 24); ctx.closePath();
    ctx.moveTo(24.5, 24); ctx.lineTo(24.5, 27);
    ctx.stroke();
  }));
  map.addImage("poi-elevator", makeBadge("#7627BB", (ctx) => {
    ctx.lineWidth = 2;
    ctx.strokeRect(12.5, 12, 15, 16);
    ctx.beginPath();
    ctx.moveTo(16.5, 18); ctx.lineTo(18.5, 15.5); ctx.lineTo(20.5, 18);
    ctx.moveTo(19.5, 22); ctx.lineTo(21.5, 24.5); ctx.lineTo(23.5, 22);
    ctx.stroke();
  }));
  map.addImage("poi-stair", makeBadge("#007B83", (ctx) => {
    ctx.lineWidth = 2.3;
    ctx.beginPath();
    ctx.moveTo(12, 26); ctx.lineTo(16, 26); ctx.lineTo(16, 22); ctx.lineTo(20, 22); ctx.lineTo(20, 18); ctx.lineTo(24, 18); ctx.lineTo(24, 14); ctx.lineTo(28, 14);
    ctx.stroke();
  }));
  map.addImage("poi-entrance", makeBadge("#1E8E3E", (ctx) => {
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(18, 12); ctx.lineTo(13, 12); ctx.lineTo(13, 28); ctx.lineTo(18, 28);
    ctx.moveTo(17, 20); ctx.lineTo(27, 20);
    ctx.moveTo(23, 16); ctx.lineTo(27, 20); ctx.lineTo(23, 24);
    ctx.stroke();
  }));
  map.addImage("poi-link", makeBadge("#0284C7", (ctx) => {
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(12, 20); ctx.lineTo(28, 20);
    ctx.moveTo(16, 16); ctx.lineTo(12, 20); ctx.lineTo(16, 24);
    ctx.moveTo(24, 16); ctx.lineTo(28, 20); ctx.lineTo(24, 24);
    ctx.stroke();
  }));

  // Waze-style Live Issue / Hazard Map Badges
  const makeHazardIcon = (bg) => makeIcon(46, (ctx) => {
    ctx.fillStyle = "rgba(15, 23, 42, 0.24)";
    ctx.beginPath(); ctx.arc(23, 25, 18, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = bg;
    ctx.beginPath(); ctx.arc(23, 23, 17.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 3;
    ctx.stroke();
    // White warning triangle + exclamation mark inside
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 2.2;
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(23, 12); ctx.lineTo(33, 30); ctx.lineTo(13, 30); ctx.closePath();
    ctx.stroke();
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(23, 18.5); ctx.lineTo(23, 24); ctx.stroke();
    ctx.fillStyle = "#FFFFFF";
    ctx.beginPath(); ctx.arc(23, 27.3, 1.3, 0, Math.PI * 2); ctx.fill();
  });
  map.addImage("report-block", makeHazardIcon("#EA580C"));
  map.addImage("report-info", makeHazardIcon("#F59E0B"));
}

let qrPanelReady = null;
let qrStartReady = null;
let qrFallbackErr = null;
const mapLoadPromise = loadMaplibreScript().then(() => new Promise((resolve) => {
  map = createMap();
  map.on("error", (ev) => {
    if (ev?.error) console.warn("[WAYin map]", ev.error.message || ev.error);
  });
  map.on("load", () => {
    map.resize();
    logTiming('map "load" event');
    addMapIcons();
    map.addSource("route-passed", { type: "geojson", data: empty });
    map.addSource("route", { type: "geojson", data: empty });
    map.addSource("marks", { type: "geojson", data: empty });
    map.addSource("dest-mark", { type: "geojson", data: empty });
    map.addSource("pois", { type: "geojson", data: empty });
    map.addSource("reports", { type: "geojson", data: empty });
    map.addSource("pdr-trail", { type: "geojson", data: empty });
    map.addSource("pdr-user", { type: "geojson", data: empty });
    // Room numbers as live labels: sharp at any zoom, never overlapping, upright however the map is turned
    map.addSource("labels", { type: "geojson", data: empty });
    map.addLayer({ id: "labels", type: "symbol", source: "labels", minzoom: 17.2,
      filter: ["any", ["!=", ["get", "k"], "corridor"], [">=", ["zoom"], 19.3]],
      layout: { "text-field": ["get", "t"], "text-font": ["Open Sans Semibold"], "symbol-sort-key": ["get", "o"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 17.5, ["match", ["get", "k"], "room", 10, 9], 21, ["match", ["get", "k"], "room", 17, 13]],
        "text-offset": [0, 0], "text-padding": 3 },
      paint: { "text-color": ["match", ["get", "k"], "room", "#374151", "#6B7280"], "text-halo-color": "#FFFFFF", "text-halo-width": 1.8 } });
    // Google-Maps-style Floor Plan POI icons (washrooms, elevators, stairs, entrances, bridges)
    map.addLayer({
      id: "pois",
      type: "symbol",
      source: "pois",
      minzoom: 16.5,
      layout: {
        "icon-image": ["get", "icon"],
        "icon-size": ["interpolate", ["linear"], ["zoom"], 16.5, 0.52, 20, 0.78],
        "icon-padding": 2,
        "text-field": ["get", "label"],
        "text-font": ["Open Sans Semibold"],
        "text-size": 10.5,
        "text-offset": [0, 1.55],
        "text-optional": true,
      },
      paint: { "text-color": "#374151", "text-halo-color": "#FFFFFF", "text-halo-width": 1.8 },
    });
    // Google-Maps-style Route Line: solid opaque grey behind passed point + solid opaque green with border & white arrows ahead
    map.addLayer({ id: "route-passed-halo", type: "line", source: "route-passed", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#FFFFFF", "line-width": 11.5, "line-opacity": 0.95 } });
    map.addLayer({ id: "route-passed-case", type: "line", source: "route-passed", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#80868B", "line-width": 9, "line-opacity": 1 } });
    map.addLayer({ id: "route-passed", type: "line", source: "route-passed", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#BDC1C6", "line-width": 6.8, "line-opacity": 1 } });

    map.addLayer({ id: "route-halo", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#FFFFFF", "line-width": 11.5, "line-opacity": 0.95 } });
    map.addLayer({ id: "route-case", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#137333", "line-width": 9.2, "line-opacity": 1 } });
    map.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#1E8E3E", "line-width": 6.8, "line-opacity": 1 } });
    map.addLayer({
      id: "route-arrows",
      type: "symbol",
      source: "route",
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 56,
        "icon-image": "route-arrow",
        "icon-size": 0.85,
        "icon-rotation-alignment": "map",
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
      },
    });
    map.addLayer({ id: "marks", type: "circle", source: "marks", paint: {
      "circle-radius": ["match", ["get", "kind"], "step", 9, 7],
      "circle-color": ["match", ["get", "kind"], "start", "#FFFFFF", "#F9AB00"],
      "circle-stroke-color": ["match", ["get", "kind"], "start", "#1A73E8", "#FFFFFF"],
      "circle-stroke-width": 4 } });
    map.addLayer({
      id: "mark-labels",
      type: "symbol",
      source: "marks",
      layout: {
        "text-field": ["get", "label"],
        "text-font": ["Open Sans Semibold"],
        "text-size": 12,
        "text-offset": [0, 1.4],
        "text-allow-overlap": true,
      },
      paint: { "text-color": "#1F2937", "text-halo-color": "#FFFFFF", "text-halo-width": 2 },
    });
    map.addLayer({
      id: "dest-flag",
      type: "symbol",
      source: "dest-mark",
      layout: {
        "icon-image": "dest-flag",
        "icon-size": 0.82,
        "icon-anchor": "bottom",
        "icon-allow-overlap": true,
        "text-field": ["get", "label"],
        "text-font": ["Open Sans Semibold"],
        "text-size": 12,
        "text-offset": [0, 0.85],
        "text-allow-overlap": true,
      },
      paint: { "text-color": "#1557B0", "text-halo-color": "#FFFFFF", "text-halo-width": 2 },
    });
    // Waze-style Live Issue Pins
    map.addLayer({
      id: "reports",
      type: "symbol",
      source: "reports",
      layout: {
        "icon-image": ["case", ["get", "blocks"], "report-block", "report-info"],
        "icon-size": 0.82,
        "icon-allow-overlap": true,
        "text-field": ["get", "shortLabel"],
        "text-font": ["Open Sans Semibold"],
        "text-size": 11,
        "text-offset": [0, 1.7],
        "text-optional": true,
      },
      paint: { "text-color": "#9A3412", "text-halo-color": "#FFFFFF", "text-halo-width": 2 },
    });
    map.on("click", "reports", (ev) => {
      const repId = ev.features?.[0]?.properties?.id;
      if (repId) {
        ev._handledReport = true;
        openWazeCard(repId);
      }
    });
    map.on("mouseenter", "reports", () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", "reports", () => (map.getCanvas().style.cursor = ""));
    map.addLayer({
      id: "pdr-trail",
      type: "line",
      source: "pdr-trail",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#9AA0A6", "line-width": 5, "line-opacity": 0.85 },
    });
    map.addLayer({
      id: "pdr-halo",
      type: "circle",
      source: "pdr-user",
      paint: {
        "circle-radius": ["coalesce", ["get", "haloPx"], 18],
        "circle-color": "#1A73E8",
        "circle-opacity": ["case", ["get", "active"], 0.16, 0.10],
        "circle-stroke-color": "#1A73E8",
        "circle-stroke-width": 1.2,
        "circle-stroke-opacity": 0.28,
      },
    });
    map.addLayer({
      id: "pdr-puck",
      type: "symbol",
      source: "pdr-user",
      layout: {
        "icon-image": "pdr-puck",
        "icon-size": 0.85,
        "icon-rotate": ["get", "heading"],
        "icon-rotation-alignment": "map",
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "text-field": ["get", "label"],
        "text-font": ["Open Sans Semibold"],
        "text-size": 11,
        "text-offset": [0, 1.9],
        "text-allow-overlap": true,
      },
      paint: { "text-color": "#1557B0", "text-halo-color": "#FFFFFF", "text-halo-width": 2 },
    });
    map.on("click", onMapClick);
    map.on("dragstart", () => { _lastUserMapDragMs = performance.now(); });
    resolve();
  });
})).catch((err) => {
  console.error("[WAYin map]", err);
  showMapLoading("Having trouble loading the map. Tap to retry", true);
});

if (deepWant) {
  // 10-second safety timeout so users never face an endless loading screen
  setTimeout(() => {
    const qrl = $("qr-loading");
    if (qrl && !qrl.hidden) {
      $("qrl-text").textContent = "Having trouble loading the map. Tap to retry";
      $("qrl-retry").hidden = false;
    }
    const ml = $("map-loading");
    if (ml && !ml.hidden) {
      showMapLoading("Having trouble loading the map. Tap to retry", true);
    }
  }, 10000);

  // Immediately show route panel as soon as building.json arrives (don't block on MapLibre or grid)
  qrPanelReady = (async () => {
    const raw = await deepBuildingPromise;
    if (!raw) {
      qrFallbackErr = `We couldn't find building "${deepWant}" from that QR link. Pick a building below.`;
      return null;
    }
    const pkg = loadBuilding(raw);
    S.buildings[deepWant] = pkg;
    const open = pkg.floors.filter((f) => !f.missing);
    const targetFl = deepFloor ? floorOf(pkg, deepFloor) : (open.find((f) => f.id === "1") || open[0]);
    if (!targetFl || targetFl.missing) {
      qrFallbackErr = `Floor "${deepFloor}" in ${pkg.name} isn't available from that QR link. Pick a building below.`;
      return null;
    }

    const targetId = targetFl.id;
    S.b = deepWant;
    S.f = targetId;
    $("bname").textContent = pkg.name;
    $("viewonly").hidden = pkg.routable;
    $("rform").hidden = !pkg.routable;
    if ($("bldgchip")) $("bldgchip").textContent = deepWant;
    if ($("floorchip")) $("floorchip").textContent = targetFl.name || ("Floor " + targetId);
    renderFloorButtons(pkg, targetId);
    $("topbar").hidden = false;
    $("changebldg").hidden = false;
    pdr?.onFloorOrRouteStepChanged();
    fetchReports(deepWant);

    const q = urlParams;
    $("from").value = q.get("from") || "";
    $("to").value = q.get("to") || "";
    $("stepfree").checked = q.has("stepfree");

    if (q.get("qr")) {
      S.test.qr = q.get("qr");
      $("from").value = S.test.qr;
      $("from").readOnly = true;
      $("pin").hidden = true;
      $("testnote").hidden = false;
      $("testnote").replaceChildren(
        Object.assign(document.createElement("b"), { textContent: `You are at ${S.test.qr}. ` }),
        document.createTextNode("Search where you want to go above.")
      );
    } else if (deepAt) {
      $("from").value = `Pin on ${targetFl.name}`;
    }

    show("building");
    showMapLoading("Loading map…");
    hideQrLoading();
    logTiming("loading screen hidden");

    // Decode target floor grid in worker & snap start pin in background
    qrStartReady = (async () => {
      await loadFloorGrid(pkg, targetId);
      if (deepAt) {
        const [, x, y] = deepAt.split(",").map((s) => s.trim());
        const spot = snap(targetFl, +x, +y);
        if (spot) {
          S.start = { b: deepWant, f: targetId, ...spot, label: q.get("qr") || "the QR code spot" };
          pdr?.seedPosition(S.start);
          logTiming("pin placed");
          draw();
        }
      }
      pdr?.autoStartSilent();
      loadRemainingFloorsAndLinks(deepWant, targetId);
      return pkg;
    })();

    if ($("to").value) submitRoute();
    else $("to").focus();

    // Wait for MapLibre + floor PNG in background, then render floor plan + pin and lazily load OSM + campus
    Promise.all([mapLoadPromise, deepImagePromise || Promise.resolve(true)]).then(async () => {
      showFloor(deepWant, S.f || targetId, true, 0);
      await qrStartReady;
      draw();
      hideMapLoading();
      // Defer OSM tiles and campus index until after pin is shown
      addOsmLayer();
      fetch("data/campus.json").then((r) => (r.ok ? r.json() : null)).then((c) => addCampusLayers(c)).catch(() => {});
    });

    return pkg;
  })();

  // Broken QR link fallback
  qrPanelReady.then(async (pkg) => {
    if (pkg) return;
    S.b = null; S.f = null; S.start = null;
    await mapLoadPromise;
    addOsmLayer();
    const campus = await fetch("data/campus.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
    addCampusLayers(campus);
    show("campus");
    $("topbar").hidden = true;
    $("changebldg").hidden = true;
    $("floors").hidden = true;
    map.fitBounds(CAMPUS_BOUNDS, { padding: 24, duration: 0 });
    $("bmsg").textContent = qrFallbackErr || "That QR link didn't match a building. Pick one below.";
    hideQrLoading();
    hideMapLoading();
  });
} else {
  // Normal home flow + automatic passive GPS detection
  Promise.all([mapLoadPromise, campusPromise]).then(([, campus]) => {
    addCampusLayers(campus);
    if (!S.b) map.fitBounds(CAMPUS_BOUNDS, { padding: 24, duration: 0 });
    if (location.hash === "#demo") $("demo").click();
  });
}

const _buildingLoads = new Map();
async function load(code, priorityFloorId = null) {
  if (!S.buildings[code]) {
    if (!_buildingLoads.has(code)) {
      _buildingLoads.set(code, (async () => {
        const raw = (code === deepWant && deepBuildingPromise)
          ? await deepBuildingPromise
          : await (await fetch(`data/${code}/building.json`)).json().catch(() => null);
        if (!raw) throw new Error(`Building ${code} not found`);
        const pkg = loadBuilding(raw);
        S.buildings[code] = pkg;
        return pkg;
      })());
    }
    await _buildingLoads.get(code);
  }
  const pkg = S.buildings[code];
  const open = pkg.floors.filter((f) => !f.missing);
  const targetId = (priorityFloorId && floorOf(pkg, priorityFloorId) && !floorOf(pkg, priorityFloorId).missing)
    ? priorityFloorId
    : (open.find((f) => f.id === "1") || open[0])?.id;
  if (targetId) await loadFloorGrid(pkg, targetId);
  return pkg;
}

const _bgLoads = new Map();
function loadRemainingFloorsAndLinks(code, skipFloorId) {
  if (_bgLoads.has(code)) return _bgLoads.get(code);
  const p = (async () => {
    const pkg = S.buildings[code];
    if (!pkg) return;
    const ownFloors = pkg.floors
      .filter((fl) => !fl.missing && fl.id !== skipFloorId && !fl.cells)
      .map((fl) => loadFloorGrid(pkg, fl.id).catch(() => {}));
    const linked = (pkg.links || []).map(async (l) => {
      const nb = await load(l.to).catch(() => null);
      if (!nb) return;
      await Promise.all(
        nb.floors
          .filter((fl) => !fl.missing && !fl.cells)
          .map((fl) => loadFloorGrid(nb, fl.id).catch(() => {}))
      );
    });
    await Promise.all([...ownFloors, ...linked]);
  })();
  _bgLoads.set(code, p);
  return p;
}

async function ensureAllFloorsLoaded(pkg) {
  if (!pkg) return;
  await loadRemainingFloorsAndLinks(pkg.code, null);
}

async function openBuilding(code, opts = {}) {
  if (S.index.length && !S.index.find((p) => p.code === code)) return false;
  let pkg;
  try {
    pkg = await load(code, opts.floorId);
  } catch {
    return false;
  }
  if (S.b !== code && !S.test.qr) {
    S.start = null;
    if ($("from") && !$("from").readOnly) $("from").value = "";
  }
  S.b = code;
  $("bname").textContent = pkg.name;
  $("viewonly").hidden = pkg.routable;
  $("rform").hidden = !pkg.routable;
  collapseRouteBox();
  for (const l of CAMPUS_LAYERS) if (map.getLayer(l)) map.setLayoutProperty(l, "visibility", "none");
  const open = pkg.floors.filter((f) => !f.missing);
  const targetId = (opts.floorId && floorOf(pkg, opts.floorId) && !floorOf(pkg, opts.floorId).missing)
    ? opts.floorId
    : (open.find((f) => f.id === "1") || open[0]).id;
  S.f = targetId;
  syncStartPillText();
  fetchReports(code);

  // Show standalone "Where are you starting from?" screen FIRST before unveiling the map
  if (pkg.routable && !S.test.qr && !opts.skipStartMenu) {
    new Image().src = `data/${code}/${targetId}.png`; // preload floor plan image while user chooses start
    openStartSheet({ pendingRoute: false, fromMap: false });
  } else {
    $("changebldg").hidden = false;
    show("building");
    showFloor(code, targetId, true, opts.immediate ? 0 : undefined);
    pdr?.autoStartSilent();
    if (!opts.immediate) $("bname").focus();
  }
  // Load remaining floors and linked buildings in the background
  loadRemainingFloorsAndLinks(code, targetId);
  return true;
}

function showFloor(code, f, fit, durationOverride) {
  const pkg = S.buildings[code];
  S.b = code; S.f = f;
  const fl = floorOf(pkg, f);
  if (fl && !fl.missing && !fl.cells) loadFloorGrid(pkg, f).catch(() => {});
  if ($("bldgchip")) {
    $("bldgchip").textContent = code;
    $("bldgchip").style.backgroundColor = pkg?.routable ? getBldgTheme(code).stroke : "#5F6368";
  }
  if ($("floorchip")) $("floorchip").textContent = fl?.name || ("Floor " + f);
  if (_currentView === "start" && !$("start-gps-drawer")?.hidden) {
    renderStartGpsFloors(f);
  }
  renderFloorButtons(pkg, f);
  pdr?.onFloorOrRouteStepChanged();
  if (!map || !map.getSource("route")) return;
  const img = { url: `data/${code}/${f}.png`, coordinates: corners(pkg, floorOf(pkg, f)) };
  if (map.getSource("plan")) map.getSource("plan").updateImage(img);
  else {
    map.addSource("plan", { type: "image", ...img });
    map.addLayer({ id: "plan", type: "raster", source: "plan", paint: { "raster-fade-duration": calm || durationOverride === 0 ? 0 : 250, "raster-contrast": -0.18, "raster-brightness-min": 0.06 } }, "labels"); // under the labels and the Route
  }
  map.setLayoutProperty("plan", "visibility", "visible");
  if (fit) {
    const c = corners(pkg, floorOf(pkg, f)), b = c.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(c[0], c[0]));
    const dur = durationOverride !== undefined ? durationOverride : (calm ? 0 : 1400);
    map.fitBounds(b, { bearing: pkg.geo.bearing, padding: 24, duration: dur });
  }
  draw();
}

const WC_NAME = { M: "Men", W: "Women", S: "Single-use", A: "All-gender" };
const BLOCKING_REPORT_CATS = new Set(["inaccessible_route", "closed_entrance", "elevator_stair_issue", "incorrect_route"]);

function draw() {
  if (!map || !map.getSource("route")) return;
  const pkg = S.buildings[S.b], here = (p) => p && p.b === S.b && String(p.f) === String(S.f);
  if (!pkg) return;
  const fl = floorOf(pkg, S.f);

  // Room & corridor labels (washrooms, elevators, stairs, entrances use Google-Maps-style POI icons instead)
  map.getSource("labels").setData({ type: "FeatureCollection", features: (fl?.rooms || []).flatMap((r) => {
    const k = r.kind !== "room" ? null : /8..[A-H]?$/.test(r.n) ? "corridor" : "room";
    return k ? [{ type: "Feature", geometry: { type: "Point", coordinates: toGeo(pkg, r.x, r.y) },
      properties: { t: r.n, k, o: k === "room" ? 0 : 2 } }] : [];
  }) });

  // Google-Maps-style Floor Plan POI icons
  if (map.getSource("pois")) {
    const poiFeatures = [];
    const addPoi = (iconName, x, y, label = "") => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      poiFeatures.push({
        type: "Feature",
        properties: { icon: iconName, label },
        geometry: { type: "Point", coordinates: toGeo(pkg, x, y) },
      });
    };
    const elevatorPts = [];
    const stairPts = [];
    for (const r of fl?.rooms || []) {
      if (r.kind === "washroom") {
        addPoi("poi-washroom", r.x, r.y, WC_NAME[r.n] || "Washroom");
      } else if (r.kind === "elevator") {
        elevatorPts.push([r.x, r.y]);
        addPoi("poi-elevator", r.x, r.y, "Elevator");
      } else if (r.kind === "stair") {
        if (!stairPts.some(([sx, sy]) => Math.hypot(sx - r.x, sy - r.y) < 26)) {
          stairPts.push([r.x, r.y]);
          addPoi("poi-stair", r.x, r.y, "Stairs");
        }
      }
    }
    for (const c of pkg.connectors || []) {
      for (const s of c.stops || []) {
        if (String(s.f) !== String(S.f)) continue;
        if (c.kind === "elevator" && !elevatorPts.some(([ex, ey]) => Math.hypot(ex - s.x, ey - s.y) < 24)) {
          elevatorPts.push([s.x, s.y]);
          addPoi("poi-elevator", s.x, s.y, "Elevator");
        } else if (c.kind === "stair" && !stairPts.some(([sx, sy]) => Math.hypot(sx - s.x, sy - s.y) < 26)) {
          stairPts.push([s.x, s.y]);
          addPoi("poi-stair", s.x, s.y, "Stairs");
        }
      }
    }
    for (const e of pkg.entrances || []) {
      if (String(e.f) === String(S.f)) {
        addPoi("poi-entrance", e.x, e.y, cap(e.name || "Entrance"));
      }
    }
    for (const l of pkg.links || []) {
      if (String(l.f) === String(S.f)) {
        addPoi("poi-link", l.x, l.y, l.to ? `To ${l.to}` : "Bridge");
      }
    }
    map.getSource("pois").setData({ type: "FeatureCollection", features: poiFeatures });
  }

  // Active Waze-style live reports (< 2 hours old & unresolved) on this floor
  if (map.getSource("reports")) {
    const floorReports = getActiveReports().filter(
      (r) => r.building_id === S.b && String(r.floor_id || "1") === String(S.f)
    );
    map.getSource("reports").setData({
      type: "FeatureCollection",
      features: floorReports.map((r) => {
        const meta = REPORT_CATEGORY_META[r.category];
        const blocks = Boolean(r.blocks_navigation || BLOCKING_REPORT_CATS.has(r.category));
        return {
          type: "Feature",
          properties: {
            id: r.report_id,
            blocks,
            shortLabel: meta ? meta.label : "Reported issue",
          },
          geometry: { type: "Point", coordinates: toGeo(pkg, Number(r.coord_x), Number(r.coord_y)) },
        };
      }),
    });
  }

  updateRouteLines(pkg);
  const mark = (kind, p, label = "") => ({ type: "Feature", properties: { kind, label }, geometry: { type: "Point", coordinates: toGeo(pkg, p.x, p.y) } });
  const marks = [];
  if (here(S.start) && !S.route) marks.push(mark("start", S.start, "Start"));
  const ins = S.route?.instructions[S.step];
  if (here(ins) && S.step > 0 && S.step < S.route.instructions.length - 1) {
    const stepLbl = ins.icon === "lift" ? "Elevator" : (ins.icon === "up" || ins.icon === "down") ? "Stairs" : "";
    if (stepLbl) marks.push(mark("step", { x: ins.at[0], y: ins.at[1] }, stepLbl));
  }
  map.getSource("marks").setData({ type: "FeatureCollection", features: marks });
  if (map.getSource("dest-mark")) {
    const destFeatures = (S.route && here(S.route.dest)) ? [mark("dest", S.route.dest, S.route.dest.label || "Destination")] : [];
    map.getSource("dest-mark").setData({ type: "FeatureCollection", features: destFeatures });
  }
  drawPdr();
}

// --- Route Geometry, Passed-Grey / Ahead-Green Split & Smooth 60fps User Arrow ---
let _lastUserMapDragMs = 0;

function updateRouteLines(pkg, overridePos = null) {
  if (!map || !map.getSource("route") || !map.getSource("route-passed")) return;
  if (!pkg || !S.route?.legs?.length) {
    map.getSource("route").setData(empty);
    map.getSource("route-passed").setData(empty);
    return;
  }

  const legs = S.route.legs;
  const ins = S.route.instructions?.[S.step];
  let activeLegIdx = 0;
  if (ins && Array.isArray(ins.at)) {
    let bestD = Infinity;
    legs.forEach((leg, li) => {
      if (leg.b !== ins.b || String(leg.f) !== String(ins.f) || !leg.points?.length) return;
      const cum = buildLegCumLen(leg.points);
      const proj = projectOnLeg(leg.points, cum, ins.at[0], ins.at[1]);
      if (proj.dist < bestD) {
        bestD = proj.dist;
        activeLegIdx = li;
      }
    });
  }

  const psPos = overridePos || pdr?.getState()?.pos;
  const curPos = (psPos && psPos.b === S.b && String(psPos.f) === String(S.f))
    ? psPos
    : (ins && ins.b === S.b && String(ins.f) === String(S.f) && Array.isArray(ins.at)
        ? { b: ins.b, f: ins.f, x: ins.at[0], y: ins.at[1] }
        : null);

  const passedFeatures = [];
  const aheadFeatures = [];
  const toLineFeature = (pts) => ({
    type: "Feature",
    properties: {},
    geometry: { type: "LineString", coordinates: pts.map((p) => toGeo(pkg, p[0], p[1])) },
  });

  legs.forEach((leg, li) => {
    if (leg.b !== S.b || String(leg.f) !== String(S.f) || !leg.points || leg.points.length < 2) return;
    if (li < activeLegIdx) {
      passedFeatures.push(toLineFeature(leg.points));
    } else if (li > activeLegIdx) {
      aheadFeatures.push(toLineFeature(leg.points));
    } else if (curPos) {
      const cum = buildLegCumLen(leg.points);
      const total = cum[cum.length - 1] || 0;
      const proj = projectOnLeg(leg.points, cum, curPos.x, curPos.y);
      const sSplit = proj.s;
      if (sSplit > 0.35) {
        const passedPts = sliceLegBetween(leg.points, cum, 0, sSplit);
        if (passedPts.length >= 2) passedFeatures.push(toLineFeature(passedPts));
      }
      if (sSplit < total - 0.35) {
        const aheadPts = sliceLegBetween(leg.points, cum, sSplit, total);
        if (aheadPts.length >= 2) aheadFeatures.push(toLineFeature(aheadPts));
      }
    } else {
      aheadFeatures.push(toLineFeature(leg.points));
    }
  });

  map.getSource("route-passed").setData({ type: "FeatureCollection", features: passedFeatures });
  map.getSource("route").setData({ type: "FeatureCollection", features: aheadFeatures });
}
function geoBearingBetweenPlanPts(pkg, x0, y0, x1, y1) {
  if (!pkg?.geo?.m) return pkg?.geo?.bearing || 0;
  const [lon0, lat0] = toGeo(pkg, x0, y0);
  const [lon1, lat1] = toGeo(pkg, x1, y1);
  const kx = Math.cos((lat0 * Math.PI) / 180);
  const dLon = (lon1 - lon0) * kx;
  const dLat = lat1 - lat0;
  if (Math.hypot(dLon, dLat) < 1e-11) return null;
  return ((Math.atan2(dLon, dLat) * 180) / Math.PI + 360) % 360;
}

function buildLegCumLen(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  return cum;
}

function projectOnLeg(pts, cum, x, y) {
  let best = { x: pts[0][0], y: pts[0][1], s: 0, dist: Infinity, segIdx: 0 };
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const vx = bx - ax, vy = by - ay;
    const len2 = vx * vx + vy * vy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * vx + (y - ay) * vy) / len2)) : 0;
    const px = ax + t * vx, py = ay + t * vy;
    const d = Math.hypot(x - px, y - py);
    if (d < best.dist) {
      best = { x: px, y: py, s: cum[i] + t * Math.sqrt(len2), dist: d, segIdx: i };
    }
  }
  return best;
}

function pointAtArcLen(pts, cum, s) {
  const total = cum[cum.length - 1] || 0;
  if (s <= 0 || pts.length < 2) return [pts[0][0], pts[0][1]];
  if (s >= total) return [pts[pts.length - 1][0], pts[pts.length - 1][1]];
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] < s) i++;
  const segLen = (cum[i + 1] - cum[i]) || 1;
  const t = (s - cum[i]) / segLen;
  return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t];
}

function sliceLegBetween(pts, cum, sFrom, sTo) {
  if (Math.abs(sTo - sFrom) < 1e-3) return [pointAtArcLen(pts, cum, sTo)];
  const forward = sTo >= sFrom;
  const lo = Math.min(sFrom, sTo), hi = Math.max(sFrom, sTo);
  const out = [pointAtArcLen(pts, cum, lo)];
  for (let i = 1; i < pts.length - 1; i++) {
    if (cum[i] > lo + 1e-3 && cum[i] < hi - 1e-3) out.push([pts[i][0], pts[i][1]]);
  }
  out.push(pointAtArcLen(pts, cum, hi));
  return forward ? out : out.reverse();
}

function routePoseAtStep(route, stepIdx, prevPos = null) {
  const ins = route?.instructions?.[stepIdx];
  if (!ins || !Array.isArray(ins.at)) return null;
  const pkg = S.buildings[ins.b];
  if (!pkg) return null;
  const floorLegs = (route.legs || []).filter((l) => l.b === ins.b && String(l.f) === String(ins.f) && l.points?.length);
  if (!floorLegs.length) {
    return { x: ins.at[0], y: ins.at[1], headingDeg: pkg.geo?.bearing || 0, trail: [[ins.at[0], ins.at[1]]], glidePath: null };
  }
  let bestLeg = floorLegs[0], bestCum = buildLegCumLen(bestLeg.points), bestProj = projectOnLeg(bestLeg.points, bestCum, ins.at[0], ins.at[1]);
  for (let k = 1; k < floorLegs.length; k++) {
    const c = buildLegCumLen(floorLegs[k].points);
    const p = projectOnLeg(floorLegs[k].points, c, ins.at[0], ins.at[1]);
    if (p.dist < bestProj.dist) {
      bestLeg = floorLegs[k]; bestCum = c; bestProj = p;
    }
  }
  const pts = bestLeg.points, total = bestCum[bestCum.length - 1] || 0;
  const lookPts = Math.max(4, 2.5 / (pkg.geo?.metresPerPt || 0.1063));
  let headingDeg = null;
  if (ins.icon === "arrive" || bestProj.s >= total - 1.5) {
    const pBack = pointAtArcLen(pts, bestCum, Math.max(0, bestProj.s - lookPts));
    headingDeg = geoBearingBetweenPlanPts(pkg, pBack[0], pBack[1], bestProj.x, bestProj.y);
  } else {
    const pAhead = pointAtArcLen(pts, bestCum, Math.min(total, bestProj.s + lookPts));
    headingDeg = geoBearingBetweenPlanPts(pkg, bestProj.x, bestProj.y, pAhead[0], pAhead[1]);
  }
  if (!Number.isFinite(headingDeg)) headingDeg = pkg.geo?.bearing || 0;

  const trail = sliceLegBetween(pts, bestCum, 0, bestProj.s);
  let glidePath = null;
  if (prevPos && prevPos.b === ins.b && String(prevPos.f) === String(ins.f)) {
    const prevProj = projectOnLeg(pts, bestCum, prevPos.x, prevPos.y);
    if (Math.hypot(prevPos.x - bestProj.x, prevPos.y - bestProj.y) > 1.0) {
      glidePath = sliceLegBetween(pts, bestCum, prevProj.s, bestProj.s);
      if (Math.hypot(prevPos.x - glidePath[0][0], prevPos.y - glidePath[0][1]) > 0.5) {
        glidePath.unshift([prevPos.x, prevPos.y]);
      }
    }
  }
  return { x: bestProj.x, y: bestProj.y, headingDeg, trail, glidePath, leg: bestLeg };
}

let _puckGlide = null;
function stopPuckGlide() {
  if (_puckGlide?.rafId) cancelAnimationFrame(_puckGlide.rafId);
  _puckGlide = null;
}

function lerpAngleDeg(a, b, t) {
  const diff = ((((b - a) % 360) + 540) % 360) - 180;
  return (a + diff * t + 360) % 360;
}

function startPuckGlide(pkg, b, f, glidePts, finalHeadingDeg) {
  stopPuckGlide();
  if (calm || !pkg || !glidePts || glidePts.length < 2) {
    drawPdr();
    return;
  }
  const cum = buildLegCumLen(glidePts);
  const total = cum[cum.length - 1] || 0;
  if (total < 1.0) {
    drawPdr();
    return;
  }
  const durationMs = Math.min(480, Math.max(220, Math.round(total * (pkg.geo?.metresPerPt || 0.1) * 14)));
  const startMs = performance.now();
  const anim = { b, f: String(f), pkg, pts: glidePts, cum, total, finalHeadingDeg, rafId: null };
  _puckGlide = anim;

  const tick = (now) => {
    if (_puckGlide !== anim) return;
    const rawT = Math.min(1, Math.max(0, (now - startMs) / durationMs));
    const eased = 1 - Math.pow(1 - rawT, 3);
    const s = eased * total;
    const [gx, gy] = pointAtArcLen(glidePts, cum, s);
    const ahead = pointAtArcLen(glidePts, cum, Math.min(total, s + 3.5));
    const segHdg = geoBearingBetweenPlanPts(pkg, gx, gy, ahead[0], ahead[1]);
    const hdg = rawT > 0.78 && Number.isFinite(finalHeadingDeg)
      ? lerpAngleDeg(Number.isFinite(segHdg) ? segHdg : finalHeadingDeg, finalHeadingDeg, (rawT - 0.78) / 0.22)
      : (Number.isFinite(segHdg) ? segHdg : finalHeadingDeg);

    if (map && map.getSource("pdr-user") && S.b === b && String(S.f) === String(f)) {
      map.getSource("pdr-user").setData({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          properties: { heading: Number.isFinite(hdg) ? hdg : (pkg.geo?.bearing || 0), active: true, haloPx: 22, label: "" },
          geometry: { type: "Point", coordinates: toGeo(pkg, gx, gy) },
        }],
      });
      updateRouteLines(pkg, { b, f: String(f), x: gx, y: gy });
    }
    if (rawT < 1) {
      anim.rafId = requestAnimationFrame(tick);
    } else {
      _puckGlide = null;
      drawPdr();
    }
  };
  anim.rafId = requestAnimationFrame(tick);
}

function drawPdr() {
  if (!map || !map.getSource("pdr-user") || !map.getSource("pdr-trail")) return;
  // Outdoor Campus Map GPS puck when not inside a building (no ±m text)
  if (!S.b) {
    stopPuckGlide();
    map.getSource("pdr-trail").setData(empty);
    if (S.campusGps) {
      map.getSource("pdr-user").setData({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          properties: {
            heading: Number.isFinite(S.campusGps.heading) ? S.campusGps.heading : 0,
            active: true,
            haloPx: 20,
            label: "",
          },
          geometry: { type: "Point", coordinates: [S.campusGps.lng, S.campusGps.lat] },
        }],
      });
    } else {
      map.getSource("pdr-user").setData(empty);
    }
    return;
  }
  const ps = pdr?.getState();
  const pkg = S.b ? S.buildings[S.b] : null;
  if (!ps || !ps.pos || !pkg || ps.pos.b !== S.b || String(ps.pos.f) !== String(S.f)) {
    stopPuckGlide();
    map.getSource("pdr-user").setData(empty);
    map.getSource("pdr-trail").setData(empty);
    return;
  }
  if (!_puckGlide || _puckGlide.b !== S.b || _puckGlide.f !== String(S.f)) {
    map.getSource("pdr-user").setData({
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        properties: {
          heading: Number.isFinite(ps.heading) ? ps.heading : (pkg.geo?.bearing || 0),
          active: true,
          haloPx: 22,
          label: "",
        },
        geometry: { type: "Point", coordinates: toGeo(pkg, ps.pos.x, ps.pos.y) },
      }],
    });
    if (S.route) updateRouteLines(pkg, ps.pos);
  }
  // When navigating a route, passed progress is shown directly as the grey route segment behind you
  const trailFeatures = (!S.route && ps.trail && ps.trail.length >= 2)
    ? [{
        type: "Feature",
        properties: {},
        geometry: { type: "LineString", coordinates: ps.trail.map(([tx, ty]) => toGeo(pkg, tx, ty)) },
      }]
    : [];
  map.getSource("pdr-trail").setData({ type: "FeatureCollection", features: trailFeatures });

  // Waze-style proximity prompt: when user approaches within 12 m of an unverified issue on this floor
  if (ps.active && $("waze-card")?.hidden) {
    const mpp = pkg.geo?.metresPerPt || 0.1063;
    const nearby = getActiveReports().find((r) =>
      r.building_id === S.b &&
      String(r.floor_id || "1") === String(S.f) &&
      !S.votedReports.has(r.report_id) &&
      !S.promptedReports.has(r.report_id) &&
      Math.hypot(Number(r.coord_x) - ps.pos.x, Number(r.coord_y) - ps.pos.y) * mpp <= 12
    );
    if (nearby) {
      S.promptedReports.add(nearby.report_id);
      openWazeCard(nearby.report_id);
    }
  }
}

function backToCampus() {
  closeBldgSheet();
  closeWazeCard();
  S.b = S.f = S.start = S.route = S.lastDestSpec = null;
  setPin(false);
  pdr?.onFloorOrRouteStepChanged();
  if (map.getLayer("plan")) map.setLayoutProperty("plan", "visibility", "none");
  for (const src of ["route", "route-passed", "marks", "dest-mark", "labels", "pois", "reports", "pdr-trail", "pdr-user"]) {
    if (map.getSource(src)) map.getSource(src).setData(empty);
  }
  for (const l of CAMPUS_LAYERS) if (map.getLayer(l)) map.setLayoutProperty(l, "visibility", "visible");
  $("floors").hidden = true;
  $("topbar").hidden = true;
  $("changebldg").hidden = true;
  collapseRouteBox();
  $("to").value = "";
  $("searchclear").hidden = true;
  $("rform").reset(); setNearest(null); $("rmsg").textContent = "";
  $("bsearch").value = ""; renderPick("");
  show("campus");
  drawPdr();
  map.fitBounds(CAMPUS_BOUNDS, { bearing: 0, padding: 24, duration: calm ? 0 : 1000 });
  $("bsearch").focus();
}

// --- Start: Room, Pin, or Bottom Pop-up Start Menu ---
function isStartAnOption() {
  const pkg = S.b ? S.buildings[S.b] : null;
  return Boolean(pkg && pkg.routable && !S.test.qr);
}

function syncStartPillText() {
  const btn = $("start-options-btn");
  if (!btn) return;
  if (!isStartAnOption()) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const fromVal = $("from")?.value?.trim();
  btn.textContent = fromVal ? `Start: ${fromVal}` : "Set start";
}

function setPin(on) {
  if (on && pdr?.isCalibrating()) pdr.cancelCalibration();
  S.pin = on;
  $("pin").setAttribute("aria-pressed", on);
  if (on) $("pinhint").textContent = "Tap the floor plan where you are standing (switch floors on the right if needed)";
  $("pinhint").hidden = !on;
  $("mapwrap").classList.toggle("pinmode", on);
}
function onMapClick(e) {
  if (e._handledReport) return;
  if (S.reportPinCb && S.b && S.f != null) {
    const pkg = S.buildings[S.b], fl = floorOf(pkg, S.f);
    const [x, y] = toPlan(pkg, e.lngLat.lng, e.lngLat.lat);
    if (S.reportPinCategory === "elevator_stair_issue" || S.reportPinCategory === "washroom_issue") {
      const floorPois = extractReportPoisForBuilding(pkg, S.reportPinCategory)
        .filter((p) => String(p.floorId) === String(S.f));
      let bestPoi = null, bestDist = Infinity;
      for (const p of floorPois) {
        const d = Math.hypot(p.coords.x - x, p.coords.y - y);
        if (d < bestDist) { bestDist = d; bestPoi = p; }
      }
      if (!bestPoi || bestDist > 48) {
        $("pinhint").textContent = S.reportPinCategory === "washroom_issue"
          ? "Tap directly on an existing washroom icon on the floor plan (Esc to cancel)"
          : "Tap directly on an existing elevator or stairs icon on the floor plan (Esc to cancel)";
        $("pinhint").hidden = false;
        return;
      }
      const cb = S.reportPinCb;
      S.reportPinCb = null;
      S.reportPinCategory = null;
      $("pinhint").textContent = "Tap the plan where you are standing";
      $("pinhint").hidden = true;
      $("mapwrap").classList.remove("pinmode");
      cb({ poi: bestPoi });
      return;
    }
    const cb = S.reportPinCb;
    S.reportPinCb = null;
    S.reportPinCategory = null;
    $("pinhint").textContent = "Tap the plan where you are standing";
    $("pinhint").hidden = true;
    $("mapwrap").classList.remove("pinmode");
    cb({
      buildingId: S.b,
      floorId: String(S.f),
      floorName: fl?.name || String(S.f),
      coords: { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, lng: e.lngLat.lng, lat: e.lngLat.lat },
    });
    return;
  }
  if (pdr?.isCalibrating() && S.b && S.f != null) {
    const pkg = S.buildings[S.b];
    const [x, y] = toPlan(pkg, e.lngLat.lng, e.lngLat.lat);
    if (pdr.handleMapClick(x, y)) return;
  }
  if (!S.pin) return;
  const pkg = S.buildings[S.b], fl = floorOf(pkg, S.f);
  const [x, y] = toPlan(pkg, e.lngLat.lng, e.lngLat.lat);
  const p = snap(fl, x, y, 25);
  if (!p) { $("rmsg").textContent = "That spot is outside the walkable area. Tap inside a room or corridor."; return; }
  S.start = { b: S.b, f: S.f, ...p, label: "your pin" };
  pdr?.seedPosition(S.start);
  $("from").value = `Pin on ${fl.name}`;
  $("rmsg").textContent = "";
  setPin(false);
  syncStartPillText();
  draw();
  if ($("to").value.trim() || S.nearest) {
    submitRoute();
  } else {
    expandRouteBox(false);
    $("to").focus();
  }
}
function setNearest(kind, wc = "") {
  S.nearest = kind; S.wc = wc;
  document.querySelectorAll(".chip[data-nearest]").forEach((c) => c.setAttribute("aria-pressed", c.dataset.nearest === kind));
  document.querySelectorAll(".chip[data-wc]").forEach((c) => c.setAttribute("aria-pressed", c.dataset.wc === wc));
  $("wctype").hidden = kind !== "washroom";
  const toEl = $("to");
  if (kind) {
    if (toEl) {
      toEl.value = "";
      if (kind === "washroom") {
        const wcLabel = wc === "W" ? "Female (Women's) washroom"
          : wc === "M" ? "Male (Men's) washroom"
          : wc === "N" ? "All-gender washroom"
          : "Closest washroom";
        toEl.placeholder = `Destination: ${wcLabel}`;
      } else {
        toEl.placeholder = `Destination: Nearest ${kind}`;
      }
    }
    $("searchclear").hidden = false;
  } else if (toEl) {
    toEl.placeholder = "Where to? Room, washroom, exit…";
  }
}

// "2416" in the open Building, or "E5 2001" in a neighbour
function resolveRoom(text) {
  const m = text.trim().toUpperCase().match(/^([A-Z]+\d*)\s+(\S.*)$/);
  if (m && S.buildings[m[1]]) return findRoom(S.buildings[m[1]], m[2]);
  return findRoom(S.buildings[S.b], text) || Object.values(S.buildings).map((b) => findRoom(b, text)).find(Boolean) || null;
}

async function submitRoute(ev) {
  ev?.preventDefault();
  const pkg = S.buildings[S.b];
  if (!pkg) return;
  let fromText = $("from").value.trim();
  const toText = $("to").value.trim();
  const fail = (msg, el) => {
    expandRouteBox(false);
    $("rmsg").textContent = msg;
    el?.focus();
  };

  if (!fromText) {
    if (isStartAnOption()) {
      expandRouteBox(false);
      openStartSheet({ pendingRoute: Boolean(toText || S.nearest) });
      return;
    }
    return fail("Tell us where you are: enter a room number or tap the map.", $("from"));
  }

  let dest = S.nearest ? { nearest: S.nearest, type: S.wc || undefined } : null;
  if (!dest) {
    if (!toText) return fail("Choose where you want to go: a room number, or Washroom / Elevator / Exit.", $("to"));
    dest = resolveRoom(toText);
    if (!dest) return fail(`We can't find room “${toText}” in ${pkg.name}. Check the number.`, $("to"));
  }
  if ((S.test.qr || deepAt) && !S.start && qrStartReady) {
    $("rmsg").textContent = "Calculating route…";
    await qrStartReady;
  }
  if (/^current location$/i.test(fromText)) {
    const livePos = pdr?.getState()?.pos;
    if (livePos && livePos.b === S.b) {
      const fl = floorOf(pkg, livePos.f);
      const snapped = (fl?.cells && snap(fl, livePos.x, livePos.y, 20)) || { x: Math.round(livePos.x), y: Math.round(livePos.y) };
      S.start = { b: livePos.b, f: String(livePos.f), x: snapped.x, y: snapped.y, label: "Current location", source: "gps" };
    } else if (!S.start || S.start.b !== S.b) {
      openStartSheet({ pendingRoute: true });
      return;
    }
  } else if ((!S.test.qr && !/^(Pin|GPS)\s*(on|·)\s+/i.test(fromText)) || !S.start) { // a typed Room; a Pin, GPS or QR code spot is already in S.start
    S.start = resolveRoom(fromText);
    if (!S.start) return fail(`We can't find room “${fromText}” in ${pkg.name}. Check the number on the door sign.`, $("from"));
  }
  closeStartSheet();
  syncStartPillText();
  $("rmsg").textContent = "Calculating route…";
  const r = await startRoute(S.start, dest, $("stepfree").checked);
  if (!r.ok) fail(r.reason);
}

// Plan and, when a Route exists, show it. Used by the form and by the Chat.
async function startRoute(start, dest, stepFree, { silentRecalc = false } = {}) {
  await ensureAllFloorsLoaded(S.buildings[start.b]);
  const routable = Object.fromEntries(Object.entries(S.buildings).filter(([, b]) => b.routable));
  const activeHazards = getActiveReports();
  const r = planRoute(routable, start, dest, { stepFree, hazards: activeHazards });
  if (!r.ok) return r;
  $("rmsg").textContent = "";
  S.start = start;
  if (!silentRecalc) pdr?.seedPosition(start);
  S.lastDestSpec = dest;
  S.route = r;
  collapseRouteBox();
  if (!silentRecalc) {
    if (!S.routePushed && typeof history !== "undefined" && history.pushState) {
      history.pushState({ wayinRoute: true }, "");
      S.routePushed = true;
    }
    // record the start of this Test Session; the app works the same if this fails
    S.test.id = null;
    const mine = S.test;
    fetch("/api/sessions", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ qr: mine.qr, building: start.b, from: start.label, to: r.dest.label, stepFree }) })
      .then((res) => (res.ok ? res.json() : null)).then((d) => { if (d) mine.id = d.id; }).catch(() => {});
  }
  const destFl = floorOf(S.buildings[r.dest.b], r.dest.f);
  const destFloorLabel = destFl?.name || `Floor ${r.dest.f}`;
  const distM = Math.max(5, Math.round(r.metres / 5) * 5);
  if ($("nav-dest-title")) $("nav-dest-title").textContent = `→ ${r.dest.label}`;
  $("summary").textContent = `${r.minutes} min (${distM} m) · ${destFloorLabel}${stepFree ? " · Step-free" : ""}`;
  $("steps").hidden = true;
  if ($("steps-toggle")) $("steps-toggle").setAttribute("aria-expanded", "false");
  $("steps").replaceChildren(...r.instructions.map((ins, i) => {
    const li = document.createElement("li"), b = Object.assign(document.createElement("button"), { type: "button", textContent: ins.text });
    b.onclick = () => goStep(i, true);
    li.append(b);
    return li;
  }));
  show("route");
  goStep(0, !silentRecalc);
  if (!silentRecalc) trackFeedbackTrigger("directions");
  return r;
}

function goStep(i, focus, { fromLiveMove = false } = {}) {
  const r = S.route, ins = r.instructions[i];
  const prevPdrPos = pdr?.getState()?.pos || null;
  S.step = i;
  $("signicon").innerHTML = icon(ins.icon);
  $("signtext").textContent = ins.text;
  $("count").textContent = `Step ${i + 1} of ${r.instructions.length}`;
  $("prev").disabled = i === 0;
  const last = i === r.instructions.length - 1;
  $("next").disabled = false;
  $("next").textContent = last ? "I've arrived" : "Next ›";
  [...$("steps").children].forEach((li, k) => (k === i ? li.setAttribute("aria-current", "step") : li.removeAttribute("aria-current")));

  const switchingFloor = ins.b !== S.b || ins.f !== S.f || !map?.getSource("plan");
  let pose = null;
  if (!fromLiveMove) {
    pose = routePoseAtStep(r, i, prevPdrPos);
    if (pose) {
      pdr?.syncToRouteStep({
        b: ins.b,
        f: ins.f,
        x: pose.x,
        y: pose.y,
        headingDeg: pose.headingDeg,
        trail: pose.trail,
      });
    }
  }

  if (switchingFloor) {
    stopPuckGlide();
    S.b = ins.b; S.f = ins.f;
    showFloor(ins.b, ins.f);
  } else {
    draw();
    if (!fromLiveMove && pose?.glidePath && pose.glidePath.length >= 2) {
      startPuckGlide(S.buildings[ins.b], ins.b, ins.f, pose.glidePath, pose.headingDeg);
    }
  }

  if (!fromLiveMove) {
    // frame the whole walk on this Floor so floating controls never cover route/start/dest
    const pkg = S.buildings[ins.b], legs = r.legs.filter((l) => l.b === ins.b && l.f === ins.f);
    const near = (l) => Math.min(...l.points.map((p) => Math.hypot(p[0] - ins.at[0], p[1] - ins.at[1])));
    const leg = legs.sort((a, b) => near(a) - near(b))[0];
    if (leg) {
      const pts = leg.points.map((p) => toGeo(pkg, p[0], p[1]));
      const isMob = window.innerWidth < 800;
      map.fitBounds(pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0])),
        { bearing: pkg.geo.bearing, padding: { top: isMob ? 230 : 200, bottom: isMob ? 95 : 80, left: 48, right: 64 }, maxZoom: 20.5, duration: calm ? 0 : 600 });
    }
  }
  if (focus) $("signtext").focus();
}

function endRoute({ focusTo = false, fromPopstate = false } = {}) {
  S.route = null; S.step = 0;
  if (!fromPopstate && S.routePushed) {
    S.routePushed = false;
    history.back();
  } else {
    S.routePushed = false;
  }
  show("building");
  showFloor(S.start?.b || S.b, S.start?.f || S.f, true);
  draw();
  if (focusTo) {
    expandRouteBox(true);
    $("to").focus();
  }
  trackFeedbackTrigger("end");
}

// --- Test Session: rating at the end of a Route ---
function openRating() {
  trackFeedbackTrigger("rate");
  if (S.routePushed && typeof history !== "undefined" && history.replaceState) {
    S.routePushed = false;
    history.replaceState(null, "");
  }
  $("rateform").reset(); $("rateform").hidden = false; $("ratethanks").hidden = true; $("ratemsg").textContent = "";
  show("rate");
  $("ratetitle").focus();
}
async function sendRating(ev) {
  ev.preventDefault();
  const rating = +new FormData($("rateform")).get("rating");
  if (!rating) return ($("ratemsg").textContent = "Choose a number of stars first.");
  try {
    if (!S.test.id) throw new Error("no session");
    const res = await fetch(`/api/sessions/${S.test.id}/finish`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rating, comment: $("ratecomment").value }) });
    if (!res.ok) throw new Error(res.status);
  } catch {
    return ($("ratemsg").textContent = "We could not send your rating. Check your connection and try again.");
  }
  S.test.id = null;
  $("rateform").hidden = true; $("ratethanks").hidden = false;
  $("rateagain").focus();
}

// --- Chat ---
function say(text, asked) {
  S.chat.push({ role: "assistant", text, asked });
  renderChat();
}
function renderChat() {
  $("log").replaceChildren(...S.chat.map((m) => Object.assign(document.createElement("li"), { className: m.role, textContent: m.text })));
  $("log").lastElementChild?.scrollIntoView({ block: "nearest" });
}
async function openChat() {
  S.chatFrom = _currentView === "start" ? "start" : (S.b ? "building" : "campus");
  show("chat");
  for (const p of S.index.filter((p) => p.routable)) await load(p.code);
  if (!S.chat.length) say("Tell me where you are and where you want to go. For example: “I'm at 2416 and I need room 5338.”");
  $("chatinput").focus();
}
// every Room with this number, the open Building first
function roomsNamed(n, code) {
  const all = Object.values(S.buildings).filter((b) => b.routable && (!code || b.code === code));
  return all.map((b) => findRoom(b, n)).filter(Boolean).sort((a, b) => (b.b === S.b) - (a.b === S.b));
}
async function sendChat(ev) {
  ev.preventDefault();
  const text = $("chatinput").value.trim();
  if (!text) return;
  $("chatinput").value = "";
  S.chat.push({ role: "user", text });
  renderChat();
  const codes = Object.keys(S.buildings);
  const r = await interpret(S.chat, codes);
  trackFeedbackTrigger("ai");
  if (r.outOfScope) return say(r.reply || "I can only help you find your way inside University of Waterloo buildings. Where on campus do you want to go?");
  const pick = (n, code, slot) => {
    if (!n) return null;
    const hits = roomsNamed(n, code);
    if (!hits.length) { say(`I can't find room ${n}${code ? " in " + code : ""}. Can you check the number on the door sign?`, slot); return false; }
    if (hits.length > 1 && !code && hits[0].b !== S.b) { say(`Room ${n} exists in ${hits.map((h) => h.b).join(" and ")}. Which building do you mean?`, slot); return false; }
    return hits[0];
  };
  const start = pick(r.start, r.startBuilding, "start");
  if (start === false) return;
  const dest = r.nearest ? { nearest: r.nearest, type: r.washroomType || undefined } : pick(r.dest, r.destBuilding, "dest");
  if (dest === false) return;
  if (!start) return say(dest ? "Where are you now? Tell me a room number you can see nearby." : (r.reply || "Where are you now, and where do you want to go? Room numbers work best."), "start");
  if (!dest) return say("Where do you want to go? Give me a room number, or ask for the nearest washroom, elevator or exit.", "dest");
  await openBuilding(start.b, { skipStartMenu: true });
  const stepFree = r.stepFree ?? $("stepfree").checked;
  $("stepfree").checked = stepFree;
  $("from").value = start.label.replace("Room ", ""); $("to").value = dest.nearest ? "" : dest.label.replace("Room ", "");
  syncStartPillText();
  setNearest(dest.nearest || null, dest.type || "");
  const route = await startRoute(start, dest, stepFree);
  if (!route.ok) { show("chat"); return say(route.reason); }
  S.chat.push({ role: "assistant", text: `From ${start.label} to ${route.dest.label}${stepFree ? ", step-free" : ""}. I've put the steps on screen.` });
}


// --- Unified Top Search & Start/Destination Route Box ---
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");

const CATEGORIES = {
  washrooms: {
    key: "washrooms",
    label: "Washrooms",
    bg: "#E6F4EA",
    iconColor: "#1E8E3E",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3a2 2 0 100 4 2 2 0 000-4zM17 3a2 2 0 100 4 2 2 0 000-4zM5 21v-7a2 2 0 012-2h0a2 2 0 012 2v7M15 21v-7a2 2 0 012-2h0a2 2 0 012 2v7M4 11h6M14 11h6" fill="none" stroke="#1E8E3E" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    hasData: (pkg) => pkg.floors.some((fl) => (fl.rooms || []).some((r) => r.kind === "washroom")),
    action: () => {
      if ($("qf-main-explore")) $("qf-main-explore").hidden = true;
      if ($("qf-washroom-picker")) $("qf-washroom-picker").hidden = false;
    },
  },
  lecture: {
    key: "lecture",
    label: "Rooms",
    bg: "#E8F0FE",
    iconColor: "#1A73E8",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 7l10-4 10 4-10 4L2 7z" fill="none" stroke="#1A73E8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 10.5v5c0 2 2.7 3.5 6 3.5s6-1.5 6-3.5v-5M22 7v8" fill="none" stroke="#1A73E8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    hasData: (pkg) => pkg.floors.some((fl) => (fl.rooms || []).some((r) => r.kind === "room")),
    action: () => {
      setNearest(null);
      $("to").value = "1";
      onSearchInput();
      $("to").focus();
    },
  },
  entrances: {
    key: "entrances",
    label: "Entrances",
    bg: "#E4F7FB",
    iconColor: "#007B83",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" fill="none" stroke="#007B83" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    hasData: (pkg) => (pkg.entrances && pkg.entrances.length > 0),
    action: () => {
      setNearest("exit");
      closeSearch();
      expandRouteBox(false);
      if ($("from").value.trim()) submitRoute();
      else openStartSheet({ pendingRoute: true });
    },
  },
  food: {
    key: "food",
    label: "Food & study",
    bg: "#FEF7E0",
    iconColor: "#B06000",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8h1a3 3 0 013 3v0a3 3 0 01-3 3h-1M2 8h16v7a4 4 0 01-4 4H6a4 4 0 01-4-4V8zM6 2v3M10 2v3M14 2v3" fill="none" stroke="#B06000" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    hasData: (pkg) => pkg.floors.some((fl) => (fl.rooms || []).some((r) => /food|study|cafe|lounge|tim/i.test(r.label || ""))),
    action: () => {
      setNearest(null);
      $("to").value = "Food";
      onSearchInput();
      $("to").focus();
    },
  },
  elevators: {
    key: "elevators",
    label: "Elevators",
    bg: "#F1F3F4",
    iconColor: "#5F6368",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="3" fill="none" stroke="#5F6368" stroke-width="2.2"/><path d="M12 3v18M8 10l2-2.5 2 2.5M12 16.5l2 2.5 2-2.5" fill="none" stroke="#5F6368" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    hasData: (pkg) => pkg.floors.some((fl) => (fl.rooms || []).some((r) => r.kind === "elevator")),
    action: () => {
      setNearest("elevator");
      closeSearch();
      expandRouteBox(false);
      if ($("from").value.trim()) submitRoute();
      else openStartSheet({ pendingRoute: true });
    },
  },
  stairs: {
    key: "stairs",
    label: "Stairs",
    bg: "#FCE8E6",
    iconColor: "#C5221F",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19h4v-4h4v-4h4V7h4" fill="none" stroke="#C5221F" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    hasData: (pkg) => (pkg.entrances && pkg.entrances.length > 0) || pkg.floors.some((fl) => (fl.rooms || []).some((r) => r.kind === "stair")),
    action: () => {
      setNearest("exit");
      closeSearch();
      expandRouteBox(false);
      if ($("from").value.trim()) submitRoute();
      else openStartSheet({ pendingRoute: true });
    },
  },
  offices: {
    key: "offices",
    label: "Prof offices",
    bg: "#F3E8FD",
    iconColor: "#8430CE",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="3" fill="none" stroke="#8430CE" stroke-width="2.2"/><path d="M8 7V5a2 2 0 012-2h4a2 2 0 012 2v2M3 13h18M12 11v4" fill="none" stroke="#8430CE" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    hasData: (pkg) => pkg.floors.some((fl) => (fl.rooms || []).some((r) => /prof|office|faculty/i.test(r.label || ""))),
    action: () => {
      setNearest(null);
      $("to").value = "Office";
      onSearchInput();
      $("to").focus();
    },
  },
};

function expandRouteBox(showDropdown = true) {
  const pkg = S.b ? S.buildings[S.b] : null;
  if (!pkg || !pkg.routable) return;
  $("searchwrap")?.classList.add("is-expanded");
  if ($("origin-row")) $("origin-row").hidden = false;
  if ($("route-extras")) $("route-extras").hidden = false;

  const fromEl = $("from");
  if (fromEl && !fromEl.readOnly && !fromEl.value.trim() && S.start && S.start.b === S.b) {
    const fl = floorOf(pkg, S.start.f);
    fromEl.value = S.start.label?.startsWith("Room ")
      ? S.start.label.replace(/^Room\s+/i, "")
      : `${S.start.source === "gps" ? "GPS" : "Pin"} · ${fl?.name || "Floor " + S.start.f}`;
  }
  syncStartPillText();
  if (showDropdown) openSearch();
}

function collapseRouteBox() {
  $("searchwrap")?.classList.remove("is-expanded");
  if ($("origin-row")) $("origin-row").hidden = true;
  if ($("route-extras")) $("route-extras").hidden = true;
  if ($("from-suggestions")) $("from-suggestions").hidden = true;
  if (S.pin) setPin(false);
  closeSearch();
}

function openSearch() {
  if (!S.b || !S.buildings[S.b]) return;
  closeStartSheet();
  $("searchbox").classList.add("is-focused");
  $("searchpanel").hidden = false;
  if ($("to").value.trim()) onSearchInput();
  else renderQuickFinds();
}

function closeSearch() {
  $("searchbox")?.classList.remove("is-focused");
  if ($("searchpanel")) $("searchpanel").hidden = true;
}

function makeQuickFindTiles(pkg) {
  return Object.values(CATEGORIES)
    .filter((cat) => cat.hasData(pkg))
    .map((cat) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "qf-tile";
      btn.style.backgroundColor = cat.bg;
      btn.style.color = cat.iconColor;
      btn.innerHTML = `<span class="qf-icon">${cat.icon}</span><span class="qf-name">${cat.label}</span>`;
      btn.onclick = () => cat.action();
      return btn;
    });
}

const RECENT_KEY = "wayin.recentSearches";
function loadRecentSearches(bldg) {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((x) => !bldg || x.bldg === bldg).slice(0, 5) : [];
  } catch { return []; }
}
function saveRecentSearch(item) {
  try {
    const prev = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    const next = [{ ...item, bldg: S.b }, ...(Array.isArray(prev) ? prev : []).filter((x) => !(x.bldg === S.b && x.title === item.title))].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {}
}

function renderQuickFinds() {
  const pkg = S.buildings[S.b];
  if (!pkg) return;
  $("quickfinds").hidden = false;
  $("suggestions").hidden = true;
  if ($("qf-washroom-picker")) $("qf-washroom-picker").hidden = true;
  if ($("qf-main-explore")) $("qf-main-explore").hidden = false;
  $("qf-grid").replaceChildren(...makeQuickFindTiles(pkg));
  const recents = loadRecentSearches(S.b);
  const rw = $("recent-wrap"), rl = $("recent-list");
  if (rw && rl) {
    rw.hidden = !recents.length;
    rl.replaceChildren(...recents.map((item) => {
      const li = document.createElement("li");
      const btn = Object.assign(document.createElement("button"), { type: "button", className: "recent-chip", textContent: item.title });
      btn.onclick = () => selectSuggestion(item);
      li.appendChild(btn);
      return li;
    }));
  }
}

function getSuggestions(pkg, query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const results = [];

  const distNote = (flId, rx, ry) => {
    if (!S.start || S.start.b !== pkg.code || String(S.start.f) !== String(flId) || !Number.isFinite(rx) || !Number.isFinite(ry)) return "";
    const m = Math.max(5, Math.round((Math.hypot(rx - S.start.x, ry - S.start.y) * (pkg.geo?.metresPerPt || 0.1)) / 5) * 5);
    return ` · ~${m} m`;
  };

  // Dedicated Female / Male / All-gender nearest bathroom options when searching bathroom/washroom/gender
  const hasWashrooms = pkg.floors.some((fl) => (fl.rooms || []).some((r) => r.kind === "washroom"));
  if (hasWashrooms) {
    const genericWc = ["washroom", "washrooms", "bathroom", "bathrooms", "restroom", "restrooms", "toilet", "toilets", "wc"].some((w) => w.includes(q) || q.includes(w));
    const askFemale = /\b(female|wom[ae]n'?s?|ladies)\b/.test(q) || "female".startsWith(q) || "women".startsWith(q);
    const askMale = (!askFemale && /\b(male|men'?s?|gents)\b/.test(q)) || (!askFemale && ("male".startsWith(q) || "men".startsWith(q)));
    const askNeutral = /\b(all[- ]?gender|gender[- ]?neutral|unisex|single[- ]?use)\b/.test(q) || "all-gender".startsWith(q);

    if (genericWc || askFemale) {
      results.push({
        kind: "nearest_washroom",
        wcType: "W",
        title: "Nearest Female (Women's) Washroom",
        subtitle: `${pkg.code} · Closest women's bathroom`,
        category: "washrooms",
        exact: true,
        prefix: true,
      });
    }
    if (genericWc || askMale) {
      results.push({
        kind: "nearest_washroom",
        wcType: "M",
        title: "Nearest Male (Men's) Washroom",
        subtitle: `${pkg.code} · Closest men's bathroom`,
        category: "washrooms",
        exact: true,
        prefix: true,
      });
    }
    if (genericWc || askNeutral) {
      results.push({
        kind: "nearest_washroom",
        wcType: "N",
        title: "Nearest All-gender Washroom",
        subtitle: `${pkg.code} · Closest all-gender / single-use bathroom`,
        category: "washrooms",
        exact: true,
        prefix: true,
      });
    }
  }

  for (const fl of pkg.floors) {
    const floorLabel = fl.name || `Floor ${fl.id}`;
    for (const r of fl.rooms || []) {
      if (r.kind === "room") {
        const num = (r.n || "").toLowerCase();
        const lbl = (r.label || "").toLowerCase();
        if (num.includes(q) || lbl.includes(q)) {
          results.push({
            kind: "room",
            title: r.n,
            subtitle: `${pkg.code} · ${floorLabel}${distNote(fl.id, r.x, r.y)}`,
            roomNumber: r.n,
            floorId: fl.id,
            category: "lecture",
            exact: num === q,
            prefix: num.startsWith(q),
          });
        }
      } else if (r.kind === "washroom") {
        const prettyTitle = r.n === "W" ? "Female (Women's) washroom"
          : r.n === "M" ? "Male (Men's) washroom"
          : (r.n === "A" || r.n === "S") ? "All-gender washroom"
          : (r.label || "Washroom");
        const lbl = prettyTitle.toLowerCase();
        const code = (r.n || "").toLowerCase();
        if (
          "washroom".includes(q) ||
          "bathroom".includes(q) ||
          "restroom".includes(q) ||
          "toilet".includes(q) ||
          lbl.includes(q) ||
          code === q
        ) {
          results.push({
            kind: "washroom",
            title: prettyTitle,
            subtitle: `Washroom · ${floorLabel}`,
            n: r.n,
            floorId: fl.id,
            category: "washrooms",
            exact: lbl === q || code === q,
            prefix: lbl.startsWith(q),
          });
        }
      } else if (r.kind === "elevator") {
        const lbl = (r.label || "Elevator").toLowerCase();
        if ("elevator".includes(q) || "lift".includes(q) || lbl.includes(q)) {
          results.push({
            kind: "elevator",
            title: r.label || "Elevator",
            subtitle: `Elevator · ${floorLabel}`,
            floorId: fl.id,
            category: "elevators",
            exact: lbl === q || q === "lift",
            prefix: lbl.startsWith(q),
          });
        }
      } else if (r.kind === "stair") {
        if ("stair".includes(q) || "stairs".includes(q) || (r.n && r.n.toLowerCase().includes(q))) {
          results.push({
            kind: "stair",
            title: `Stairs (${r.n || "Stairs"})`,
            subtitle: `Stairs · ${floorLabel}`,
            floorId: fl.id,
            category: "stairs",
            exact: q === "stair" || q === "stairs",
            prefix: true,
          });
        }
      }
    }
  }

  for (const e of pkg.entrances || []) {
    const name = (e.name || "Entrance").toLowerCase();
    if ("exit".includes(q) || "entrance".includes(q) || name.includes(q)) {
      results.push({
        kind: "exit",
        title: cap(e.name || "Entrance"),
        subtitle: `Exit · Floor ${e.f}`,
        floorId: e.f,
        category: "stairs",
        exact: name === q,
        prefix: name.startsWith(q),
      });
    }
  }

  const seen = new Set();
  const deduped = results.filter((item) => {
    const k = `${item.title}|${item.subtitle}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  deduped.sort((a, b) => {
    if (a.exact !== b.exact) return b.exact ? 1 : -1;
    if (a.prefix !== b.prefix) return b.prefix ? 1 : -1;
    return a.title.localeCompare(b.title, undefined, { numeric: true });
  });

  return deduped.slice(0, 15);
}

function onSearchInput() {
  const q = $("to").value.trim();
  $("searchclear").hidden = !q && !S.nearest;
  if (!q) {
    renderQuickFinds();
    return;
  }
  const pkg = S.buildings[S.b];
  if (!pkg) return;
  $("quickfinds").hidden = true;
  $("suggestions").hidden = false;
  let items = getSuggestions(pkg, q);
  if (items.length < 10) {
    for (const b of Object.values(S.buildings)) {
      if (b.code === pkg.code || !b.routable) continue;
      const extra = getSuggestions(b, q).map((item) => ({
        ...item,
        title: item.roomNumber ? `${b.code} ${item.roomNumber}` : item.title,
        roomNumber: item.roomNumber ? `${b.code} ${item.roomNumber}` : item.title,
      }));
      items = items.concat(extra);
      if (items.length >= 15) break;
    }
  }
  if (!items.length) {
    $("sug-list").replaceChildren(
      Object.assign(document.createElement("li"), {
        className: "sug-empty",
        textContent: `No matches found for “${q}”`,
      })
    );
    return;
  }
  $("sug-list").replaceChildren(
    ...items.slice(0, 15).map((item) => {
      const li = document.createElement("li");
      li.className = "sug-row";
      li.tabIndex = 0;
      const cat = CATEGORIES[item.category] || CATEGORIES.lecture;
      li.innerHTML = `
        <div class="sug-icon-tile" style="background:${cat.bg}; color:${cat.iconColor}">${cat.icon}</div>
        <div class="sug-text">
          <div class="sug-title">${item.title}</div>
          <div class="sug-subtitle">${item.subtitle}</div>
        </div>
      `;
      li.onclick = () => selectSuggestion(item);
      li.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectSuggestion(item);
        }
      };
      return li;
    })
  );
}

function selectSuggestion(item) {
  saveRecentSearch(item);
  closeSearch();
  expandRouteBox(false);
  const canAutoGo = Boolean($("from").value.trim());
  const nextStep = () => {
    if (canAutoGo) submitRoute();
    else openStartSheet({ pendingRoute: true });
  };
  if (item.kind === "room") {
    setNearest(null);
    $("to").value = item.roomNumber;
    $("searchclear").hidden = false;
    showFloor(S.b, item.floorId);
    nextStep();
  } else if (item.kind === "nearest_washroom") {
    setNearest("washroom", item.wcType || "");
    nextStep();
  } else if (item.kind === "washroom") {
    const wcType = item.n === "M" ? "M" : item.n === "W" ? "W" : (item.n === "A" || item.n === "S") ? "N" : "";
    setNearest("washroom", wcType);
    showFloor(S.b, item.floorId);
    nextStep();
  } else if (item.kind === "elevator") {
    setNearest("elevator");
    showFloor(S.b, item.floorId);
    nextStep();
  } else if (item.kind === "exit" || item.kind === "stair") {
    setNearest("exit");
    showFloor(S.b, item.floorId);
    nextStep();
  }
}

// --- Waze-style Live Issue Reporting, 2-Hour Expiry & Crowd Verification ---
const REPORT_TTL_MS = 2 * 3600 * 1000; // 2 hours
const REPORTS_CACHE_KEY = "wayin.liveReports";
const VOTED_CACHE_KEY = "wayin.votedReports";

try {
  const savedVotes = JSON.parse(localStorage.getItem(VOTED_CACHE_KEY) || "[]");
  if (Array.isArray(savedVotes)) savedVotes.forEach((id) => S.votedReports.add(id));
  const savedReports = JSON.parse(localStorage.getItem(REPORTS_CACHE_KEY) || "[]");
  if (Array.isArray(savedReports)) S.reports = savedReports;
} catch {}

function persistReportsCache() {
  try {
    localStorage.setItem(REPORTS_CACHE_KEY, JSON.stringify(S.reports.slice(0, 60)));
    localStorage.setItem(VOTED_CACHE_KEY, JSON.stringify([...S.votedReports].slice(-100)));
  } catch {}
}

function isReportActive(r, nowMs = Date.now()) {
  if (!r || r.resolved || !r.building_id) return false;
  if (!Number.isFinite(Number(r.coord_x)) || !Number.isFinite(Number(r.coord_y))) return false;
  const createdMs = Date.parse(r.created_at || "");
  if (Number.isFinite(createdMs) && nowMs - createdMs >= REPORT_TTL_MS) return false;
  const expiresMs = Date.parse(r.expires_at || "");
  if (Number.isFinite(expiresMs) && nowMs >= expiresMs) return false;
  return true;
}

function getActiveReports() {
  const nowMs = Date.now();
  const active = S.reports.filter((r) => isReportActive(r, nowMs));
  if (active.length !== S.reports.length) {
    S.reports = active;
    persistReportsCache();
  }
  return active;
}

function mergeLiveReport(rep) {
  if (!isReportActive(rep)) return;
  const idx = S.reports.findIndex((r) => r.report_id === rep.report_id);
  if (idx >= 0) S.reports[idx] = { ...S.reports[idx], ...rep };
  else S.reports.unshift(rep);
  persistReportsCache();
}

async function fetchReports(buildingCode = "") {
  try {
    const qs = buildingCode ? `?building=${encodeURIComponent(buildingCode)}` : "";
    const res = await fetch(`/api/reports${qs}`);
    if (!res.ok) return;
    const data = await res.json();
    if (!Array.isArray(data?.reports)) return;
    const serverIds = new Set(data.reports.map((r) => r.report_id));
    // Keep active reports for other buildings + merge fresh server list for this building
    const keptOther = buildingCode
      ? getActiveReports().filter((r) => r.building_id !== buildingCode && !serverIds.has(r.report_id))
      : [];
    S.reports = [...data.reports.filter((r) => isReportActive(r)), ...keptOther];
    persistReportsCache();
    draw();
  } catch {}
}

async function recalcActiveRouteForHazards() {
  if (!S.route || !S.start || !S.lastDestSpec) return;
  await startRoute(S.start, S.lastDestSpec, $("stepfree")?.checked || false, { silentRecalc: true });
}

function formatReportAgeAndExpiry(rep) {
  const now = Date.now();
  const createdMs = Date.parse(rep.created_at || "") || now;
  const ageMin = Math.max(0, Math.round((now - createdMs) / 60000));
  const ageStr = ageMin < 1 ? "Just now" : ageMin < 60 ? `${ageMin}m ago` : `${Math.floor(ageMin / 60)}h ${ageMin % 60}m ago`;
  const confirms = Number(rep.confirmations || 0);
  const loc = (rep.room_id || "").trim();
  return `${loc ? `${loc} · ` : ""}Reported ${ageStr}${confirms > 0 ? ` · 👍 ${confirms}` : ""}`;
}

function openWazeCard(reportId) {
  const rep = getActiveReports().find((r) => r.report_id === reportId);
  const card = $("waze-card");
  if (!rep || !card) return;
  S.activeWazeId = reportId;
  const meta = REPORT_CATEGORY_META[rep.category] || {
    label: "Reported issue",
    bg: "#FEF7E0",
    color: "#B06000",
    icon: "M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z",
  };
  const badge = $("waze-badge");
  if (badge) {
    badge.style.background = meta.bg;
    badge.style.color = meta.color;
    badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${meta.icon}"/></svg>`;
  }
  $("waze-title").textContent = meta.label;
  $("waze-sub").textContent = formatReportAgeAndExpiry(rep);
  const descEl = $("waze-desc");
  if (descEl) {
    const d = (rep.description || "").trim();
    descEl.textContent = d;
    descEl.hidden = !d;
  }
  const verifyRow = $("waze-verify-row");
  if (verifyRow) {
    const alreadyVoted = S.votedReports.has(reportId);
    $("waze-yes").disabled = alreadyVoted;
    $("waze-no").disabled = alreadyVoted;
    verifyRow.querySelector(".waze-prompt").textContent = alreadyVoted ? "Thanks for verifying!" : "Still there?";
  }
  card.hidden = false;
}

function closeWazeCard() {
  S.activeWazeId = null;
  if ($("waze-card")) $("waze-card").hidden = true;
}

async function voteWazeReport(vote) {
  const id = S.activeWazeId;
  if (!id || S.votedReports.has(id)) return;
  S.votedReports.add(id);
  const idx = S.reports.findIndex((r) => r.report_id === id);
  if (idx >= 0) {
    if (vote === "still_there") {
      S.reports[idx].confirmations = Number(S.reports[idx].confirmations || 0) + 1;
    } else {
      S.reports[idx].dismissals = Number(S.reports[idx].dismissals || 0) + 1;
      if (S.reports[idx].dismissals >= Math.max(1, Number(S.reports[idx].confirmations || 0))) {
        S.reports[idx].resolved = true;
      }
    }
    persistReportsCache();
  }
  try {
    let voterId = "";
    try {
      voterId = sessionStorage.getItem("wayin.voterId") || "";
      if (!voterId) {
        voterId = (crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
        sessionStorage.setItem("wayin.voterId", voterId);
      }
    } catch {}
    const res = await fetch(`/api/reports/${encodeURIComponent(id)}/vote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vote, voter_id: voterId }),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.resolved) {
        S.reports = S.reports.filter((r) => r.report_id !== id);
        persistReportsCache();
      } else if (data.report) {
        mergeLiveReport(data.report);
      }
    }
  } catch {}

  if (vote === "not_there" || !getActiveReports().some((r) => r.report_id === id)) {
    closeWazeCard();
    draw();
    await recalcActiveRouteForHazards();
  } else {
    openWazeCard(id);
    setTimeout(() => {
      if (S.activeWazeId === id) closeWazeCard();
    }, 1200);
  }
}

if ($("waze-close")) $("waze-close").onclick = closeWazeCard;
if ($("waze-yes")) $("waze-yes").onclick = () => voteWazeReport("still_there");
if ($("waze-no")) $("waze-no").onclick = () => voteWazeReport("not_there");

// Automatically expire reports older than 2 hours & sync live status every 30s
setInterval(() => {
  const before = S.reports.length;
  const active = getActiveReports();
  if (S.activeWazeId && !active.some((r) => r.report_id === S.activeWazeId)) {
    closeWazeCard();
  }
  if (active.length !== before) {
    draw();
    recalcActiveRouteForHazards();
  }
  if (S.b) fetchReports(S.b);
}, 30000);

// --- Bottom Pop-up Start Location Menu (Tap map | Use GPS + floor number | Chat) ---
let _startGpsFloor = null;

function renderStartGpsFloors(selectedFloorId) {
  const pkg = S.b ? S.buildings[S.b] : null;
  const host = $("start-gps-floors");
  const goBtn = $("start-gps-go");
  if (!pkg || !host) return;
  const chosen = String(selectedFloorId ?? _startGpsFloor ?? S.f ?? "1");
  _startGpsFloor = chosen;
  host.replaceChildren(...pkg.floors.map((fl) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "start-floor-pill";
    btn.textContent = fl.id;
    btn.disabled = Boolean(fl.missing);
    btn.setAttribute("aria-label", fl.name || `Floor ${fl.id}`);
    btn.setAttribute("aria-pressed", String(String(fl.id) === chosen));
    btn.onclick = () => {
      _startGpsFloor = String(fl.id);
      S.f = String(fl.id);
      loadFloorGrid(pkg, fl.id).catch(() => {});
      renderStartGpsFloors(fl.id);
    };
    return btn;
  }));
  if (goBtn) {
    const fl = floorOf(pkg, chosen);
    goBtn.textContent = `Use GPS on ${fl?.name || "Floor " + chosen}`;
  }
}

function setStartGpsDrawerOpen(open) {
  const wrap = $("start-opt-gps-wrap"), drawer = $("start-gps-drawer"), btn = $("start-opt-gps"), msg = $("start-gps-msg");
  if (!wrap || !drawer || !btn) return;
  wrap.classList.toggle("is-open", open);
  drawer.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  if (msg) { msg.hidden = true; msg.textContent = ""; msg.classList.remove("is-err"); }
  if (open) renderStartGpsFloors(S.f);
}

function requestGpsFix({ timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(new Error("unavailable"));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(pos),
      () => {
        // Fallback to network / cached geolocation (fixes false code=1 errors on macOS/iOS when high-accuracy Wi-Fi scan fails)
        navigator.geolocation.getCurrentPosition(
          (pos2) => resolve(pos2),
          (err2) => reject(err2),
          { enableHighAccuracy: false, maximumAge: 120000, timeout: timeoutMs }
        );
      },
      { enableHighAccuracy: true, maximumAge: 15000, timeout: Math.min(5500, timeoutMs) }
    );
  });
}

function enterMapFromStart({ fit = true } = {}) {
  if (!S.b) return;
  const pkg = S.buildings[S.b];
  const open = pkg?.floors.filter((f) => !f.missing) || [];
  const targetId = S.f || (open.find((f) => f.id === "1") || open[0])?.id || "1";
  $("changebldg").hidden = false;
  collapseRouteBox();
  syncStartPillText();
  show("building");
  showFloor(S.b, targetId, fit, 0);
  pdr?.autoStartSilent();
}

function selectStartRoomFromSheet(roomDisplay) {
  const pkg = S.b ? S.buildings[S.b] : null;
  if (!pkg) return false;
  const found = resolveRoom(roomDisplay);
  if (!found) return false;
  S.start = found;
  S.f = String(found.f);
  pdr?.seedPosition(found);
  if ($("from") && !$("from").readOnly) $("from").value = roomDisplay;
  $("rmsg").textContent = "";
  syncStartPillText();
  if (found.b !== S.b) {
    openBuilding(found.b, { floorId: found.f, skipStartMenu: true }).then(() => {
      if ($("to").value.trim() || S.nearest) submitRoute();
    });
    return true;
  }
  if ($("to").value.trim() || S.nearest) {
    submitRoute();
  } else {
    enterMapFromStart({ fit: true });
  }
  return true;
}

function renderStartRoomMatches(rawQuery) {
  const list = $("start-room-list");
  const pkg = S.b ? S.buildings[S.b] : null;
  if (!list || !pkg) return;
  const q = (rawQuery || "").trim().toLowerCase();
  if (!q) {
    list.hidden = true;
    list.replaceChildren();
    return;
  }
  const matches = [];
  const collectFrom = (bPkg, prefixCode = false) => {
    for (const fl of bPkg.floors) {
      const flName = fl.name || `Floor ${fl.id}`;
      for (const r of fl.rooms || []) {
        if (r.kind !== "room") continue;
        const nLower = (r.n || "").toLowerCase();
        const fullCode = `${bPkg.code.toLowerCase()} ${nLower}`;
        if (nLower.includes(q) || fullCode.includes(q)) {
          const display = prefixCode ? `${bPkg.code} ${r.n}` : r.n;
          matches.push({
            display,
            sub: `${bPkg.code} · ${flName}`,
            exact: nLower === q || fullCode === q,
            prefix: nLower.startsWith(q) || fullCode.startsWith(q),
          });
        }
      }
    }
  };
  collectFrom(pkg, false);
  if (matches.length < 8) {
    for (const b of Object.values(S.buildings)) {
      if (b.code === pkg.code || !b.routable) continue;
      collectFrom(b, true);
    }
  }
  matches.sort((a, b) => {
    if (a.exact !== b.exact) return b.exact ? 1 : -1;
    if (a.prefix !== b.prefix) return b.prefix ? 1 : -1;
    return a.display.localeCompare(b.display, undefined, { numeric: true });
  });
  const top = matches.slice(0, 8);
  if (!top.length) {
    list.hidden = true;
    list.replaceChildren();
    return;
  }
  list.replaceChildren(...top.map((m) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "start-room-item";
    btn.innerHTML = `<span>Room ${m.display}</span><small>${m.sub}</small>`;
    btn.onclick = () => selectStartRoomFromSheet(m.display);
    li.appendChild(btn);
    return li;
  }));
  list.hidden = false;
}

function openStartSheet({ pendingRoute = false, fromMap = true } = {}) {
  if (!isStartAnOption()) return;
  const startView = $("v-start");
  if (!startView) return;
  _startOpenedFromMap = Boolean(fromMap);
  closeSearch();
  if (S.pin) setPin(false);
  const pkg = S.b ? S.buildings[S.b] : null;
  const bldgBadge = $("start-sheet-bldg");
  if (bldgBadge && pkg) {
    const theme = getBldgTheme(pkg.code);
    bldgBadge.textContent = `${pkg.code} · ${pkg.name}`;
    bldgBadge.style.backgroundColor = theme.fill;
    bldgBadge.style.color = theme.text;
  }
  const sub = $("start-sheet-sub");
  if (sub) {
    sub.textContent = pendingRoute
      ? "Destination ready! Enter your starting room or choose an option:"
      : "Enter a room number or choose how to set your spot.";
  }
  const roomIn = $("start-room-input"), roomList = $("start-room-list");
  if (roomIn) roomIn.value = "";
  if (roomList) { roomList.hidden = true; roomList.replaceChildren(); }
  setStartGpsDrawerOpen(false);
  show("start");
}

function closeStartSheet() {
  if (_currentView === "start") {
    enterMapFromStart({ fit: true });
  }
}

async function locateStartWithGpsAndFloor(floorId) {
  const pkg = S.b ? S.buildings[S.b] : null;
  if (!pkg) return;
  const targetFloor = String(floorId || _startGpsFloor || S.f || "1");
  const msgEl = $("start-gps-msg"), goBtn = $("start-gps-go");
  const showStatus = (txt, isErr = false) => {
    if (!msgEl) return;
    msgEl.textContent = txt;
    msgEl.classList.toggle("is-err", isErr);
    msgEl.hidden = !txt;
  };
  if (typeof window !== "undefined" && !window.isSecureContext) {
    showStatus("GPS requires HTTPS on phones (use the live HTTPS link).", true);
    return;
  }
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    showStatus("GPS isn't available in this browser — tap on the map or enter a room.", true);
    return;
  }
  S.f = targetFloor;
  if (goBtn) goBtn.disabled = true;
  showStatus("Locating you…", false);

  try {
    const geoPos = await requestGpsFix({ timeoutMs: 9000 });
    if (goBtn) goBtn.disabled = false;
    const { longitude: lng, latitude: lat, accuracy } = geoPos.coords;
    const accRound = Math.max(1, Math.round(accuracy || 10));
    if (!isNearCampus(lng, lat)) {
      showStatus("Your current GPS location is outside UW campus. Tap “Tap on the map” or enter a room number.", true);
      return;
    }
    await loadFloorGrid(pkg, targetFloor).catch(() => {});
    const fl = floorOf(pkg, targetFloor);
    const [gx, gy] = toPlan(pkg, lng, lat);
    const mpp = pkg.geo?.metresPerPt || 0.1063;
    const [w, h] = fl?.page || [fl?.w || pkg.w, fl?.h || pkg.h];
    const [minX, minY] = fl?.page ? [-w / 2, -h / 2] : [0, 0];
    const outX = gx < minX ? minX - gx : gx > minX + w ? gx - (minX + w) : 0;
    const outY = gy < minY ? minY - gy : gy > minY + h ? gy - (minY + h) : 0;
    if (Math.hypot(outX, outY) * mpp > Math.max(28, Math.min(55, accRound))) {
      showStatus(`Your GPS signal is outside ${pkg.code}. Switch buildings or tap “Tap on the map”.`, true);
      return;
    }
    let spot = { x: Math.min(minX + w - 1, Math.max(minX, gx)), y: Math.min(minY + h - 1, Math.max(minY, gy)) };
    if (fl?.cells) {
      const snapped = snap(fl, spot.x, spot.y, Math.min(70, Math.max(25, Math.ceil(accRound / mpp))));
      if (!snapped) {
        showStatus(`Couldn't snap onto ${fl.name}. Try “Tap on the map” instead.`, true);
        return;
      }
      spot = snapped;
    }
    const flLabel = fl?.name || `Floor ${targetFloor}`;
    S.start = { b: S.b, f: targetFloor, x: spot.x, y: spot.y, label: `GPS on ${flLabel}`, source: "gps", accuracyM: accRound };
    $("from").value = `GPS · ${flLabel}`;
    $("rmsg").textContent = "";
    pdr?.syncFromGpsFix({ b: S.b, f: targetFloor, x: spot.x, y: spot.y, accuracyM: accRound });
    syncStartPillText();
    if ($("to").value.trim() || S.nearest) {
      submitRoute();
    } else {
      enterMapFromStart({ fit: true });
      map?.easeTo({ center: toGeo(pkg, spot.x, spot.y), duration: calm ? 0 : 450 });
    }
  } catch {
    if (goBtn) goBtn.disabled = false;
    showStatus("Couldn't pinpoint GPS indoors right now — tap “Tap on the map” or enter a room number above.", true);
  }
}

if ($("start-back")) $("start-back").onclick = () => {
  if (_startOpenedFromMap) enterMapFromStart({ fit: false });
  else backToCampus();
};
if ($("start-skip-map")) $("start-skip-map").onclick = () => enterMapFromStart({ fit: true });
if ($("start-room-input")) {
  $("start-room-input").addEventListener("input", (e) => renderStartRoomMatches(e.target.value));
  $("start-room-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const val = $("start-room-input").value.trim();
      if (!val) return;
      if (!selectStartRoomFromSheet(val)) {
        const firstBtn = $("start-room-list")?.querySelector(".start-room-item");
        if (firstBtn) firstBtn.click();
      }
    }
  });
}
if ($("start-options-btn")) $("start-options-btn").onclick = () => {
  openStartSheet({ fromMap: true });
};
if ($("start-opt-pin")) $("start-opt-pin").onclick = () => {
  enterMapFromStart({ fit: true });
  setPin(true);
};
if ($("start-opt-gps")) $("start-opt-gps").onclick = () => {
  setStartGpsDrawerOpen(Boolean($("start-gps-drawer")?.hidden));
};
if ($("start-gps-go")) $("start-gps-go").onclick = () => {
  locateStartWithGpsAndFloor(_startGpsFloor || S.f);
};
if ($("start-opt-chat")) $("start-opt-chat").onclick = () => {
  openChat();
};
if ($("qf-wc-back")) $("qf-wc-back").onclick = () => {
  if ($("qf-washroom-picker")) $("qf-washroom-picker").hidden = true;
  if ($("qf-main-explore")) $("qf-main-explore").hidden = false;
};
document.querySelectorAll(".qf-wc-btn[data-qfwc]").forEach((btn) => {
  btn.onclick = () => {
    setNearest("washroom", btn.dataset.qfwc || "");
    closeSearch();
    expandRouteBox(false);
    if ($("from").value.trim()) submitRoute();
    else openStartSheet({ pendingRoute: true, fromMap: true });
  };
});

// --- wiring ---
$("bldgchip").onclick = openBldgSheet;
$("changebldg").onclick = openBldgSheet;
if ($("bldg-sheet-close")) $("bldg-sheet-close").onclick = closeBldgSheet;
if ($("bldg-modal")) $("bldg-modal").addEventListener("click", (e) => { if (e.target === $("bldg-modal")) closeBldgSheet(); });
if ($("steps-toggle")) $("steps-toggle").onclick = () => {
  const open = $("steps").hidden;
  $("steps").hidden = !open;
  $("steps-toggle").setAttribute("aria-expanded", String(open));
};
if ($("route-collapse")) $("route-collapse").onclick = () => {
  collapseRouteBox();
};

$("to").onfocus = () => expandRouteBox(true);
$("to").oninput = () => {
  if (S.nearest) setNearest(null);
  openSearch();
  onSearchInput();
};
$("searchclear").onclick = () => {
  $("to").value = "";
  setNearest(null);
  $("searchclear").hidden = true;
  $("to").focus();
  renderQuickFinds();
};
document.addEventListener("click", (e) => {
  if (_currentView !== "building") return;
  if (!$("searchwrap")?.contains(e.target) && e.target !== $("start-options-btn")) {
    if (!$("searchpanel").hidden) closeSearch();
    if (!S.pin && !$("to").value.trim() && !S.nearest) {
      collapseRouteBox();
    }
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("waze-card")?.hidden) { closeWazeCard(); return; }
    if (_currentView === "start") {
      if (_startOpenedFromMap) enterMapFromStart({ fit: false });
      else backToCampus();
      return;
    }
    if (!$("searchpanel").hidden) { closeSearch(); return; }
  }
});

$("chatform").onsubmit = sendChat;
document.querySelectorAll(".openchat").forEach((b) => (b.onclick = openChat));
$("chatback").onclick = () => {
  show(S.chatFrom);
  if (S.chatFrom === "building") $("bname").focus();
  else if (S.chatFrom === "start") $("start-room-input")?.focus();
  else $("bsearch").focus();
};
$("bsearch").oninput = () => renderPick($("bsearch").value);
$("bform").onsubmit = (e) => { // Enter opens the first match
  e.preventDefault();
  const hits = renderPick($("bsearch").value);
  if (hits.length) openBuilding((hits.find((p) => p.routable) || hits[0]).code);
};
$("demo").onclick = async () => {
  await openBuilding("E7", { skipStartMenu: true });
  $("from").value = "2416"; $("to").value = "5338";
  syncStartPillText();
  submitRoute();
};
$("back").onclick = backToCampus;
$("pin").onclick = () => {
  closeSearch();
  setPin(!S.pin);
};
$("from").onfocus = () => {
  closeSearch();
  const val = $("from").value.trim();
  if (!val || /^(current location|(pin|gps)\s*(on|·)\s+)/i.test(val)) {
    openStartSheet({ fromMap: true });
  }
};
$("from").onclick = () => {
  const val = $("from").value.trim();
  if (!val || /^(current location|(pin|gps)\s*(on|·)\s+)/i.test(val)) {
    openStartSheet({ fromMap: true });
  }
};
$("from").oninput = () => {
  S.start = null;
  syncStartPillText();
  draw();
};
document.querySelectorAll(".chip[data-nearest]").forEach((c) => (c.onclick = () => {
  const next = S.nearest === c.dataset.nearest ? null : c.dataset.nearest;
  setNearest(next, next === "washroom" ? (S.wc || "") : "");
  closeSearch();
  // For Washroom, keep the Female / Male / All-gender / Any row open so user can pick which bathroom
  if (next && next !== "washroom") {
    if ($("from").value.trim()) submitRoute();
    else openStartSheet({ pendingRoute: true, fromMap: true });
  }
}));
document.querySelectorAll(".chip[data-wc]").forEach((c) => (c.onclick = () => {
  setNearest("washroom", c.dataset.wc);
  if ($("from").value.trim()) submitRoute();
  else openStartSheet({ pendingRoute: true, fromMap: true });
}));
$("rform").onsubmit = submitRoute;
$("prev").onclick = () => goStep(S.step - 1);
$("next").onclick = () => (S.step === S.route.instructions.length - 1 ? openRating() : goStep(S.step + 1));
$("rateform").onsubmit = sendRating;
$("rateagain").onclick = () => endRoute({ focusTo: true });
$("end-nav").onclick = () => endRoute({ focusTo: false });
$("end").onclick = () => endRoute({ focusTo: true });
addEventListener("popstate", () => {
  if (S.route) endRoute({ focusTo: false, fromPopstate: true });
});
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (S.reportPinCb) {
    const cb = S.reportPinCb;
    S.reportPinCb = null;
    S.reportPinCategory = null;
    $("pinhint").textContent = "Tap the plan where you are standing";
    $("pinhint").hidden = true;
    $("mapwrap").classList.remove("pinmode");
    cb(null);
    return;
  }
  if (S.pin) { setPin(false); return; }
  if (S.route && !document.getElementById("fb-overlay") && !document.querySelector(".sup-overlay") && !document.querySelector(".rep-overlay") && $("v-chat")?.hidden !== false) {
    endRoute({ focusTo: false });
  }
});

// --- Custom route-field autocomplete for Start ("from") input ---
function setupFieldAutocomplete(inputId, wrapId, listId, onSelect) {
  const input = $(inputId), wrap = $(wrapId), list = $(listId);
  if (!input || !wrap || !list) return;
  const close = () => { wrap.hidden = true; };
  const render = () => {
    if (input.readOnly) { close(); return; }
    const pkg = S.buildings[S.b];
    const q = input.value.trim();
    if (!pkg || !q || /^(current location|(pin|gps)\s*(on|·)\s+)/i.test(q)) { close(); return; }
    let hits = getSuggestions(pkg, q);
    if (hits.length < 6) {
      for (const b of Object.values(S.buildings)) {
        if (b.code === pkg.code || !b.routable) continue;
        const extra = getSuggestions(b, q).map((item) => ({
          ...item,
          roomNumber: item.roomNumber ? `${b.code} ${item.roomNumber}` : item.title,
          subtitle: `${b.code} · ${item.subtitle}`,
        }));
        hits = hits.concat(extra);
        if (hits.length >= 6) break;
      }
    }
    hits = hits.slice(0, 6);
    if (!hits.length) { close(); return; }
    list.replaceChildren(...hits.map((item) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sug-item";
      const cat = CATEGORIES[item.category] || CATEGORIES.lecture;
      const title = item.roomNumber || item.title;
      btn.innerHTML = `<span class="sug-icon"></span><span class="sug-text"><div class="sug-title"></div><div class="sug-sub"></div></span>`;
      const iconEl = btn.querySelector(".sug-icon");
      iconEl.style.backgroundColor = cat.bg;
      iconEl.innerHTML = cat.icon;
      btn.querySelector(".sug-title").textContent = title;
      btn.querySelector(".sug-sub").textContent = item.subtitle;
      btn.onclick = () => {
        input.value = title;
        close();
        if (onSelect) onSelect(item, title);
      };
      li.appendChild(btn);
      return li;
    }));
    wrap.hidden = false;
  };
  input.addEventListener("input", render);
  input.addEventListener("focus", () => {
    render();
    setTimeout(() => { input.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, 150);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });
  document.addEventListener("click", (e) => {
    if (!wrap.hidden && e.target !== input && !wrap.contains(e.target)) close();
  });
}

setupFieldAutocomplete("from", "from-suggestions", "from-sug-list", (_item, title) => {
  const resolved = resolveRoom(title);
  S.start = resolved || null;
  if (resolved) pdr?.seedPosition(resolved);
  closeStartSheet();
  syncStartPillText();
  draw();
  if ($("to").value.trim() || S.nearest) submitRoute();
  else $("to").focus();
});

// Keep panel visible above iOS virtual keyboard
if (window.visualViewport) {
  const adjustForKeyboard = () => {
    if (window.innerWidth >= 800) { $("panel").style.maxHeight = ""; return; }
    const vh = window.visualViewport.height;
    const kbOpen = vh < window.innerHeight * 0.82;
    $("panel").style.maxHeight = kbOpen ? `${Math.max(220, Math.round(vh * 0.65))}px` : "";
  };
  window.visualViewport.addEventListener("resize", adjustForKeyboard);
}

// --- Automatic GPS & Single Unified My Location Button ---
function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (((yi > lat) !== (yj > lat)) && (lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function distToRingMetres(lng, lat, ring) {
  if (pointInRing(lng, lat, ring)) return 0;
  const kx = 111320 * Math.cos((lat * Math.PI) / 180), ky = 110574;
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[(i + 1) % ring.length];
    const px = (lng - ax) * kx, py = (lat - ay) * ky;
    const vx = (bx - ax) * kx, vy = (by - ay) * ky;
    const len2 = vx * vx + vy * vy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, (px * vx + py * vy) / len2)) : 0;
    const d = Math.hypot(px - t * vx, py - t * vy);
    if (d < best) best = d;
  }
  return best;
}

function findNearestCampusBuilding(lng, lat, maxMetres = 24) {
  const feats = S.campusFeatures || [];
  let best = null;
  for (const f of feats) {
    const ring = f.geometry?.coordinates?.[0];
    if (!ring || !ring.length) continue;
    const d = distToRingMetres(lng, lat, ring);
    if (d > maxMetres) continue;
    const score = d - (f.properties?.routable ? 3 : 0);
    if (!best || score < best.score) {
      best = { code: f.properties.code, name: f.properties.name, routable: f.properties.routable, distM: d, score };
    }
  }
  return best;
}

function isNearCampus(lng, lat) {
  const [[minLng, minLat], [maxLng, maxLat]] = CAMPUS_BOUNDS;
  return lng >= minLng - 0.004 && lng <= maxLng + 0.004 && lat >= minLat - 0.004 && lat <= maxLat + 0.004;
}

// Silently use GPS on launch when available — never shows permission/error messages
async function autoLocateCampusSilent() {
  if (typeof window === "undefined" || !window.isSecureContext) return;
  if (typeof navigator === "undefined" || !navigator.geolocation) return;
  try {
    const geoPos = await requestGpsFix({ timeoutMs: 7000 });
    const { longitude: lng, latitude: lat, accuracy } = geoPos.coords;
    const accRound = Math.max(1, Math.round(accuracy || 10));
    if (!isNearCampus(lng, lat)) return;
    S.campusGps = { lng, lat, accuracy: accRound };
    if (!S.b && !$("bsearch")?.value?.trim()) {
      const hit = findNearestCampusBuilding(lng, lat, Math.min(18, Math.max(8, accRound)));
      if (hit && hit.distM <= 6) {
        await openBuilding(hit.code);
        return;
      }
      drawPdr();
    }
  } catch {
    // 100% silent in background
  }
}

async function locateWithGps({ silent = false } = {}) {
  const reportMsg = (txt) => {
    if (silent) return;
    const target = S.b ? $("rmsg") : $("bmsg");
    if (target) target.textContent = txt;
  };
  if (typeof window !== "undefined" && !window.isSecureContext) {
    reportMsg("GPS requires HTTPS on phones (use the live HTTPS site).");
    return;
  }
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    reportMsg("GPS isn't available in this browser.");
    return;
  }
  const btn = $("gps-locate-btn");
  btn?.classList.add("is-locating");
  if (!silent && !S.b) reportMsg("Finding your location on campus…");

  try {
    const geoPos = await requestGpsFix({ timeoutMs: 9000 });
    btn?.classList.remove("is-locating");
    const { longitude: lng, latitude: lat, accuracy } = geoPos.coords;
    const accRound = Math.max(1, Math.round(accuracy || 10));

    if (!isNearCampus(lng, lat)) {
      reportMsg("Your current GPS location is outside UW campus. Pick a building or room instead.");
      return;
    }

    S.campusGps = { lng, lat, accuracy: accRound };
    if (!S.campusFeatures && !S.b) {
      const c = await fetch("data/campus.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (c) addCampusLayers(c);
    }

    if (!S.b) {
      const hit = findNearestCampusBuilding(lng, lat, Math.max(22, Math.min(35, accRound)));
      if (hit) {
        await openBuilding(hit.code);
      } else {
        drawPdr();
        map?.flyTo({ center: [lng, lat], zoom: 17.2, duration: calm ? 0 : 800 });
        reportMsg("Located on campus. Tap the building you are entering.");
        return;
      }
    }

    const pkg = S.buildings[S.b];
    if (!pkg) return;
    await loadFloorGrid(pkg, S.f).catch(() => {});
    const fl = floorOf(pkg, S.f);
    const [gx, gy] = toPlan(pkg, lng, lat);
    const mpp = pkg.geo?.metresPerPt || 0.1063;
    const [w, h] = fl?.page || [fl?.w || pkg.w, fl?.h || pkg.h];
    const [minX, minY] = fl?.page ? [-w / 2, -h / 2] : [0, 0];
    const outX = gx < minX ? minX - gx : gx > minX + w ? gx - (minX + w) : 0;
    const outY = gy < minY ? minY - gy : gy > minY + h ? gy - (minY + h) : 0;
    const outMetres = Math.hypot(outX, outY) * mpp;

    if (outMetres > Math.max(25, Math.min(45, accRound))) {
      return;
    }

    let spot = { x: Math.min(minX + w - 1, Math.max(minX, gx)), y: Math.min(minY + h - 1, Math.max(minY, gy)) };
    if (fl?.cells) {
      const snapped = snap(fl, spot.x, spot.y, Math.min(65, Math.max(25, Math.ceil(accRound / mpp))));
      if (!snapped) return;
      spot = snapped;
    }

    if (!S.test.qr) {
      const flLabel = fl?.name || `Floor ${S.f}`;
      S.start = { b: S.b, f: S.f, x: spot.x, y: spot.y, label: `GPS on ${flLabel}`, source: "gps", accuracyM: accRound };
      if ($("from") && !$("from").readOnly) $("from").value = `GPS · ${flLabel}`;
      syncStartPillText();
    }
    pdr?.syncFromGpsFix({ b: S.b, f: S.f, x: spot.x, y: spot.y, accuracyM: accRound });
    reportMsg("");
    draw();
    map?.easeTo({ center: toGeo(pkg, spot.x, spot.y), duration: calm ? 0 : 450 });
  } catch {
    btn?.classList.remove("is-locating");
    if (!S.b) {
      reportMsg("Couldn't pinpoint GPS right now. Pick a building below.");
    }
  }
}

// Single bottom-right My Location button: centers on user & re-engages camera follow
if ($("gps-locate-btn")) {
  $("gps-locate-btn").onclick = () => {
    _lastUserMapDragMs = 0;
    if (!S.b) {
      locateWithGps({ silent: false });
      return;
    }
    closeStartSheet();
    pdr?.autoStartSilent();
    const ps = pdr?.getState();
    const pkg = S.buildings[S.b];
    if (ps?.pos && ps.pos.b === S.b && pkg) {
      if (String(ps.pos.f) !== String(S.f)) showFloor(S.b, ps.pos.f, false);
      map?.easeTo({ center: toGeo(pkg, ps.pos.x, ps.pos.y), duration: calm ? 0 : 450 });
    } else {
      locateWithGps({ silent: true });
    }
  };
}

let _lastCameraFollowPos = null;
function handleLivePdrVisualUpdate({ reason } = {}) {
  if (reason === "sensor" || reason === "gps") {
    stopPuckGlide();
  }
  drawPdr();

  // Follow user & auto-advance active route instruction as they physically move via GPS or footsteps
  if ((reason === "sensor" || reason === "gps") && S.b && (_currentView === "route" || _currentView === "building")) {
    const ps = pdr?.getState();
    const pkg = S.buildings[S.b];
    if (!ps?.pos || !pkg || ps.pos.b !== S.b || String(ps.pos.f) !== String(S.f)) return;
    const mpp = pkg.geo?.metresPerPt || 0.1063;

    if (_currentView === "route" && S.route && S.step < S.route.instructions.length - 1) {
      const nextIns = S.route.instructions[S.step + 1];
      if (nextIns && nextIns.b === ps.pos.b && String(nextIns.f) === String(ps.pos.f) && Array.isArray(nextIns.at)) {
        const distM = Math.hypot(ps.pos.x - nextIns.at[0], ps.pos.y - nextIns.at[1]) * mpp;
        if (distM <= 4.5) {
          goStep(S.step + 1, false, { fromLiveMove: true });
        }
      }
    }

    // Smoothly pan the map camera to follow the user when they move (unless user manually dragged the map in the last 5s)
    const userDraggedRecently = _lastUserMapDragMs > 0 && (performance.now() - _lastUserMapDragMs) < 5000;
    const movedSinceLastPanM = !_lastCameraFollowPos || _lastCameraFollowPos.b !== ps.pos.b || _lastCameraFollowPos.f !== String(ps.pos.f)
      ? Infinity
      : Math.hypot(ps.pos.x - _lastCameraFollowPos.x, ps.pos.y - _lastCameraFollowPos.y) * mpp;

    if (map && !userDraggedRecently && movedSinceLastPanM >= 0.8) {
      _lastCameraFollowPos = { b: ps.pos.b, f: String(ps.pos.f), x: ps.pos.x, y: ps.pos.y };
      const [lng, lat] = toGeo(pkg, ps.pos.x, ps.pos.y);
      map.easeTo({ center: [lng, lat], duration: calm ? 0 : 400 });
    }
  }
}

pdr = initPdr({
  getAppState: () => S,
  resolveTypedStart: () => {
    const txt = $("from")?.value?.trim();
    if (!txt || /^(current location|(pin|gps)\s*(on|·)\s+)/i.test(txt)) return null;
    return resolveRoom(txt);
  },
  toPlan,
  onVisualUpdate: handleLivePdrVisualUpdate,
  onAutoGpsStart: () => {
    drawPdr();
  },
  onCampusGps: (geoPos) => {
    const { longitude: lng, latitude: lat, accuracy, heading } = geoPos.coords;
    if (!isNearCampus(lng, lat)) return;
    const prev = S.campusGps;
    S.campusGps = {
      lng,
      lat,
      accuracy: Math.max(1, Math.round(accuracy || 10)),
      heading: Number.isFinite(heading) && heading >= 0 ? heading : (prev?.heading || 0),
    };
    if (!S.b) {
      drawPdr();
      const userDraggedRecently = _lastUserMapDragMs > 0 && (performance.now() - _lastUserMapDragMs) < 5000;
      const movedDeg = prev ? Math.hypot(lng - prev.lng, lat - prev.lat) : 1;
      if (map && !userDraggedRecently && movedDeg > 0.00001) {
        map.easeTo({ center: [lng, lat], duration: calm ? 0 : 400 });
      }
    }
  },
  onSwitchFloor: (code, floorId) => showFloor(code, floorId, true),
});

initFeedback({ getBuilding: () => S.b, isRouteActive: () => !!S.route });
initSupport({
  getContext: () => ({
    building: S.b || null,
    floor: S.f != null ? String(S.f) : null,
    route_from: S.route ? (S.start?.label || $("from").value.trim() || null) : null,
    route_to: S.route ? (S.route.dest?.label || $("to").value.trim() || null) : null,
    qr_label: new URLSearchParams(location.search).get("qr") || null,
  }),
});
initReport({
  getContext: () => {
    const pkg = S.b ? S.buildings[S.b] : null;
    const fl = pkg && S.f != null ? floorOf(pkg, S.f) : null;
    const pdrState = pdr?.getState();
    const pdrPos = pdrState?.pos && pdrState.pos.b === S.b && String(pdrState.pos.f) === String(S.f) ? pdrState.pos : null;
    const hasStart = Boolean(S.start && S.start.b === S.b && Number.isFinite(S.start.x) && Number.isFinite(S.start.y));
    let coords = null;
    let locationSource = "unknown";
    let locationSummary = S.start?.label || "";
    if (pdrPos) {
      const geo = pkg ? toGeo(pkg, pdrPos.x, pdrPos.y) : null;
      coords = { x: Math.round(pdrPos.x * 10) / 10, y: Math.round(pdrPos.y * 10) / 10, lng: geo ? geo[0] : null, lat: geo ? geo[1] : null };
      locationSource = pdrState.steps > 0 ? "motion" : "gps";
      locationSummary = pdrState.steps > 0 ? `Tracked spot (${pdrState.steps} steps)` : "Current location";
    } else if (hasStart) {
      const startPkg = S.buildings[S.start.b] || pkg;
      const geo = startPkg ? toGeo(startPkg, S.start.x, S.start.y) : null;
      coords = { x: S.start.x, y: S.start.y, lng: geo ? geo[0] : null, lat: geo ? geo[1] : null };
      locationSource = (S.test.qr || deepAt) ? "qr" : (S.start.source === "gps" ? "gps" : "manual");
    }
    return {
      buildingId: S.b || "",
      buildingName: pkg?.name || "",
      floorId: S.f != null ? String(S.f) : "",
      floorName: fl?.name || (S.f != null ? String(S.f) : ""),
      roomId: "",
      coords,
      locationSource,
      locationSummary,
      destination: S.route?.dest?.label || $("to")?.value?.trim() || "",
      routeInfo: S.route ? {
        metres: S.route.metres,
        minutes: S.route.minutes,
        steps: S.route.instructions?.length || 0,
        current_step: S.step + 1,
        step_free: $("stepfree")?.checked || false,
      } : null,
      appVersion: "2026.11.22",
    };
  },
  getBuildings: () => S.index || [],
  getFloorsForBuilding: (code) => {
    const pkg = S.buildings[code];
    if (!pkg) return [];
    return (pkg.floors || [])
      .filter((fl) => !fl.missing)
      .map((fl) => ({ id: String(fl.id), name: fl.name || `Floor ${fl.id}` }));
  },
  loadBuildingForReport: async (code) => {
    if (!code) return null;
    return load(code);
  },
  getPoisForCategory: (code, floorId, categoryId) => {
    const pkg = S.buildings[code];
    if (!pkg) return [];
    const all = extractReportPoisForBuilding(pkg, categoryId);
    return floorId ? all.filter((p) => String(p.floorId) === String(floorId)) : all;
  },
  getRoomsForBuilding: (code, floorId) => {
    const pkg = S.buildings[code];
    if (!pkg) return [];
    const floors = floorId ? pkg.floors.filter((f) => String(f.id) === String(floorId)) : pkg.floors;
    return floors.flatMap((f) => (f.rooms || []).map((r) => r.label)).filter(Boolean);
  },
  resolveCoordsFallback: (buildingId, floorId, roomId) => {
    const code = buildingId || S.b;
    const pkg = code ? S.buildings[code] : null;
    if (!pkg) return null;
    if (roomId) {
      const cleanRoom = roomId.replace(/^Room\s+/i, "").trim();
      const found = findRoom(pkg, cleanRoom);
      if (found) {
        const geo = toGeo(pkg, found.x, found.y);
        return { buildingId: code, floorId: String(found.f), coords: { x: found.x, y: found.y, lng: geo[0], lat: geo[1] } };
      }
    }
    const fId = floorId || (code === S.b && S.f != null ? String(S.f) : pkg.floors[0]?.id || "1");
    const fl = floorOf(pkg, fId);
    if (S.route && S.route.instructions?.[S.step]?.b === code && String(S.route.instructions[S.step].f) === String(fId)) {
      const [rx, ry] = S.route.instructions[S.step].at;
      const geo = toGeo(pkg, rx, ry);
      return { buildingId: code, floorId: String(fId), coords: { x: rx, y: ry, lng: geo[0], lat: geo[1] } };
    }
    if (map && code === S.b) {
      const c = map.getCenter();
      const [cx, cy] = toPlan(pkg, c.lng, c.lat);
      const spot = (fl?.cells && snap(fl, cx, cy, 80)) || { x: Math.round(cx), y: Math.round(cy) };
      const geo = toGeo(pkg, spot.x, spot.y);
      return { buildingId: code, floorId: String(fId), coords: { x: spot.x, y: spot.y, lng: geo[0], lat: geo[1] } };
    }
    return null;
  },
  onReportCreated: async (createdReport) => {
    mergeLiveReport(createdReport);
    if (createdReport.building_id && createdReport.building_id === S.b) {
      if (createdReport.floor_id && String(createdReport.floor_id) !== String(S.f) && !S.route) {
        showFloor(S.b, String(createdReport.floor_id), false);
      } else {
        draw();
      }
    }
    await recalcActiveRouteForHazards();
  },
  startPinOnMap: async (buildingId, floorId, cb, opts = {}) => {
    closeStartSheet();
    if (buildingId && buildingId !== S.b) await openBuilding(buildingId, { floorId: floorId || undefined, skipStartMenu: true });
    else if (S.b && floorId && String(S.f) !== String(floorId)) showFloor(S.b, floorId);
    if (!S.b) { cb(null); return; }
    S.reportPinCb = cb;
    S.reportPinCategory = opts?.category || null;
    if (S.reportPinCategory === "washroom_issue") {
      $("pinhint").textContent = "Tap an existing washroom icon on the floor plan (switch floors on the right if needed)";
    } else if (S.reportPinCategory === "elevator_stair_issue") {
      $("pinhint").textContent = "Tap an existing elevator or stairs icon on the floor plan (switch floors on the right if needed)";
    } else {
      $("pinhint").textContent = "Tap the floor plan where the issue is";
    }
    $("pinhint").hidden = false;
    $("mapwrap").classList.add("pinmode");
  },
});

function nearestRoomForPoi(fl, x, y) {
  let best = null, bestD = Infinity;
  for (const r of fl?.rooms || []) {
    if (r.kind !== "room" || !r.n) continue;
    if (/^\d?8\d\d[A-Z]?$/.test(r.n)) continue;
    const d = Math.hypot(r.x - x, r.y - y);
    if (d < bestD) { bestD = d; best = r.n; }
  }
  return best && bestD <= 180 ? `near Room ${best}` : "";
}

function extractReportPoisForBuilding(pkg, categoryId) {
  if (!pkg) return [];
  const out = [];
  const wcNames = {
    W: "Women's washroom",
    M: "Men's washroom",
    S: "Single-use washroom",
    A: "All-gender washroom",
  };

  for (const fl of pkg.floors || []) {
    if (fl.missing) continue;
    const fId = String(fl.id);
    const flName = fl.name || `Floor ${fId}`;
    const rawItems = [];

    if (categoryId === "washroom_issue") {
      for (const r of fl.rooms || []) {
        if (r.kind !== "washroom") continue;
        const cx = r.sx ?? r.x, cy = r.sy ?? r.y;
        const base = wcNames[r.n] || r.label || "Washroom";
        const near = nearestRoomForPoi(fl, r.x, r.y);
        rawItems.push({ poiKind: "washroom", base, near, x: cx, y: cy });
      }
    } else if (categoryId === "elevator_stair_issue") {
      const stairNames = (fl.rooms || []).filter((r) => r.kind === "stairname");
      const seenNamedStairs = new Set();

      for (const c of pkg.connectors || []) {
        if (c.kind !== "elevator" && c.kind !== "stair") continue;
        for (const s of c.stops || []) {
          if (String(s.f) !== fId) continue;
          if (rawItems.some((it) => it.poiKind === c.kind && Math.hypot(it.x - s.x, it.y - s.y) < 18)) continue;
          let base = c.kind === "elevator" ? "Elevator" : "Stairs";
          if (c.kind === "stair") {
            if (c.name && !/^the\s+/i.test(c.name)) {
              base = c.name;
            } else {
              const sn = stairNames.find((r) => Math.hypot((r.sx ?? r.x) - s.x, (r.sy ?? r.y) - s.y) < 42);
              if (sn?.label) base = sn.label.replace(/\bSTAIR\b/i, "Stair");
            }
            if (/^stair\s+\S+/i.test(base)) seenNamedStairs.add(base.toLowerCase());
          }
          const near = nearestRoomForPoi(fl, s.x, s.y);
          rawItems.push({ poiKind: c.kind, base, near, x: s.x, y: s.y });
        }
      }

      for (const r of fl.rooms || []) {
        if (r.kind === "elevator") {
          const rx = r.sx ?? r.x, ry = r.sy ?? r.y;
          if (!rawItems.some((it) => it.poiKind === "elevator" && Math.hypot(it.x - rx, it.y - ry) < 22)) {
            rawItems.push({ poiKind: "elevator", base: "Elevator", near: nearestRoomForPoi(fl, r.x, r.y), x: rx, y: ry });
          }
        } else if (r.kind === "stairname" || r.kind === "stair") {
          const rx = r.sx ?? r.x, ry = r.sy ?? r.y;
          if (rawItems.some((it) => it.poiKind === "stair" && Math.hypot(it.x - rx, it.y - ry) < 30)) continue;
          let base = "Stairs";
          if (r.kind === "stairname" && r.label) {
            base = r.label.replace(/\bSTAIR\b/i, "Stair");
          } else {
            const sn = stairNames.find((s) => Math.hypot((s.sx ?? s.x) - rx, (s.sy ?? s.y) - ry) < 36);
            if (sn?.label) base = sn.label.replace(/\bSTAIR\b/i, "Stair");
          }
          if (/^stair\s+\S+/i.test(base) && seenNamedStairs.has(base.toLowerCase())) continue;
          if (/^stair\s+\S+/i.test(base)) seenNamedStairs.add(base.toLowerCase());
          rawItems.push({ poiKind: "stair", base, near: nearestRoomForPoi(fl, r.x, r.y), x: rx, y: ry });
        }
      }
    }

    // Disambiguate any items on the same floor that share the exact same base + near room
    const counts = new Map();
    for (const it of rawItems) {
      const key = `${it.base}|${it.near}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const seenIdx = new Map();
    rawItems.forEach((it, idx) => {
      const key = `${it.base}|${it.near}`;
      let title = it.base;
      if ((counts.get(key) || 0) > 1) {
        const n = (seenIdx.get(key) || 0) + 1;
        seenIdx.set(key, n);
        title = `${it.base} #${n}`;
      }
      const displayTitle = it.near ? `${title} · ${it.near}` : title;
      const geo = pkg.geo?.m ? toGeo(pkg, it.x, it.y) : [null, null];
      out.push({
        id: `${pkg.code}:${fId}:${it.poiKind}:${idx}:${Math.round(it.x)}_${Math.round(it.y)}`,
        buildingId: pkg.code,
        floorId: fId,
        floorName: flName,
        poiKind: it.poiKind,
        displayTitle,
        coords: {
          x: Math.round(it.x * 10) / 10,
          y: Math.round(it.y * 10) / 10,
          lng: geo[0],
          lat: geo[1],
        },
      });
    });
  }

  return out;
}
