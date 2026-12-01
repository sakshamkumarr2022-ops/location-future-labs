/**
 * WAYin QR Code Builder
 * Standalone client-side tool for generating location-accurate QR signs.
 */

// Passcode Configuration for Staff Access
const CONFIG = {
  PASSCODE: "wayin2026",      // Passcode for staff / team members
  REQUIRE_PASSCODE: true,     // Set to false to disable the passcode gate
  DEFAULT_BASE_URL: "https://wayin-app.web.app/",
};

// Application State
const state = {
  campusData: null,
  buildingsIndex: [],
  selectedBuilding: null,     // full building package from building.json
  selectedFloorId: null,
  spot: null,                 // { f, x, y } in floor plan coordinates
  label: "",
  baseUrl: CONFIG.DEFAULT_BASE_URL,
  batch: [],
  isDraggingPin: false,
};

const $ = (id) => document.getElementById(id);

// =========================================================================
// 1. Passcode & Authentication Gate
// =========================================================================
function initAuth() {
  if (!CONFIG.REQUIRE_PASSCODE) {
    $("passcode-gate").hidden = true;
    $("lock-btn").hidden = true;
    return;
  }

  const isUnlocked = sessionStorage.getItem("wayin_qr_builder_auth") === "true";
  if (isUnlocked) {
    $("passcode-gate").hidden = true;
  } else {
    $("passcode-gate").hidden = false;
    $("passcode-input").focus();
  }

  $("passcode-form").onsubmit = (e) => {
    e.preventDefault();
    const entered = $("passcode-input").value.trim();
    if (entered === CONFIG.PASSCODE) {
      sessionStorage.setItem("wayin_qr_builder_auth", "true");
      $("passcode-gate").hidden = true;
      $("passcode-error").hidden = true;
      $("passcode-input").value = "";
    } else {
      $("passcode-error").hidden = false;
      $("passcode-input").select();
    }
  };

  $("lock-btn").onclick = () => {
    sessionStorage.removeItem("wayin_qr_builder_auth");
    $("passcode-gate").hidden = false;
    $("passcode-input").value = "";
    $("passcode-input").focus();
  };
}

// =========================================================================
// 2. Data Loading & Buildings Selection
// =========================================================================
async function initData() {
  try {
    const res = await fetch("../data/campus.json");
    state.campusData = await res.json();
    state.buildingsIndex = state.campusData.features.map((f) => f.properties);

    // Sort: Routable buildings first, then alphabetically by code
    state.buildingsIndex.sort((a, b) => {
      if (a.routable !== b.routable) return b.routable ? 1 : -1;
      return a.code.localeCompare(b.code, "en", { numeric: true });
    });

    renderBuildingOptions();

    // Default to E7 if available
    const defaultBldg = state.buildingsIndex.find((b) => b.code === "E7") || state.buildingsIndex[0];
    if (defaultBldg) {
      $("bldg-select").value = defaultBldg.code;
      await selectBuilding(defaultBldg.code);
    }
  } catch (err) {
    console.error("Failed to load campus data:", err);
    $("spot-coords-text").textContent = "Error loading campus data. Please refresh.";
  }
}

function renderBuildingOptions(filterText = "") {
  const q = filterText.trim().toUpperCase();
  const options = [];

  for (const b of state.buildingsIndex) {
    if (q && !b.code.toUpperCase().includes(q) && !b.name.toUpperCase().includes(q)) {
      continue;
    }
    const opt = document.createElement("option");
    opt.value = b.code;
    const badge = b.routable ? " [Directions]" : " [Floor plans only]";
    opt.textContent = `${b.code} - ${b.name}${badge}`;
    options.push(opt);
  }

  $("bldg-select").replaceChildren(...options);
}

$("bldg-search").oninput = (e) => {
  renderBuildingOptions(e.target.value);
  if ($("bldg-select").options.length > 0) {
    selectBuilding($("bldg-select").value);
  }
};

$("bldg-select").onchange = () => {
  selectBuilding($("bldg-select").value);
};

async function selectBuilding(code) {
  try {
    const res = await fetch(`../data/${code}/building.json`);
    const pkg = await res.json();

    // Decode walkable cell grids for routing-enabled floors (supports both inline base64 and split .rle)
    for (const fl of pkg.floors) {
      if (fl.grid && !fl.cells) {
        const bin = atob(fl.grid);
        fl.cells = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      }
    }

    state.selectedBuilding = pkg;
    state.spot = null;
    renderFloorButtons();

    // Default to Floor 1, or the first available non-missing floor
    const defaultFloor = pkg.floors.find((f) => f.id === "1" && !f.missing) || pkg.floors.find((f) => !f.missing);
    if (defaultFloor) {
      selectFloor(defaultFloor.id);
    } else {
      updateOutput();
    }
  } catch (err) {
    console.error(`Failed to load building ${code}:`, err);
  }
}

// =========================================================================
// 3. Floor Selection
// =========================================================================
function renderFloorButtons() {
  const pkg = state.selectedBuilding;
  const container = $("floor-buttons");
  container.replaceChildren();

  if (!pkg || !pkg.floors || !pkg.floors.length) {
    container.innerHTML = '<span style="color:#5F6368;font-size:0.85rem;">No floors available</span>';
    return;
  }

  pkg.floors.forEach((fl) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "floor-btn";
    btn.textContent = fl.id;
    btn.title = fl.name || `Floor ${fl.id}`;
    btn.setAttribute("aria-label", fl.name || `Floor ${fl.id}`);
    btn.disabled = !!fl.missing;

    btn.onclick = () => selectFloor(fl.id);
    container.appendChild(btn);
  });
}

function selectFloor(floorId) {
  state.selectedFloorId = floorId;
  state.spot = null;

  // Update active floor button
  document.querySelectorAll(".floor-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.textContent === floorId);
  });

  loadFloorPlan(state.selectedBuilding.code, floorId);
  populateQuickSpots();
  updatePin();
  updateSuggestions();
  updateOutput();
}

function loadFloorPlan(code, floorId) {
  const img = $("plan-img");
  const placeholder = $("plan-placeholder");

  img.style.display = "none";
  placeholder.hidden = false;
  placeholder.textContent = "Loading floor plan...";

  img.onload = () => {
    img.style.display = "block";
    placeholder.hidden = true;
    updatePin();
  };

  img.onerror = () => {
    img.style.display = "none";
    placeholder.hidden = false;
    placeholder.textContent = `No floor plan image found for ${code} Floor ${floorId}.`;
  };

  img.src = `../data/${code}/${floorId}.png`;

  // Lazy-load split .rle grid for Snap to Walkable if needed
  const fl = state.selectedBuilding?.floors?.find((f) => f.id === floorId);
  if (fl && fl.gridFile && !fl.cells) {
    fetch(`../data/${code}/${fl.gridFile}`)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((ab) => {
        if (!ab) return;
        const bytes = new Uint8Array(ab);
        const out = new Uint8Array(fl.w * fl.h);
        let pos = 0, i = 0;
        while (i < bytes.length) {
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
        fl.cells = out;
      })
      .catch(() => {});
  }
}

// =========================================================================
// 4. Spot Picking & Draggable Pin
// =========================================================================
function getFloorDimensions() {
  const pkg = state.selectedBuilding;
  if (!pkg) return { w: 1000, h: 500 };
  const fl = pkg.floors.find((f) => f.id === state.selectedFloorId);
  const w = fl?.w || pkg.w || fl?.page?.[0] || $("plan-img").naturalWidth || 1000;
  const h = fl?.h || pkg.h || fl?.page?.[1] || $("plan-img").naturalHeight || 500;
  return { w, h, fl };
}

function setSpotFromEvent(e) {
  const img = $("plan-img");
  const rect = img.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const clientX = e.clientX !== undefined ? e.clientX : (e.touches && e.touches[0].clientX);
  const clientY = e.clientY !== undefined ? e.clientY : (e.touches && e.touches[0].clientY);
  if (clientX === undefined || clientY === undefined) return;

  const clickX = Math.max(0, Math.min(rect.width, clientX - rect.left));
  const clickY = Math.max(0, Math.min(rect.height, clientY - rect.top));

  const { w, h } = getFloorDimensions();
  const planX = Math.round((clickX / rect.width) * w);
  const planY = Math.round((clickY / rect.height) * h);

  state.spot = { f: state.selectedFloorId, x: planX, y: planY };
  updatePin();
  updateSuggestions();
  updateOutput();
}

// Canvas & Pin Interaction
const canvasWrap = $("plan-canvas-wrap");
const pinEl = $("plan-pin");

canvasWrap.addEventListener("click", (e) => {
  if (state.isDraggingPin) return;
  setSpotFromEvent(e);
});

// Dragging the pin
pinEl.addEventListener("mousedown", (e) => {
  e.preventDefault();
  state.isDraggingPin = true;
  window.addEventListener("mousemove", onPinDrag);
  window.addEventListener("mouseup", onPinDragEnd);
});

pinEl.addEventListener("touchstart", (e) => {
  state.isDraggingPin = true;
  window.addEventListener("touchmove", onPinDrag, { passive: false });
  window.addEventListener("touchend", onPinDragEnd);
});

function onPinDrag(e) {
  if (!state.isDraggingPin) return;
  if (e.cancelable) e.preventDefault();
  setSpotFromEvent(e);
}

function onPinDragEnd() {
  if (state.isDraggingPin) {
    state.isDraggingPin = false;
    window.removeEventListener("mousemove", onPinDrag);
    window.removeEventListener("mouseup", onPinDragEnd);
    window.removeEventListener("touchmove", onPinDrag);
    window.removeEventListener("touchend", onPinDragEnd);
  }
}

function updatePin() {
  if (!state.spot || state.spot.f !== state.selectedFloorId) {
    pinEl.hidden = true;
    $("spot-coords-text").textContent = "No spot selected. Click on the floor plan above.";
    return;
  }

  const { w, h, fl } = getFloorDimensions();
  const pctX = (state.spot.x / w) * 100;
  const pctY = (state.spot.y / h) * 100;

  pinEl.style.left = `${pctX}%`;
  pinEl.style.top = `${pctY}%`;
  pinEl.hidden = false;

  $("pin-coords-tag").textContent = `(${state.spot.x}, ${state.spot.y})`;
  const floorName = fl?.name || `Floor ${state.selectedFloorId}`;
  $("spot-coords-text").textContent = `${state.selectedBuilding.code} · ${floorName} · Coordinates: (${state.spot.x}, ${state.spot.y})`;
}

// Snap to Walkable Cell (using the actual walkable grid algorithm from route.js)
function snapToWalkable(x, y, max = 50) {
  const { fl } = getFloorDimensions();
  if (!fl || !fl.cells) {
    // If building is not routable, snap to nearest entrance/room if close
    return snapToNearestItem(x, y);
  }

  x = Math.round(x);
  y = Math.round(y);
  let best = null, bd = Infinity;
  for (let r = 0; r <= max && r <= bd; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const cx = x + dx, cy = y + dy;
        if (cx < 0 || cy < 0 || cx >= fl.w || cy >= fl.h || !fl.cells[cy * fl.w + cx]) continue;
        const d = Math.hypot(dx, dy);
        if (d < bd) { bd = d; best = { x: cx, y: cy }; }
      }
    }
  }
  return best;
}

function snapToNearestItem(x, y) {
  const items = getFloorNamedSpots();
  let best = null, bd = 80;
  for (const item of items) {
    const d = Math.hypot(item.x - x, item.y - y);
    if (d < bd) { bd = d; best = { x: Math.round(item.x), y: Math.round(item.y) }; }
  }
  return best;
}

$("snap-btn").onclick = () => {
  if (!state.spot) return;
  const snapped = snapToWalkable(state.spot.x, state.spot.y);
  if (snapped) {
    state.spot.x = snapped.x;
    state.spot.y = snapped.y;
    updatePin();
    updateOutput();
  }
};

// Quick Spot Selector (Entrances & Rooms)
function getFloorNamedSpots() {
  const pkg = state.selectedBuilding;
  if (!pkg) return [];
  const spots = [];

  // Entrances on this floor
  (pkg.entrances || []).forEach((e) => {
    if (String(e.f) === String(state.selectedFloorId)) {
      spots.push({ type: "entrance", name: `Entrance: ${e.name}`, x: e.x, y: e.y, rawName: e.name });
    }
  });

  // Rooms on this floor
  const fl = pkg.floors.find((f) => f.id === state.selectedFloorId);
  (fl?.rooms || []).forEach((r) => {
    if (r.kind === "room" && r.n) {
      spots.push({ type: "room", name: `Room ${r.n}`, x: r.sx !== undefined ? r.sx : r.x, y: r.sy !== undefined ? r.sy : r.y, rawName: r.n });
    } else if (r.kind === "washroom") {
      spots.push({ type: "washroom", name: r.label || "Washroom", x: r.x, y: r.y, rawName: r.label });
    } else if (r.kind === "elevator") {
      spots.push({ type: "elevator", name: "Elevator", x: r.x, y: r.y, rawName: "Elevator" });
    }
  });

  return spots;
}

function populateQuickSpots() {
  const select = $("quick-spot-select");
  const spots = getFloorNamedSpots();
  const options = ['<option value="">Choose entrance or room...</option>'];

  spots.forEach((s, idx) => {
    options.push(`<option value="${idx}">${s.name} (${Math.round(s.x)}, ${Math.round(s.y)})</option>`);
  });

  select.innerHTML = options.join("");
}

$("quick-spot-select").onchange = (e) => {
  const idx = e.target.value;
  if (!idx) return;
  const spots = getFloorNamedSpots();
  const spot = spots[+idx];
  if (spot) {
    state.spot = { f: state.selectedFloorId, x: Math.round(spot.x), y: Math.round(spot.y) };
    if (!state.label) {
      state.label = `${state.selectedBuilding.code} ${spot.name}`.slice(0, 60);
      $("sign-label").value = state.label;
      $("label-counter").textContent = `${state.label.length}/60`;
    }
    updatePin();
    updateSuggestions();
    updateOutput();
  }
};

// =========================================================================
// 5. Smart Label Suggestions
// =========================================================================
function updateSuggestions() {
  const row = $("label-suggestions");
  row.replaceChildren();

  if (!state.spot) return;

  const pkg = state.selectedBuilding;
  const spots = getFloorNamedSpots();
  if (!spots.length) return;

  // Sort spots by proximity to the current pin
  spots.forEach((s) => {
    s.dist = Math.hypot(s.x - state.spot.x, s.y - state.spot.y);
  });
  spots.sort((a, b) => a.dist - b.dist);

  // Take the closest 4 spots to suggest
  const suggestions = [];
  spots.slice(0, 4).forEach((s) => {
    let text = "";
    if (s.type === "entrance") {
      text = `${pkg.code} Entrance: ${s.rawName}`;
    } else if (s.type === "room") {
      text = `${pkg.code} near Room ${s.rawName}`;
    } else if (s.type === "washroom") {
      text = `${pkg.code} Floor ${state.selectedFloorId} near Washroom`;
    } else if (s.type === "elevator") {
      text = `${pkg.code} Floor ${state.selectedFloorId} near Elevators`;
    }
    if (text && !suggestions.includes(text)) suggestions.push(text);
  });

  suggestions.forEach((text) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "suggestion-chip";
    chip.textContent = text;
    chip.onclick = () => {
      $("sign-label").value = text;
      state.label = text;
      $("label-counter").textContent = `${text.length}/60`;
      updateOutput();
    };
    row.appendChild(chip);
  });
}

$("sign-label").oninput = (e) => {
  state.label = e.target.value;
  $("label-counter").textContent = `${state.label.length}/60`;
  updateOutput();
};

// Base URL Settings
$("base-url-input").oninput = (e) => {
  state.baseUrl = e.target.value.trim() || CONFIG.DEFAULT_BASE_URL;
  updateOutput();
};

$("btn-set-deployed").onclick = () => {
  state.baseUrl = "https://wayin-app.web.app/";
  $("base-url-input").value = state.baseUrl;
  updateOutput();
};

$("btn-set-local").onclick = () => {
  state.baseUrl = "http://127.0.0.1:8130/";
  $("base-url-input").value = state.baseUrl;
  updateOutput();
};

// =========================================================================
// 6. Live QR Output & Link Generation
// =========================================================================
function isValid() {
  return !!(
    state.selectedBuilding &&
    state.selectedFloorId &&
    state.spot &&
    state.label.trim()
  );
}

function buildUrl() {
  if (!isValid()) return "";
  const params = new URLSearchParams();
  params.set("b", state.selectedBuilding.code);
  params.set("at", `${state.selectedFloorId},${state.spot.x},${state.spot.y}`);
  params.set("qr", state.label.trim());

  const cleanBase = state.baseUrl.replace(/\/+$/, "");
  return `${cleanBase}/?${params.toString()}`;
}

function updateOutput() {
  const ready = isValid();
  const url = buildUrl();

  const statusPill = $("qr-status-pill");
  const linkInput = $("generated-link");
  const testBtn = $("test-link-btn");
  const emptyState = $("qr-empty-state");
  const qrGraphic = $("qr-code-graphic");

  const actionButtons = [
    $("dl-png-btn"),
    $("dl-svg-btn"),
    $("print-single-btn"),
    $("add-batch-btn"),
  ];

  if (!ready) {
    statusPill.className = "status-pill waiting";
    statusPill.textContent = "Incomplete";
    linkInput.value = "";
    testBtn.href = "#";
    emptyState.hidden = false;
    qrGraphic.replaceChildren();
    actionButtons.forEach((b) => (b.disabled = true));
    return;
  }

  statusPill.className = "status-pill ready";
  statusPill.textContent = "Ready";
  linkInput.value = url;
  testBtn.href = url;
  emptyState.hidden = true;
  actionButtons.forEach((b) => (b.disabled = false));

  // Render QR Code using client-side qrcode-generator
  try {
    // TypeNumber 0 (auto-detect version), Error Correction Level M (15%) or Q (25%)
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();

    // Create SVG with quiet zone
    const svgTag = qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
    qrGraphic.innerHTML = svgTag;

    // Enhance SVG with aria label
    const svgEl = qrGraphic.querySelector("svg");
    if (svgEl) {
      svgEl.setAttribute("role", "img");
      svgEl.setAttribute("aria-label", `QR Code for ${state.label}`);
    }
  } catch (err) {
    console.error("QR Code generation error:", err);
  }
}

// Copy URL to Clipboard
$("copy-link-btn").onclick = async () => {
  const link = $("generated-link").value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    const toast = $("copy-toast");
    toast.hidden = false;
    setTimeout(() => { toast.hidden = true; }, 2500);
  } catch (err) {
    // Fallback selection
    $("generated-link").select();
    document.execCommand("copy");
    $("copy-toast").hidden = false;
    setTimeout(() => { $("copy-toast").hidden = true; }, 2500);
  }
};

// =========================================================================
// 7. Downloads (PNG & SVG)
// =========================================================================
function makeFileSlug() {
  const b = state.selectedBuilding?.code || "bldg";
  const f = state.selectedFloorId || "fl";
  const lbl = (state.label || "spot").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30);
  return `wayin-qr-${b}-f${f}-${lbl}`;
}

// Download High-Resolution 1024px PNG
$("dl-png-btn").onclick = () => {
  const url = buildUrl();
  if (!url) return;

  const canvas = $("qr-export-canvas");
  const ctx = canvas.getContext("2d");
  const size = 1024;
  canvas.width = size;
  canvas.height = size;

  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();

  const moduleCount = qr.getModuleCount();
  const marginModules = 4; // quiet zone
  const totalModules = moduleCount + marginModules * 2;
  const cellSize = size / totalModules;

  // Background white
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, size, size);

  // QR Modules black
  ctx.fillStyle = "#000000";
  for (let r = 0; r < moduleCount; r++) {
    for (let c = 0; c < moduleCount; c++) {
      if (qr.isDark(r, c)) {
        const x = Math.round((c + marginModules) * cellSize);
        const y = Math.round((r + marginModules) * cellSize);
        const w = Math.ceil(cellSize);
        const h = Math.ceil(cellSize);
        ctx.fillRect(x, y, w, h);
      }
    }
  }

  // Trigger download
  canvas.toBlob((blob) => {
    const a = document.createElement("a");
    a.download = `${makeFileSlug()}.png`;
    a.href = URL.createObjectURL(blob);
    a.click();
    URL.revokeObjectURL(a.href);
  }, "image/png");
};

// Download Standalone Vector SVG
$("dl-svg-btn").onclick = () => {
  const url = buildUrl();
  if (!url) return;

  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();

  const svgContent = qr.createSvgTag({ cellSize: 8, margin: 4, scalable: true });
  const blob = new Blob([svgContent], { type: "image/svg+xml;charset=utf-8" });
  const a = document.createElement("a");
  a.download = `${makeFileSlug()}.svg`;
  a.href = URL.createObjectURL(blob);
  a.click();
  URL.revokeObjectURL(a.href);
};

// =========================================================================
// 8. Printable Signs & Batch Manager
// =========================================================================
function createSignData() {
  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    bldgCode: state.selectedBuilding.code,
    bldgName: state.selectedBuilding.name,
    floorId: state.selectedFloorId,
    spot: { ...state.spot },
    label: state.label.trim(),
    url: buildUrl(),
  };
}

function renderSignHtml(sign) {
  const qr = qrcode(0, "M");
  qr.addData(sign.url);
  qr.make();
  const svgHtml = qr.createSvgTag({ cellSize: 8, margin: 4, scalable: true });

  return `
    <div class="printable-sign">
      <div class="sign-brand">
        <span class="brand-dark">WAY</span><span class="brand-blue">in</span>
      </div>
      <h2 class="sign-headline">Lost? Scan to find your way</h2>
      <div class="sign-qr-wrap">${svgHtml}</div>
      <div class="sign-label-box">
        <div class="sign-label-tagline">You are here</div>
        <div class="sign-label-title">${escapeHtml(sign.label)}</div>
      </div>
      <p class="sign-subtext">Scan with your phone camera</p>
      <div class="sign-footer-badge">University of Waterloo Campus Wayfinding</div>
    </div>
  `;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Single Sign Print & Preview
$("print-single-btn").onclick = () => {
  if (!isValid()) return;
  const sign = createSignData();

  // Populate preview modal
  $("modal-sign-content").innerHTML = renderSignHtml(sign);
  $("sign-modal").hidden = false;

  $("modal-print-btn").onclick = () => {
    $("sign-modal").hidden = true;
    printSigns([sign], "1");
  };
};

$("modal-close-btn").onclick = () => {
  $("sign-modal").hidden = true;
};

// Batch Mode Storage & UI
function loadBatch() {
  try {
    const raw = localStorage.getItem("wayin_qr_batch");
    state.batch = raw ? JSON.parse(raw) : [];
  } catch (err) {
    console.warn("Could not read batch from localStorage:", err);
    state.batch = [];
  }
  renderBatchList();
}

function saveBatch() {
  try {
    localStorage.setItem("wayin_qr_batch", JSON.stringify(state.batch));
  } catch (err) {
    console.warn("Could not write batch to localStorage:", err);
  }
  renderBatchList();
}

function renderBatchList() {
  $("batch-count").textContent = state.batch.length;
  const listEl = $("batch-list");
  listEl.replaceChildren();

  $("clear-batch-btn").disabled = state.batch.length === 0;
  $("print-batch-btn").disabled = state.batch.length === 0;

  if (state.batch.length === 0) {
    listEl.innerHTML = '<p class="empty-batch-note">No spots saved in batch yet. Click "Add to Batch" above to build a list.</p>';
    return;
  }

  state.batch.forEach((item, index) => {
    const itemEl = document.createElement("div");
    itemEl.className = "batch-item";

    itemEl.innerHTML = `
      <div class="batch-item-info">
        <span class="batch-item-label">${escapeHtml(item.label)}</span>
        <span class="batch-item-meta">${item.bldgCode} · Floor ${item.floorId} · (${item.spot.x}, ${item.spot.y})</span>
      </div>
      <button type="button" class="batch-item-del" title="Remove this sign">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
      </button>
    `;

    itemEl.querySelector(".batch-item-del").onclick = () => {
      state.batch.splice(index, 1);
      saveBatch();
    };

    listEl.appendChild(itemEl);
  });
}

// Add to Batch
$("add-batch-btn").onclick = () => {
  if (!isValid()) return;
  const sign = createSignData();
  state.batch.push(sign);
  saveBatch();

  const toast = $("copy-toast");
  toast.textContent = "Added to batch list!";
  toast.hidden = false;
  setTimeout(() => {
    toast.hidden = true;
    toast.textContent = "Link copied to clipboard!";
  }, 2000);
};

// Clear Batch
$("clear-batch-btn").onclick = () => {
  if (confirm("Clear all saved signs in the batch list?")) {
    state.batch = [];
    saveBatch();
  }
};

// Print All Signs
$("print-batch-btn").onclick = () => {
  if (!state.batch.length) return;
  const layout = document.querySelector('input[name="batch-layout"]:checked')?.value || "1";
  printSigns(state.batch, layout);
};

// Execution of browser print on #print-container
function printSigns(signsList, layout = "1") {
  const container = $("print-container");
  container.className = `print-container ${layout === "4" ? "mode-batch-4" : "mode-single"}`;
  container.replaceChildren();

  if (layout === "4") {
    // Group signs into chunks of 4 per page
    for (let i = 0; i < signsList.length; i += 4) {
      const pageEl = document.createElement("div");
      pageEl.className = "print-sheet-4";
      const chunk = signsList.slice(i, i + 4);
      pageEl.innerHTML = chunk.map((s) => renderSignHtml(s)).join("");
      container.appendChild(pageEl);
    }
  } else {
    // 1 sign per page
    signsList.forEach((s) => {
      const pageEl = document.createElement("div");
      pageEl.className = "print-page";
      pageEl.innerHTML = renderSignHtml(s);
      container.appendChild(pageEl);
    });
  }

  // Trigger print dialog once the signs are in the page, then clean up afterwards
  const cleanup = () => {
    container.replaceChildren();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  requestAnimationFrame(() => requestAnimationFrame(() => window.print()));
}

// =========================================================================
// 9. Startup Initialization
// =========================================================================
window.addEventListener("DOMContentLoaded", () => {
  initAuth();
  initData();
  loadBatch();
});
