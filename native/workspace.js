const byId = (id) => document.getElementById(id);
const input = byId("token");
const form = byId("search");
const results = byId("results");
const status = byId("status");
const notice = byId("notice");
const here =
  location.protocol === "http:" &&
  ["127.0.0.1", "localhost"].includes(location.hostname) &&
  window.top === window;
const date = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeZone: "UTC",
});
let token = "";
let pending;

function lock(message = "") {
  pending?.abort();
  pending = null;
  token = input.value = "";
  form.reset();
  results.replaceChildren();
  status.textContent = "";
  byId("workspace").hidden = byId("lock").hidden = true;
  byId("gate").hidden = false;
  input.disabled = byId("unlock").disabled = !here;
  notice.textContent = here
    ? message
    : "Open this page directly from your local Loom service.";
}

function passage(hit) {
  const item = byId("passage").content.cloneNode(true);
  const set = (selector, value) => {
    item.querySelector(selector).textContent = value;
  };
  set(".label", hit.kind);
  set("time", date.format(new Date(hit.starts)));
  set("h2", hit.title);
  set(".excerpt", hit.body);
  set(".key", hit.source_key);
  set("code", hit.source_id);
  set(".ordinal", hit.ordinal);
  set(".recorded", hit.recorded_at);
  set(".entities", hit.entities.join(", ") || "None");
  return item;
}

async function search() {
  if (!here || !token) return;
  const q = byId("q").value.trim();
  const entity = byId("entity").value.trim();
  const kind = byId("kind").value;
  const day = byId("asOf").value;
  const query = { q, limit: 20 };
  if (entity) query.entity = entity;
  if (kind) query.kind = kind;
  if (day) query.asOf = day + "T23:59:59.999Z";

  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  const opening = !byId("gate").hidden;
  results.replaceChildren();
  (opening ? notice : status).textContent = opening
    ? "Unlocking…"
    : "Searching…";
  try {
    const response = await fetch("/search", {
      method: "POST",
      mode: "same-origin",
      referrerPolicy: "same-origin",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "X-Loom-Workspace": "1",
      },
      body: JSON.stringify(query),
    });
    if (controller.signal.aborted) return;
    if (response.status === 401 || response.status === 403) {
      lock("Token rejected. Paste a valid search-only token.");
      input.focus();
      return;
    }
    if (!opening && response.status === 400) {
      status.textContent =
        "Check your search terms and filters, then try again.";
      return;
    }
    if (!response.ok) throw new Error();
    const { hits } = await response.json();
    if (controller.signal.aborted) return;
    results.replaceChildren(...hits.map(passage));
    byId("gate").hidden = true;
    byId("workspace").hidden = byId("lock").hidden = false;
    if (opening) byId("q").focus();

    const count =
      (hits.length === query.limit ? "Top " : "") +
      hits.length +
      (hits.length === 1 ? " passage" : " passages");
    const scope = day ? " · As of " + date.format(new Date(day)) + " UTC" : "";
    status.textContent = hits.length
      ? count + (q ? " · Ranked by relevance" : " · Newest first") + scope
      : q || entity || kind || day
        ? "No matches. Try fewer keywords or reset the filters." + scope
        : "No passages yet. Imported notes and documents will appear here.";
  } catch {
    if (controller.signal.aborted) return;
    const message =
      "Search unavailable. Check the local Loom service and try again.";
    if (opening) lock(message);
    else status.textContent = message;
  } finally {
    if (pending === controller) pending = null;
  }
}

function unlock() {
  token = input.value.trim();
  input.value = "";
  if (!/^[!-~]{32,1024}$/.test(token)) {
    lock("Paste the full search-only token.");
    input.focus();
    return;
  }
  input.disabled = byId("unlock").disabled = true;
  byId("lock").hidden = false;
  search();
}

byId("unlock").addEventListener("click", unlock);
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter") unlock();
});
byId("lock").addEventListener("click", () => {
  lock();
  input.focus();
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  search();
});
byId("clear").addEventListener("click", () => {
  form.reset();
  byId("q").focus();
  search();
});
window.addEventListener("pagehide", () => lock());
lock();
