// Context-aware issue reporting flow (bottom sheet on mobile, modal on desktop).

export const REPORT_CATEGORIES = [
  {
    group: "building_facilities",
    groupLabel: "Building & Facilities",
    items: [
      { id: "inaccessible_route", label: "Inaccessible route", bg: "#F3E8FD", color: "#8430CE", icon: "M12 4a2 2 0 100 4 2 2 0 000-4zM9 10h6l1 5h-3v5M9 15a4 4 0 105.6 3.7" },
      { id: "elevator_stair_issue", label: "Elevator/stairs issue", bg: "#F3E8FD", color: "#7627BB", icon: "M5 3h14v18H5zM9 10l3-3 3 3M9 14l3 3 3-3" },
      { id: "closed_entrance", label: "Closed entrance", bg: "#FCE8E6", color: "#C5221F", icon: "M7 11V7a5 5 0 0110 0v4M5 11h14v10H5z" },
      { id: "washroom_issue", label: "Washroom issue", bg: "#E8F0FE", color: "#1A73E8", icon: "M7 4a1.5 1.5 0 100 3 1.5 1.5 0 000-3zM17 4a1.5 1.5 0 100 3 1.5 1.5 0 000-3zM5 20v-6a2 2 0 012-2h0a2 2 0 012 2v6M15 20v-6a2 2 0 012-2h0a2 2 0 012 2v6" },
      { id: "missing_signage", label: "Missing signage", bg: "#FEF7E0", color: "#B06000", icon: "M4 4h16v10H4zM12 14v7M8 21h8" },
      { id: "facility_issue", label: "Facility issue", bg: "#E6F4EA", color: "#1E8E3E", icon: "M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z" },
    ],
  },
  {
    group: "map_navigation",
    groupLabel: "Map & Navigation",
    items: [
      { id: "incorrect_room_location", label: "Incorrect room/location", bg: "#FCE8E6", color: "#D93025", icon: "M12 21s-6-5.3-6-10a6 6 0 0112 0c0 4.7-6 10-6 10z M12 11h.01" },
      { id: "missing_room", label: "Missing room or place", bg: "#E8F0FE", color: "#1A73E8", icon: "M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16zM11 8v6M8 11h6" },
      { id: "incorrect_route", label: "Incorrect route", bg: "#FEF7E0", color: "#E37400", icon: "M3 17l6-6 4 4 8-8M14 7h7v7" },
      { id: "wrong_floor_info", label: "Wrong floor info", bg: "#E4F7FB", color: "#007B83", icon: "M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" },
    ],
  },
  {
    group: "other",
    groupLabel: "Other",
    items: [
      { id: "other", label: "Something else", bg: "#F1F3F4", color: "#5F6368", icon: "M5 12h.01M12 12h.01M19 12h.01" },
    ],
  },
];

const ALL_ITEMS = REPORT_CATEGORIES.flatMap((g) => g.items.map((it) => ({ ...it, group: g.group })));
export const REPORT_CATEGORY_META = Object.fromEntries(ALL_ITEMS.map((it) => [it.id, it]));
const AUTO_BLOCKING_CATS = new Set(["inaccessible_route", "closed_entrance", "elevator_stair_issue"]);
export const POI_REQUIRED_CATS = new Set(["elevator_stair_issue", "washroom_issue"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function poiKindIcon(kind) {
  if (kind === "elevator") {
    return { bg: "#F3E8FD", color: "#7627BB", d: "M5 3h14v18H5zM9 10l3-3 3 3M9 14l3 3 3-3" };
  }
  if (kind === "stair") {
    return { bg: "#FCE8E6", color: "#C5221F", d: "M4 19h4v-4h4v-4h4V7h4" };
  }
  return { bg: "#E8F0FE", color: "#1A73E8", d: "M7 4a1.5 1.5 0 100 3 1.5 1.5 0 000-3zM17 4a1.5 1.5 0 100 3 1.5 1.5 0 000-3zM5 20v-6a2 2 0 012-2h0a2 2 0 012 2v6M15 20v-6a2 2 0 012-2h0a2 2 0 012 2v6" };
}

function closeSvg() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
}
function backSvg() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5l-7 7 7 7"/></svg>`;
}
function checkSvg() {
  return `<svg class="fb-check" viewBox="0 0 52 52" aria-hidden="true"><circle class="fb-check-circle" cx="26" cy="26" r="23"/><path class="fb-check-mark" d="M15 27l7 7 15-16"/></svg>`;
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function initReport({
  getContext,
  startPinOnMap,
  getBuildings,
  getFloorsForBuilding,
  getRoomsForBuilding,
  getPoisForCategory,
  loadBuildingForReport,
  resolveCoordsFallback,
  onReportCreated,
} = {}) {
  const trigger = document.getElementById("report-issue-btn");
  if (!trigger) return;

  let overlay = null;
  let prevFocus = null;
  let state = null;
  let initialCtx = null;

  function resetState() {
    const ctx = typeof getContext === "function" ? getContext() : {};
    initialCtx = ctx;
    const hasCoords = Boolean(ctx.coords && Number.isFinite(ctx.coords.x) && Number.isFinite(ctx.coords.y));
    state = {
      step: 1,
      category: null,
      categoryGroup: null,
      categoryLabel: "",
      buildingId: ctx.buildingId || "",
      buildingName: ctx.buildingName || "",
      floorId: ctx.floorId || "",
      floorName: ctx.floorName || "",
      roomId: ctx.roomId || "",
      coords: hasCoords ? { ...ctx.coords } : null,
      locationSource: hasCoords ? (ctx.locationSource || "unknown") : "unknown",
      locationSummary: ctx.locationSummary || "",
      selectedPoiId: "",
      poiFloorFilter: ctx.floorId || "",
      loadingBuilding: false,
      destination: ctx.destination || "",
      routeInfo: ctx.routeInfo || null,
      appVersion: ctx.appVersion || "",
      description: "",
      blocksNavigation: false,
      imageDataUrl: null,
      imageName: "",
      submitting: false,
      reportId: null,
      error: "",
    };
  }

  function closeModal() {
    if (!overlay) return;
    const el = overlay;
    overlay = null;
    document.removeEventListener("keydown", onKeyDown);
    el.classList.remove("is-open");
    el.classList.add("is-closing");
    setTimeout(() => {
      el.remove();
      if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
    }, 180);
  }

  function onKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeModal();
    }
  }

  function formatFloor(val) {
    if (!val) return "";
    return /^floor\b/i.test(val) ? val : `Floor ${val}`;
  }

  function contextSubtitle() {
    const parts = [];
    if (state.buildingId) parts.push(state.buildingId);
    const fl = formatFloor(state.floorName || state.floorId);
    if (fl) parts.push(fl);
    if (state.locationSource !== "unknown" && state.locationSummary) parts.push(`near ${state.locationSummary}`);
    else parts.push("Location unknown");
    return parts.join(" · ");
  }

  function render() {
    if (!overlay) return;
    const body = overlay.querySelector(".rep-body");
    const backBtn = overlay.querySelector(".rep-back");
    const titleEl = overlay.querySelector(".rep-title");
    const subEl = overlay.querySelector(".rep-sub");
    const progEl = overlay.querySelector(".rep-progress");

    backBtn.hidden = state.step === 1 || state.step === 4;
    progEl.hidden = state.step === 4;
    progEl.innerHTML = [1, 2, 3]
      .map((n) => `<span class="rep-dot${state.step === n ? " is-active" : state.step > n ? " is-done" : ""}"></span>`)
      .join("");

    if (state.step === 1) {
      titleEl.textContent = "What would you like to report?";
      subEl.textContent = contextSubtitle();
      body.innerHTML = REPORT_CATEGORIES.map((grp) => `
        <div class="rep-group">
          <div class="rep-group-label">${esc(grp.groupLabel)}</div>
          <div class="rep-grid">
            ${grp.items.map((it) => `
              <button type="button" class="rep-cat${state.category === it.id ? " is-selected" : ""}" data-cat="${it.id}">
                <span class="rep-cat-tile" style="background:${it.bg};color:${it.color}">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${it.icon}" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </span>
                <span class="rep-cat-label">${esc(it.label)}</span>
              </button>
            `).join("")}
          </div>
        </div>
      `).join("");
      body.querySelectorAll("[data-cat]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const item = ALL_ITEMS.find((x) => x.id === btn.dataset.cat);
          if (!item) return;
          const prevCat = state.category;
          state.category = item.id;
          state.categoryGroup = item.group;
          state.categoryLabel = item.label;
          state.blocksNavigation = AUTO_BLOCKING_CATS.has(item.id);
          if (POI_REQUIRED_CATS.has(item.id)) {
            if (prevCat !== item.id) {
              state.selectedPoiId = "";
              state.coords = null;
              state.roomId = "";
              state.locationSource = "unknown";
              state.locationSummary = "";
              state.poiFloorFilter = initialCtx?.floorId || "";
            }
            const buildings = typeof getBuildings === "function" ? getBuildings() : [];
            const routableCodes = new Set(buildings.filter((b) => b.routable).map((b) => b.code));
            if (state.buildingId && routableCodes.size > 0 && !routableCodes.has(state.buildingId)) {
              state.buildingId = "";
            }
          } else if (POI_REQUIRED_CATS.has(prevCat)) {
            const ctx = initialCtx || {};
            const hasCoords = Boolean(ctx.coords && Number.isFinite(ctx.coords.x) && Number.isFinite(ctx.coords.y));
            state.selectedPoiId = "";
            state.buildingId = ctx.buildingId || state.buildingId;
            state.floorId = ctx.floorId || "";
            state.floorName = ctx.floorName || "";
            state.roomId = ctx.roomId || "";
            state.coords = hasCoords ? { ...ctx.coords } : null;
            state.locationSource = hasCoords ? (ctx.locationSource || "unknown") : "unknown";
            state.locationSummary = ctx.locationSummary || "";
          }
          state.step = 2;
          state.error = "";
          if (POI_REQUIRED_CATS.has(item.id) && state.buildingId && typeof loadBuildingForReport === "function") {
            state.loadingBuilding = true;
            render();
            await loadBuildingForReport(state.buildingId).catch(() => {});
            state.loadingBuilding = false;
          }
          render();
        });
      });
      return;
    }

    if (state.step === 2 && POI_REQUIRED_CATS.has(state.category)) {
      const isWashroom = state.category === "washroom_issue";
      titleEl.textContent = isWashroom ? "Which washroom has an issue?" : "Which elevator or stairs has an issue?";
      subEl.textContent = `${state.categoryLabel} · Step 2 of 3`;

      const allBuildings = typeof getBuildings === "function" ? getBuildings() : [];
      const mappedBuildings = allBuildings.filter((b) => b.routable);
      const bldgOptions = mappedBuildings.length ? mappedBuildings : allBuildings;

      const allPois = (state.buildingId && !state.loadingBuilding && typeof getPoisForCategory === "function")
        ? getPoisForCategory(state.buildingId, "", state.category)
        : [];
      const floors = (state.buildingId && !state.loadingBuilding && typeof getFloorsForBuilding === "function")
        ? getFloorsForBuilding(state.buildingId)
        : [];

      // If current floor filter has 0 matching POIs in this building, widen to All floors automatically
      if (state.poiFloorFilter && allPois.length > 0 && !allPois.some((p) => String(p.floorId) === String(state.poiFloorFilter))) {
        state.poiFloorFilter = "";
      }

      const visiblePois = state.poiFloorFilter
        ? allPois.filter((p) => String(p.floorId) === String(state.poiFloorFilter))
        : allPois;

      body.innerHTML = `
        <p class="rep-poi-hint">
          ${isWashroom
            ? "Select an existing washroom so we can mark it on the map and route people to working washrooms."
            : "Select an existing elevator or staircase so we can mark it on the map and route around it."}
        </p>

        <div class="rep-row-2">
          <div class="rep-field">
            <label for="rep-bldg">Building</label>
            <select id="rep-bldg">
              <option value="">Choose a building…</option>
              ${bldgOptions.map((b) => `<option value="${esc(b.code)}"${b.code === state.buildingId ? " selected" : ""}>${esc(b.code)} — ${esc(b.name)}</option>`).join("")}
            </select>
          </div>
          <div class="rep-field">
            <label for="rep-floor-select">Floor</label>
            <select id="rep-floor-select"${!state.buildingId || state.loadingBuilding ? " disabled" : ""}>
              <option value="">All floors</option>
              ${floors.map((f) => `<option value="${esc(f.id)}"${String(f.id) === String(state.poiFloorFilter) ? " selected" : ""}>${esc(f.name)}</option>`).join("")}
            </select>
          </div>
        </div>

        ${!state.buildingId
          ? `<div class="rep-poi-empty">Choose a building above to see its existing ${isWashroom ? "washrooms" : "elevators and stairs"}.</div>`
          : state.loadingBuilding
          ? `<div class="rep-poi-empty">Loading ${esc(state.buildingId)} floor plans…</div>`
          : visiblePois.length === 0
          ? `<div class="rep-poi-empty">No mapped ${isWashroom ? "washrooms" : "elevators or stairs"} found${state.poiFloorFilter ? " on this floor" : " in this building"}.</div>`
          : `<ul class="rep-poi-list" role="listbox" aria-label="${isWashroom ? "Existing washrooms" : "Existing elevators and stairs"}">
              ${visiblePois.map((poi) => {
                const ic = poiKindIcon(poi.poiKind);
                const selected = state.selectedPoiId === poi.id;
                return `
                  <li>
                    <button type="button" class="rep-poi-item${selected ? " is-selected" : ""}" role="option" aria-selected="${selected}" data-poi-id="${esc(poi.id)}">
                      <span class="rep-poi-icon" style="background:${ic.bg};color:${ic.color}">
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ic.d}" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>
                      </span>
                      <span class="rep-poi-copy">
                        <span class="rep-poi-name">${esc(poi.displayTitle)}</span>
                        <span class="rep-poi-sub">${esc(`${poi.buildingId} · ${poi.floorName}`)}</span>
                      </span>
                      <span class="rep-poi-check" aria-hidden="true">✓</span>
                    </button>
                  </li>
                `;
              }).join("")}
            </ul>`
        }

        ${state.buildingId && !state.loadingBuilding && allPois.length > 0 && typeof startPinOnMap === "function" ? `
          <div class="rep-loc-actions">
            <button type="button" id="rep-pin-poi-btn" class="btn ghost wide">
              ${isWashroom ? "Tap washroom on floor plan instead" : "Tap elevator or stairs on floor plan instead"}
            </button>
          </div>
        ` : ""}

        ${state.error ? `<p class="rep-err" role="alert">${esc(state.error)}</p>` : ""}
        <button type="button" id="rep-next-2" class="btn wide rep-primary">Continue</button>
      `;

      body.querySelector("#rep-bldg").addEventListener("change", async (e) => {
        state.buildingId = e.target.value;
        state.selectedPoiId = "";
        state.coords = null;
        state.roomId = "";
        state.poiFloorFilter = "";
        state.error = "";
        if (state.buildingId && typeof loadBuildingForReport === "function") {
          state.loadingBuilding = true;
          render();
          await loadBuildingForReport(state.buildingId).catch(() => {});
          state.loadingBuilding = false;
        }
        render();
      });

      const floorSel = body.querySelector("#rep-floor-select");
      if (floorSel) {
        floorSel.addEventListener("change", (e) => {
          state.poiFloorFilter = e.target.value;
          state.error = "";
          render();
        });
      }

      body.querySelectorAll("[data-poi-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const poi = allPois.find((p) => p.id === btn.dataset.poiId);
          if (!poi) return;
          state.selectedPoiId = poi.id;
          state.buildingId = poi.buildingId;
          state.floorId = String(poi.floorId);
          state.floorName = poi.floorName;
          state.roomId = poi.displayTitle;
          state.coords = { ...poi.coords };
          state.locationSource = "manual";
          state.locationSummary = poi.displayTitle;
          state.error = "";
          render();
        });
      });

      const pinPoiBtn = body.querySelector("#rep-pin-poi-btn");
      if (pinPoiBtn) {
        pinPoiBtn.addEventListener("click", () => {
          overlay.hidden = true;
          startPinOnMap(state.buildingId, state.poiFloorFilter || state.floorId, (picked) => {
            overlay.hidden = false;
            if (picked?.poi) {
              const poi = picked.poi;
              state.selectedPoiId = poi.id;
              state.buildingId = poi.buildingId;
              state.floorId = String(poi.floorId);
              state.floorName = poi.floorName;
              state.poiFloorFilter = String(poi.floorId);
              state.roomId = poi.displayTitle;
              state.coords = { ...poi.coords };
              state.locationSource = "manual";
              state.locationSummary = poi.displayTitle;
              state.error = "";
            }
            render();
          }, { category: state.category });
        });
      }

      body.querySelector("#rep-next-2").addEventListener("click", () => {
        if (!state.selectedPoiId || !state.coords) {
          state.error = isWashroom
            ? "Please select an existing washroom to report."
            : "Please select an existing elevator or stairs to report.";
          render();
          return;
        }
        state.step = 3;
        state.error = "";
        render();
      });
      return;
    }

    if (state.step === 2) {
      titleEl.textContent = "Where is the issue?";
      subEl.textContent = `${state.categoryLabel} · Step 2 of 3`;
      const buildings = typeof getBuildings === "function" ? getBuildings() : [];
      const rooms = typeof getRoomsForBuilding === "function" && state.buildingId
        ? getRoomsForBuilding(state.buildingId, state.floorId)
        : [];
      const locKnown = Boolean(state.coords);

      body.innerHTML = `
        <div class="rep-loc-card ${locKnown ? "is-known" : "is-unknown"}">
          <div class="rep-loc-badge">${locKnown ? (state.locationSource === "qr" ? "QR location detected" : "Pinned on floor plan") : "Location unknown"}</div>
          <div class="rep-loc-text">
            ${locKnown
              ? esc(`${state.buildingId || "Campus"} · ${formatFloor(state.floorName || state.floorId) || "Floor ?"}${state.locationSummary ? ` · ${state.locationSummary}` : ""}`)
              : "Your exact position isn't determined yet. You can pin the spot on the floor plan or pick a building/room below."}
          </div>
        </div>

        <div class="rep-row-2">
          <div class="rep-field">
            <label for="rep-bldg">Building</label>
            <select id="rep-bldg">
              <option value="">Not specified</option>
              ${buildings.map((b) => `<option value="${esc(b.code)}"${b.code === state.buildingId ? " selected" : ""}>${esc(b.code)} — ${esc(b.name)}</option>`).join("")}
            </select>
          </div>
          <div class="rep-field">
            <label for="rep-floor">Floor</label>
            <input id="rep-floor" type="text" maxlength="16" value="${esc(state.floorId)}" placeholder="e.g. 1">
          </div>
        </div>

        <div class="rep-field">
          <label for="rep-room">Room / landmark (optional)</label>
          <input id="rep-room" type="text" list="rep-room-list" maxlength="60" value="${esc(state.roomId)}" placeholder="e.g. 2416 or Main Entrance">
          <datalist id="rep-room-list">
            ${rooms.slice(0, 80).map((r) => `<option value="${esc(r)}">`).join("")}
          </datalist>
        </div>

        <div class="rep-loc-actions">
          <button type="button" id="rep-pin-btn" class="btn ghost wide">
            ${locKnown ? "Pin a different spot on floor plan" : "Pin location on floor plan"}
          </button>
        </div>

        ${state.error ? `<p class="rep-err" role="alert">${esc(state.error)}</p>` : ""}
        <button type="button" id="rep-next-2" class="btn wide rep-primary">Continue</button>
      `;

      body.querySelector("#rep-bldg").addEventListener("change", (e) => {
        state.buildingId = e.target.value;
        state.error = "";
        render();
      });
      body.querySelector("#rep-floor").addEventListener("input", (e) => { state.floorId = e.target.value.trim(); });
      body.querySelector("#rep-room").addEventListener("input", (e) => {
        state.roomId = e.target.value.trim();
        if (state.roomId && state.locationSource === "unknown") state.locationSource = "manual";
      });
      body.querySelector("#rep-pin-btn").addEventListener("click", () => {
        if (typeof startPinOnMap !== "function") return;
        overlay.hidden = true;
        startPinOnMap(state.buildingId, state.floorId, (picked) => {
          overlay.hidden = false;
          if (picked) {
            state.buildingId = picked.buildingId || state.buildingId;
            state.floorId = picked.floorId || state.floorId;
            state.floorName = picked.floorName || state.floorId;
            state.coords = picked.coords;
            state.locationSource = "manual";
            state.locationSummary = `Pin (${Math.round(picked.coords.x)}, ${Math.round(picked.coords.y)})`;
          }
          render();
        });
      });
      body.querySelector("#rep-next-2").addEventListener("click", () => {
        if (!state.coords && typeof resolveCoordsFallback === "function") {
          const resolved = resolveCoordsFallback(state.buildingId, state.floorId, state.roomId);
          if (resolved) {
            state.buildingId = resolved.buildingId || state.buildingId;
            state.floorId = resolved.floorId || state.floorId;
            state.coords = resolved.coords;
            if (state.locationSource === "unknown") state.locationSource = "manual";
          }
        }
        state.step = 3;
        state.error = "";
        render();
      });
      return;
    }

    if (state.step === 3) {
      titleEl.textContent = "Add details (optional)";
      subEl.textContent = `${state.categoryLabel} · Step 3 of 3`;
      body.innerHTML = `
        <div class="rep-field">
          <label for="rep-desc">What's wrong?</label>
          <textarea id="rep-desc" rows="3" maxlength="1000" placeholder="Optional details to help us fix it quickly...">${esc(state.description)}</textarea>
          <div id="rep-desc-count" class="sup-count">${state.description.length}/1000</div>
        </div>

        <label class="rep-toggle">
          <input id="rep-blocks" type="checkbox"${state.blocksNavigation ? " checked" : ""}>
          <span>This issue prevents me from navigating</span>
        </label>

        <div class="rep-photo-row">
          <label class="rep-photo-btn" for="rep-photo-input">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2zM12 17a4 4 0 100-8 4 4 0 000 8z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            <span>${state.imageDataUrl ? "Change photo" : "Add photo (camera / library)"}</span>
          </label>
          <input id="rep-photo-input" type="file" accept="image/png,image/jpeg,image/webp,image/*" capture="environment" hidden>
          ${state.imageDataUrl ? `
            <div class="rep-photo-preview">
              <img src="${state.imageDataUrl}" alt="Selected issue photo">
              <button type="button" id="rep-photo-clear" class="rep-photo-clear" aria-label="Remove photo">✕</button>
            </div>
          ` : ""}
        </div>

        ${state.error ? `<p class="rep-err" role="alert">${esc(state.error)}</p>` : ""}
        <button type="button" id="rep-submit" class="btn wide rep-primary"${state.submitting ? " disabled" : ""}>
          ${state.submitting ? "Submitting…" : "Submit report"}
        </button>
      `;

      const descEl = body.querySelector("#rep-desc");
      const countEl = body.querySelector("#rep-desc-count");
      descEl.addEventListener("input", () => {
        state.description = descEl.value;
        countEl.textContent = `${descEl.value.length}/1000`;
      });
      body.querySelector("#rep-blocks").addEventListener("change", (e) => {
        state.blocksNavigation = e.target.checked;
      });
      body.querySelector("#rep-photo-input").addEventListener("change", (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (!file.type.startsWith("image/")) {
          state.error = "Please choose an image file (PNG, JPG, or WebP).";
          render();
          return;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          state.error = "Photo must be 5 MB or smaller.";
          render();
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          state.imageDataUrl = typeof reader.result === "string" ? reader.result : null;
          state.imageName = file.name;
          state.error = "";
          render();
        };
        reader.readAsDataURL(file);
      });
      const clearBtn = body.querySelector("#rep-photo-clear");
      if (clearBtn) {
        clearBtn.addEventListener("click", () => {
          state.imageDataUrl = null;
          state.imageName = "";
          render();
        });
      }
      body.querySelector("#rep-submit").addEventListener("click", submitReport);
      return;
    }

    // Step 4: Confirmation
    titleEl.textContent = "Report submitted";
    subEl.textContent = "";
    body.innerHTML = `
      <div class="fb-thanks">
        ${checkSvg()}
        <p class="fb-thanks-text">Thank you! Your report was submitted.</p>
        ${state.reportId ? `<p class="rep-ref">Reference ID: <code>${esc(state.reportId)}</code></p>` : ""}
        <div class="rep-done-actions">
          <button type="button" id="rep-another" class="btn ghost wide">Submit another report</button>
          <button type="button" id="rep-done" class="btn wide rep-primary">Done</button>
        </div>
      </div>
    `;
    body.querySelector("#rep-another").addEventListener("click", () => {
      resetState();
      render();
    });
    body.querySelector("#rep-done").addEventListener("click", closeModal);
  }

  async function submitReport() {
    if (state.submitting) return;
    if (POI_REQUIRED_CATS.has(state.category) && (!state.selectedPoiId || !state.coords)) {
      state.step = 2;
      state.error = state.category === "washroom_issue"
        ? "Please select an existing washroom to report."
        : "Please select an existing elevator or stairs to report.";
      render();
      return;
    }
    state.submitting = true;
    state.error = "";
    render();
    try {
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: state.category,
          category_group: state.categoryGroup,
          description: state.description.trim(),
          blocks_navigation: state.blocksNavigation,
          building_id: state.buildingId || null,
          floor_id: state.floorId || null,
          room_id: state.roomId || null,
          coord_x: state.coords ? state.coords.x : null,
          coord_y: state.coords ? state.coords.y : null,
          lng: state.coords ? state.coords.lng : null,
          lat: state.coords ? state.coords.lat : null,
          location_source: state.locationSource || "unknown",
          destination: state.destination || null,
          route_info: state.routeInfo || null,
          image_data: state.imageDataUrl || null,
          app_version: state.appVersion || null,
          timestamp: new Date().toISOString(),
        }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      state.reportId = data.report_id || null;
      const nowIso = new Date().toISOString();
      const createdReport = data.report || (state.buildingId && state.coords ? {
        report_id: state.reportId || ("local-" + Date.now()),
        category: state.category,
        category_group: state.categoryGroup,
        description: state.description.trim(),
        blocks_navigation: state.blocksNavigation,
        building_id: state.buildingId,
        floor_id: state.floorId || "1",
        room_id: state.roomId || null,
        coord_x: state.coords.x,
        coord_y: state.coords.y,
        lng: state.coords.lng,
        lat: state.coords.lat,
        created_at: nowIso,
        expires_at: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
        confirmations: 0,
        dismissals: 0,
      } : null);
      if (createdReport) onReportCreated?.(createdReport);
      state.submitting = false;
      state.step = 4;
      render();
    } catch {
      state.submitting = false;
      state.error = "Couldn't submit right now. Please check your connection and try again.";
      render();
    }
  }

  function openModal() {
    if (overlay) return;
    prevFocus = document.activeElement;
    resetState();
    overlay = document.createElement("div");
    overlay.className = "rep-overlay";
    overlay.innerHTML = `
      <div class="rep-sheet" role="dialog" aria-modal="true" aria-labelledby="rep-title">
        <div class="rep-handle" aria-hidden="true"></div>
        <div class="rep-head">
          <button class="rep-back" type="button" aria-label="Back" hidden>${backSvg()}</button>
          <div class="rep-head-text">
            <h2 id="rep-title" class="rep-title"></h2>
            <p class="rep-sub"></p>
          </div>
          <button class="rep-close" type="button" aria-label="Close report">${closeSvg()}</button>
        </div>
        <div class="rep-progress" aria-hidden="true"></div>
        <div class="rep-body"></div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".rep-close").addEventListener("click", closeModal);
    overlay.querySelector(".rep-back").addEventListener("click", () => {
      if (state.step > 1 && state.step < 4) {
        state.step -= 1;
        state.error = "";
        render();
      }
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) closeModal();
    });
    document.addEventListener("keydown", onKeyDown);
    render();
    requestAnimationFrame(() => overlay && overlay.classList.add("is-open"));
    overlay.querySelector(".rep-close").focus();
  }

  trigger.addEventListener("click", openModal);
}
