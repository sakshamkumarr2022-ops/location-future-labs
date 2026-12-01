// Unified Help popup (Report a bug / Complaint / Something else).

function closeSvg() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
}

function checkSvg() {
  return `<svg class="fb-check" viewBox="0 0 52 52" aria-hidden="true"><circle class="fb-check-circle" cx="26" cy="26" r="23"/><path class="fb-check-mark" d="M15 27l7 7 15-16"/></svg>`;
}

function isValidEmail(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

const MSG_PLACEHOLDERS = {
  bug: "What went wrong? What were you trying to do?",
  complaint: "Tell us what happened.",
  other: "How can we help?",
};

let activeModal = null;

function closeActiveModal() {
  if (!activeModal) return;
  const { overlay, prevFocus, onKey } = activeModal;
  activeModal = null;
  document.removeEventListener("keydown", onKey);
  overlay.classList.remove("is-open");
  overlay.classList.add("is-closing");
  setTimeout(() => {
    overlay.remove();
    if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
  }, 180);
}

function openHelpModal(getContext) {
  if (activeModal) return;
  const prevFocus = document.activeElement;
  const overlay = document.createElement("div");
  overlay.className = "sup-overlay";
  overlay.innerHTML = `
    <div class="sup-card" role="dialog" aria-modal="true" aria-labelledby="sup-title">
      <button class="sup-close" type="button" aria-label="Close dialog">${closeSvg()}</button>
      <div class="sup-body">
        <h2 id="sup-title" class="sup-title">How can we help?</h2>
        <form id="help-form" novalidate>
          <div class="sup-field">
            <label for="help-type">What is this about?</label>
            <select id="help-type" required>
              <option value="" selected disabled>Choose one…</option>
              <option value="bug">Report a bug</option>
              <option value="complaint">Complaint</option>
              <option value="other">Something else</option>
            </select>
          </div>
          <div class="sup-field">
            <label for="help-email">Your email</label>
            <input id="help-email" type="email" autocomplete="email" placeholder="you@uwaterloo.ca">
            <p id="help-email-hint" class="sup-hint">We'll send a confirmation to this email and reply within 1–2 business days.</p>
          </div>
          <div class="sup-field">
            <label for="help-msg">Your message</label>
            <textarea id="help-msg" rows="4" maxlength="2000" required placeholder="How can we help?"></textarea>
            <div id="help-count" class="sup-count" aria-live="off">0/2000</div>
          </div>
          <p id="help-bug-hint" class="sup-hint" hidden>We'll include your current screen info to help us fix it.</p>
          <p id="help-err" class="sup-err" role="alert"></p>
          <button id="help-send" class="btn wide sup-submit" type="submit">Send</button>
        </form>
      </div>
    </div>
  `;

  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeActiveModal();
    }
  };
  document.body.appendChild(overlay);
  activeModal = { overlay, prevFocus, onKey };
  overlay.querySelector(".sup-close").addEventListener("click", closeActiveModal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeActiveModal();
  });
  document.addEventListener("keydown", onKey);
  requestAnimationFrame(() => overlay.classList.add("is-open"));

  const form = overlay.querySelector("#help-form");
  const typeEl = overlay.querySelector("#help-type");
  const emailEl = overlay.querySelector("#help-email");
  const emailHint = overlay.querySelector("#help-email-hint");
  const msgEl = overlay.querySelector("#help-msg");
  const countEl = overlay.querySelector("#help-count");
  const bugHint = overlay.querySelector("#help-bug-hint");
  const errEl = overlay.querySelector("#help-err");
  const sendBtn = overlay.querySelector("#help-send");

  typeEl.addEventListener("change", () => {
    const t = typeEl.value;
    const isBug = t === "bug";
    emailEl.required = !isBug;
    emailHint.textContent = isBug
      ? "Add your email if you'd like a reply."
      : "We'll send a confirmation to this email and reply within 1–2 business days.";
    msgEl.placeholder = MSG_PLACEHOLDERS[t] || MSG_PLACEHOLDERS.other;
    bugHint.hidden = !isBug;
    errEl.textContent = "";
  });

  msgEl.addEventListener("input", () => {
    countEl.textContent = `${msgEl.value.length}/2000`;
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    const kind = typeEl.value;
    const email = emailEl.value.trim();
    const message = msgEl.value.trim();

    if (!kind) {
      errEl.textContent = "Please choose what this is about.";
      typeEl.focus();
      return;
    }
    if (kind !== "bug" && !email) {
      errEl.textContent = "Please enter your email address.";
      emailEl.focus();
      return;
    }
    if (email && !isValidEmail(email)) {
      errEl.textContent = "Please enter a valid email address.";
      emailEl.focus();
      return;
    }
    if (!message) {
      errEl.textContent = "Please enter your message.";
      msgEl.focus();
      return;
    }

    sendBtn.disabled = true;
    try {
      const ctx = getContext();
      const isBug = kind === "bug";
      const res = await fetch(isBug ? "/api/bug" : "/api/help", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          isBug
            ? {
                description: message,
                email: email || null,
                building: ctx.building,
                floor: ctx.floor,
                route_from: ctx.route_from,
                route_to: ctx.route_to,
                qr_label: ctx.qr_label,
                page_url: location.href,
                user_agent: navigator.userAgent,
                screen: `${window.innerWidth}x${window.innerHeight}`,
                timestamp: new Date().toISOString(),
              }
            : {
                type: kind,
                email,
                message,
                building: ctx.building,
                page_url: location.href,
                user_agent: navigator.userAgent,
              }
        ),
      });
      if (!res.ok) throw new Error(String(res.status));
      const successText = email
        ? "Thanks! We've received your message. We'll reply by email within 1–2 business days."
        : "Thanks! We've received your message.";
      overlay.querySelector(".sup-body").innerHTML = `
        <div class="fb-thanks">
          ${checkSvg()}
          <p class="fb-thanks-text">${successText}</p>
        </div>
      `;
      setTimeout(() => {
        if (activeModal && activeModal.overlay === overlay) closeActiveModal();
      }, 2000);
    } catch {
      errEl.textContent = "Couldn't send, please try again.";
      sendBtn.disabled = false;
    }
  });

  typeEl.focus();
}

export function initSupport({ getContext } = {}) {
  const ctxFn = typeof getContext === "function" ? getContext : () => ({});
  const helpBtn = document.getElementById("help-btn");
  if (helpBtn) helpBtn.addEventListener("click", () => openHelpModal(ctxFn));
}
