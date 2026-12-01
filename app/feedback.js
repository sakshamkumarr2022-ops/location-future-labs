// Feedback popup: shown 5s after a route or AI answer (once per session, 7-day cooldown after submit).
// Use ?feedback=1 to open immediately for testing.

const STORAGE_FEEDBACK = "floornav_feedback";
const STORAGE_SUBMITTED_AT = "floornav_feedback_submitted_at";
const SESSION_SHOWN = "floornav_feedback_session";
const COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const RATING_LABELS = ["", "Poor", "Fair", "Good", "Very good", "Excellent!"];

const state = {
  getBuilding: () => null,
  isRouteActive: () => false,
  usedAI: false,
  usedDirections: false,
  shownThisSession: false,
  timer: null,
  autoCloseTimer: null,
  overlay: null,
  rating: 0,
  hoverRating: 0,
  prevFocus: null,
};

function safeRead(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeWrite(storage, key, value) {
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage errors (e.g. private browsing / disabled storage)
  }
}

function isSuppressed() {
  if (state.shownThisSession || safeRead(sessionStorage, SESSION_SHOWN) === "1") return true;
  const last = Number(safeRead(localStorage, STORAGE_SUBMITTED_AT));
  return Number.isFinite(last) && last > 0 && Date.now() - last < COOLDOWN_MS;
}

function markSessionShown() {
  state.shownThisSession = true;
  safeWrite(sessionStorage, SESSION_SHOWN, "1");
}

function saveFeedbackEntry(entry) {
  console.log("[FloorNav Feedback]", entry);
  try {
    const raw = localStorage.getItem(STORAGE_FEEDBACK);
    const list = raw ? JSON.parse(raw) : [];
    const next = Array.isArray(list) ? list : [];
    next.push(entry);
    localStorage.setItem(STORAGE_FEEDBACK, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  safeWrite(localStorage, STORAGE_SUBMITTED_AT, String(Date.now()));
  try {
    fetch("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry),
    }).catch(() => {});
  } catch {
    // Ignore network errors; localStorage fallback already saved
  }
}

function starSvg() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l2.9 5.88 6.49.94-4.7 4.58 1.11 6.47L12 17.3l-5.8 3.07 1.11-6.47-4.7-4.58 6.49-.94z"/></svg>`;
}

function closeSvg() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
}

function checkSvg() {
  return `<svg class="fb-check" viewBox="0 0 52 52" aria-hidden="true"><circle class="fb-check-circle" cx="26" cy="26" r="23"/><path class="fb-check-mark" d="M15 27l7 7 15-16"/></svg>`;
}

function closeModal() {
  if (!state.overlay) return;
  clearTimeout(state.autoCloseTimer);
  const el = state.overlay;
  state.overlay = null;
  document.removeEventListener("keydown", onKeyDown);
  el.classList.remove("is-open");
  el.classList.add("is-closing");
  setTimeout(() => {
    el.remove();
    if (state.prevFocus && typeof state.prevFocus.focus === "function") {
      state.prevFocus.focus();
    }
  }, 200);
}

function onKeyDown(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    closeModal();
  }
}

function openModal() {
  if (state.overlay) return;
  markSessionShown();
  clearTimeout(state.timer);
  state.timer = null;
  state.rating = 0;
  state.hoverRating = 0;
  state.prevFocus = document.activeElement;

  const overlay = document.createElement("div");
  overlay.id = "fb-overlay";
  overlay.innerHTML = `
    <div id="fb-card" role="dialog" aria-modal="true" aria-labelledby="fb-title">
      <button id="fb-close" type="button" aria-label="Close feedback">${closeSvg()}</button>
      <div id="fb-body">
        <h2 id="fb-title">How was your experience with WAYin?</h2>
        <div id="fb-stars" role="radiogroup" aria-label="Rating">
          ${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="fb-star" data-value="${n}" role="radio" aria-checked="false" aria-label="Rate ${n} out of 5 stars">${starSvg()}</button>`).join("")}
        </div>
        <p id="fb-rating-label" aria-live="polite"></p>
        <div class="fb-field">
          <label class="sr" for="fb-text">Additional feedback</label>
          <textarea id="fb-text" rows="3" maxlength="500" placeholder="Feedback would be appreciated!"></textarea>
          <div id="fb-count" aria-live="off">0/500</div>
        </div>
        <button id="fb-submit" class="btn wide" type="button" disabled>Submit</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  state.overlay = overlay;

  const card = overlay.querySelector("#fb-card");
  const closeBtn = overlay.querySelector("#fb-close");
  const starsWrap = overlay.querySelector("#fb-stars");
  const stars = [...overlay.querySelectorAll(".fb-star")];
  const ratingLabel = overlay.querySelector("#fb-rating-label");
  const textarea = overlay.querySelector("#fb-text");
  const counter = overlay.querySelector("#fb-count");
  const submitBtn = overlay.querySelector("#fb-submit");

  const renderStars = () => {
    const active = state.hoverRating || state.rating;
    stars.forEach((btn, idx) => {
      const val = idx + 1;
      btn.classList.toggle("is-filled", val <= active);
      btn.setAttribute("aria-checked", String(val === state.rating));
    });
    ratingLabel.textContent = RATING_LABELS[active] || "";
    submitBtn.disabled = state.rating < 1;
  };

  const selectRating = (val) => {
    state.rating = val;
    renderStars();
  };

  stars.forEach((btn) => {
    const val = Number(btn.dataset.value);
    btn.addEventListener("pointerenter", (e) => {
      if (e.pointerType === "mouse") {
        state.hoverRating = val;
        renderStars();
      }
    });
    btn.addEventListener("click", () => selectRating(val));
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = Math.min(5, (state.rating || val) + 1);
        selectRating(next);
        stars[next - 1].focus();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
        e.preventDefault();
        const prev = Math.max(1, (state.rating || val) - 1);
        selectRating(prev);
        stars[prev - 1].focus();
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectRating(val);
      }
    });
  });

  starsWrap.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse") {
      state.hoverRating = 0;
      renderStars();
    }
  });

  textarea.addEventListener("input", () => {
    counter.textContent = `${textarea.value.length}/500`;
  });

  submitBtn.addEventListener("click", () => {
    if (state.rating < 1) return;
    const trimmed = textarea.value.trim();
    saveFeedbackEntry({
      rating: state.rating,
      feedbackText: trimmed.length ? trimmed : "",
      timestamp: new Date().toISOString(),
      building: state.getBuilding() || null,
      usedAI: state.usedAI,
      usedDirections: state.usedDirections,
    });
    const body = card.querySelector("#fb-body");
    body.innerHTML = `
      <div class="fb-thanks">
        ${checkSvg()}
        <p class="fb-thanks-text">Thanks for your feedback! 💛</p>
      </div>
    `;
    state.autoCloseTimer = setTimeout(closeModal, 2000);
  });

  closeBtn.addEventListener("click", closeModal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeModal();
  });
  document.addEventListener("keydown", onKeyDown);

  requestAnimationFrame(() => overlay.classList.add("is-open"));
  closeBtn.focus();
}

function isTyping(since = 0) {
  const el = document.activeElement;
  if (!el) return false;
  const isField = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
  if (!isField) return false;
  const recentActivity = Math.max(state.lastInputAt || 0, state.lastInputPointerAt || 0);
  if (recentActivity > since) return true;
  return Date.now() - recentActivity < 4000;
}

function scheduleFeedback(delayMs, { allowActiveRoute = false } = {}) {
  if (state.overlay || isSuppressed()) return;
  clearTimeout(state.timer);
  const scheduledAt = Date.now();
  const attempt = () => {
    state.timer = null;
    if (state.overlay || isSuppressed()) return;
    if (!allowActiveRoute && state.isRouteActive()) return;
    if (isTyping(scheduledAt)) {
      state.timer = setTimeout(attempt, 2000);
      return;
    }
    openModal();
  };
  state.timer = setTimeout(attempt, delayMs);
}

export function trackFeedbackTrigger(source) {
  if (source === "ai") {
    state.usedAI = true;
    if (!state.isRouteActive()) scheduleFeedback(30000, { allowActiveRoute: false });
    return;
  }
  if (source === "directions") {
    state.usedDirections = true;
    state.routeStartedAt = Date.now();
    clearTimeout(state.timer);
    state.timer = null;
    return;
  }
  if (source === "arrive") {
    state.usedDirections = true;
    scheduleFeedback(1500, { allowActiveRoute: true });
    return;
  }
  if (source === "end") {
    state.usedDirections = true;
    if (!state.routeStartedAt || Date.now() - state.routeStartedAt < 20000) return;
    scheduleFeedback(1500, { allowActiveRoute: false });
    return;
  }
  if (source === "rate") {
    state.usedDirections = true;
    clearTimeout(state.timer);
    state.timer = null;
    markSessionShown();
  }
}

export function initFeedback({ getBuilding, isRouteActive } = {}) {
  if (typeof getBuilding === "function") state.getBuilding = getBuilding;
  if (typeof isRouteActive === "function") state.isRouteActive = isRouteActive;
  if (!state.listeningInput) {
    state.listeningInput = true;
    document.addEventListener("input", () => { state.lastInputAt = Date.now(); }, true);
    document.addEventListener("pointerdown", (e) => {
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) {
        state.lastInputPointerAt = Date.now();
      }
    }, true);
  }
  const params = new URLSearchParams(location.search);
  if (params.get("feedback") === "1") {
    openModal();
  }
}
