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
let manage = false;
let activity = false;
let target;
let confirmation;

function clearRecord() {
  target = confirmation = null;
  byId("back").disabled = false;
  byId("inspector").hidden = byId("record").hidden = true;
  byId("preview").hidden = byId("provider").hidden = true;
  byId("provider").open = false;
  byId("forget").hidden = byId("forget").disabled = false;
  byId("cancel").disabled = byId("confirm").disabled = false;
  for (const id of [
    "detail-status",
    "source-version",
    "source-title",
    "source-key",
    "source-id",
    "source-date",
    "source-entities",
    "original",
    "impact",
    "bytes",
  ])
    byId(id).textContent = "";
}

function lock(message = "") {
  pending?.abort();
  pending = null;
  token = input.value = "";
  manage = activity = false;
  clearRecord();
  form.reset();
  results.replaceChildren();
  status.textContent = "";
  byId("mode").textContent = "Local archive";
  byId("workspace").hidden = byId("lock").hidden = byId("views").hidden = true;
  byId("gate").hidden = false;
  input.disabled = byId("unlock").disabled = !here;
  notice.textContent = here
    ? message
    : "Open this page directly from your local Loom service.";
}

// A response only owns the current view until the next action or lock.
async function post(path, body, done, fail) {
  if (!here || !token || (path !== "/search" && !manage)) return;
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  try {
    const response = await fetch(path, {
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
      body: JSON.stringify(body),
    });
    if (pending !== controller) return;
    if (response.status === 401 || response.status === 403) {
      lock("Token rejected. Paste a valid workspace token.");
      input.focus();
      return;
    }
    if (!response.ok) return fail(response.status);
    const data = await response.json();
    if (pending === controller) done(data, response.headers);
  } catch {
    if (pending === controller) fail();
  } finally {
    if (pending === controller) pending = null;
  }
}

function row(hit) {
  const item = byId(activity ? "version" : "passage").content.cloneNode(true);
  const set = (selector, value) => {
    item.querySelector(selector).textContent = value;
  };
  set(".label", hit.kind);
  set("time", date.format(new Date(activity ? hit.recorded_at : hit.starts)));
  set("h2", hit.title);
  set(".key", hit.source_key);
  if (activity) {
    set(
      ".version-info",
      (hit.superseded_at ? "Earlier version" : "Current version") +
        " · " +
        hit.recorded_at.slice(11, 19) +
        " UTC · " +
        hit.passages +
        (hit.passages === 1 ? " passage" : " passages"),
    );
  } else {
    set(".excerpt", hit.body);
    set("code", hit.source_id);
    set(".ordinal", hit.ordinal);
    set(".starts", hit.starts);
    set(".recorded", hit.recorded_at);
    set(".entities", hit.entities.join(", ") || "None");
  }
  if (manage) {
    const inspect = document.createElement("button");
    inspect.className = "inspect link";
    inspect.textContent = "View original";
    inspect.addEventListener("click", () => openRecord(hit.source_id));
    item.querySelector("article").append(inspect);
  }
  return item;
}

function browse(recent = false, message = "") {
  if (!here || !token || (recent && !manage)) return;
  clearRecord();
  activity = recent;
  byId("listing").hidden = false;
  byId("find").setAttribute("aria-pressed", String(!activity));
  byId("activity").setAttribute("aria-pressed", String(activity));
  form.hidden = byId("heading").hidden = activity;
  byId("recent").hidden = !activity;
  results.setAttribute("aria-label", activity ? "Source versions" : "Passages");
  results.replaceChildren();
  const opening = !byId("gate").hidden;
  if (opening) notice.textContent = "Unlocking…";
  else status.textContent = activity ? "Loading activity…" : "Searching…";
  if (activity) {
    post(
      "/activity",
      {},
      ({ items }) => {
        results.replaceChildren(...items.map(row));
        status.textContent =
          message +
          (items.length
            ? "Latest source versions · Newest first · Up to 30"
            : "No activity yet.");
      },
      () => {
        status.textContent =
          message + "Recent activity unavailable. Try again.";
      },
    );
    return;
  }
  const q = byId("q").value.trim();
  const entity = byId("entity").value.trim();
  const kind = byId("kind").value;
  const day = byId("asOf").value;
  const query = { q, limit: 20 };
  if (entity) query.entity = entity;
  if (kind) query.kind = kind;
  if (day) query.asOf = day + "T23:59:59.999Z";

  post(
    "/search",
    query,
    ({ hits }, headers) => {
      manage = headers.get("X-Loom-Manage") === "1";
      byId("views").hidden = !manage;
      byId("mode").textContent = manage
        ? "Local · Manage"
        : "Local · Read only";
      results.replaceChildren(...hits.map(row));
      byId("gate").hidden = true;
      byId("workspace").hidden = byId("lock").hidden = false;
      if (opening) byId("q").focus();

      const count =
        (hits.length === query.limit ? "Top " : "") +
        hits.length +
        (hits.length === 1 ? " passage" : " passages");
      const scope = day
        ? " · As of " + date.format(new Date(day)) + " UTC"
        : "";
      status.textContent =
        message +
        (hits.length
          ? count + (q ? " · Ranked by relevance" : " · Newest first") + scope
          : q || entity || kind || day
            ? "No matches. Try fewer keywords or reset the filters." + scope
            : "No passages yet. Imported notes, documents and chats will appear here.");
    },
    (code) => {
      const error =
        code === 400
          ? "Check your search terms and filters, then try again."
          : "Search unavailable. Check the local Loom service and try again.";
      if (opening) lock(error);
      else status.textContent = message + error;
    },
  );
}

const detail = byId("detail-status");
const forget = byId("forget");

function openRecord(id) {
  if (!manage) return;
  results.replaceChildren();
  byId("listing").hidden = true;
  byId("inspector").hidden = false;
  byId("back").textContent = activity
    ? "← Back to activity"
    : "← Back to results";
  byId("back").focus();
  detail.textContent = "Loading original…";
  post(
    "/original",
    { id },
    (source) => {
      const {
        original,
        kind,
        source_key: key,
        recorded_at,
        superseded_at,
      } = source;
      target = { kind, key };
      byId("source-title").textContent = original.title || key;
      byId("source-version").textContent =
        kind +
        " · " +
        (superseded_at ? "Ended " + superseded_at : "Current version");
      byId("source-key").textContent = key;
      byId("source-id").textContent = source.id;
      byId("source-date").textContent = recorded_at;
      byId("source-entities").textContent =
        original.entities.join(", ") || "None";
      byId("original").textContent = original.raw;
      byId("provider").hidden = !original.provider_raw;
      byId("bytes").textContent = original.provider_raw || "";
      byId("record").hidden = false;
      detail.textContent = "";
    },
    (code) => {
      detail.textContent =
        code === 404
          ? "This version is no longer available."
          : "Could not load the original.";
    },
  );
}

function cancelPreview(message = "") {
  confirmation = null;
  byId("preview").hidden = true;
  byId("impact").textContent = "";
  forget.hidden = forget.disabled = false;
  byId("cancel").disabled = byId("confirm").disabled = false;
  detail.textContent = message;
  forget.focus();
}

forget.addEventListener("click", () => {
  if (!manage || !target) return;
  forget.disabled = true;
  detail.textContent = "Checking affected versions…";
  post(
    "/forget",
    target,
    ({ versions, deferred, relationships, confirm }) => {
      confirmation = confirm;
      byId("impact").textContent =
        "This removes " +
        versions +
        (versions === 1 ? " version" : " versions") +
        " and all associated passages from the local archive." +
        (relationships
          ? " It also removes " +
            relationships +
            (relationships === 1 ? " relationship." : " relationships.")
          : "") +
        (deferred ? " The pending retry will be cancelled." : "") +
        (target.key.startsWith("loom-sync:")
          ? " Future syncs will skip this source."
          : "");
      forget.hidden = true;
      byId("preview").hidden = false;
      detail.textContent = "";
      byId("cancel").focus();
    },
    () =>
      cancelPreview(
        "Could not preview deletion. Refresh the list and try again.",
      ),
  );
});

byId("cancel").addEventListener("click", () => cancelPreview());
byId("confirm").addEventListener("click", () => {
  if (!manage || !target || !confirmation) return;
  byId("confirm").disabled = byId("cancel").disabled = true;
  byId("back").disabled = true;
  const confirm = confirmation;
  confirmation = null;
  detail.textContent = "Deleting source…";
  post(
    "/forget",
    { ...target, confirm },
    ({ deleted, versions }) => {
      if (!deleted) throw new Error();
      browse(
        activity,
        "Deleted " + versions + (versions === 1 ? " version. " : " versions. "),
      );
      byId(activity ? "activity" : "find").focus();
    },
    (code) => {
      byId("back").disabled = false;
      cancelPreview(
        code === 409
          ? "This source changed. Preview deletion again."
          : "Deletion could not be verified. Refresh the list before trying again.",
      );
    },
  );
});
byId("back").addEventListener("click", () => {
  browse(activity);
  byId(activity ? "activity" : "find").focus();
});
byId("find").addEventListener("click", () => browse());
byId("activity").addEventListener("click", () => browse(true));

function unlock() {
  token = input.value.trim();
  input.value = "";
  if (!/^[!-~]{32,1024}$/.test(token)) {
    lock("Paste the full workspace token.");
    input.focus();
    return;
  }
  input.disabled = byId("unlock").disabled = true;
  byId("lock").hidden = false;
  browse();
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
  browse();
});
byId("clear").addEventListener("click", () => {
  form.reset();
  byId("q").focus();
  browse();
});
window.addEventListener("pagehide", () => lock());
lock();
