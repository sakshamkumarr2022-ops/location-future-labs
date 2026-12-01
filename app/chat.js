// Chat: turns the person's words into a Start and a Destination. It never writes directions;
// the app hands the result to the Route planner.

const OFF_CAMPUS = /\b(airport|downtown|toronto|kitchener|mall|plaza|home|hotel|restaurant|grocery|laurier|conestoga|hospital|go station|bus terminal|uptown)\b/i;
const STEP_FREE = /\b(wheel ?chair|step[- ]?free|no stairs|avoid(ing)? (the )?stairs|can'?t (use|do|take) (the )?stairs|accessible|stroller|crutches|walker|scooter)\b/i;
const NEAREST = [["washroom", /\b(wash ?room|bath ?room|toilet|rest ?room|loo)\b/i], ["elevator", /\b(elevator|lift)\b/i], ["exit", /\b(exit|way out|get out|leave the building|(go|get) outside)\b/i]];
const WC_TYPE = [["N", /\b(all[- ]gender|gender[- ]neutral|unisex|single[- ]use|family|accessible washroom)\b/i], ["W", /\b(wom[ae]n'?s?|ladies'?|female)\b/i], ["M", /\b(men'?s?|gents'?|male)\b/i]];
const ROOM = /\b(?:([A-Za-z]{1,3}\d?)[\s-]*)?(\d{4}[A-Za-z]?)\b/g;

/** Pattern-matching stand-in for the model. Same contract as the /api/chat endpoint. */
export function interpretLocal(messages, buildingCodes = []) {
  const out = { start: null, startBuilding: null, dest: null, destBuilding: null, nearest: null, washroomType: null, stepFree: null, outOfScope: false, reply: null };
  let asked = null; // which slot the assistant last asked for
  for (const m of messages) {
    if (m.role === "assistant") { asked = m.asked || null; continue; }
    const t = m.text;
    out.outOfScope = OFF_CAMPUS.test(t);
    if (STEP_FREE.test(t)) out.stepFree = true;
    // "elevator" as a need ("I need an elevator route") is step-free; as a place ("where is the elevator") is a destination
    for (const [kind, re] of NEAREST) if (re.test(t) && !(kind === "elevator" && STEP_FREE.test(t)) && !(kind === "exit" && OFF_CAMPUS.test(t))) { out.nearest = kind; out.dest = null; }
    const wc = WC_TYPE.find(([, re]) => re.test(t)); // "women" is tested before "men", which it contains
    if (wc && (out.nearest === "washroom" || asked === "washroomType")) out.washroomType = wc[0];
    for (const hit of t.matchAll(ROOM)) {
      const code = hit[1] && buildingCodes.includes(hit[1].toUpperCase()) ? hit[1].toUpperCase() : null;
      const before = t.slice(0, hit.index).toLowerCase().replace(/\b(room|rm|in|building)\b\s*$/g, "").trim();
      const slot = /\b(from|at|in|near|outside|beside|by|i'?m|i am|here is)$/.test(before) ? "start"
        : /\b(to|find|reach|for|towards?|where is|where's)$/.test(before) ? "dest"
        : asked || (out.start && !out.dest ? "dest" : !out.start && out.dest ? "start" : "dest");
      if (slot === "start") { out.start = hit[2].toUpperCase(); out.startBuilding = code; }
      else { out.dest = hit[2].toUpperCase(); out.destBuilding = code; out.nearest = null; }
    }
    asked = null;
  }
  return out;
}

/** Ask the endpoint; fall back to the stand-in when there is no model. */
export async function interpret(messages, buildingCodes) {
  try {
    const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: messages.map(({ role, text }) => ({ role, text })) }) });
    if (r.ok) return await r.json();
  } catch { /* offline or static server: stand-in below */ }
  return interpretLocal(messages, buildingCodes);
}
