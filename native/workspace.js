const byId = (id) => document.getElementById(id);
const input = byId("token");
const form = byId("search");
const results = byId("results");
const status = byId("status");
const notice = byId("notice");
const listing = byId("listing");
const reviewStatus = byId("relationship-status");
const pageSize = 10;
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
let view = "find";
const cursors = [];
let historyView;
let nextCursor;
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
  if (listing.inert && !message)
    message = "Review interrupted. Check the latest decision after unlocking.";
  pending?.abort();
  pending = null;
  token = input.value = "";
  manage = listing.inert = false;
  view = "find";
  cursors.length = 0;
  historyView = null;
  nextCursor = null;
  reviewStatus.value = "pending";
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
  const activity = view === "activity";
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

function browse(next = "find", message = "") {
  if (!here || !token || listing.inert || (next !== "find" && !manage)) return;
  clearRecord();
  view = next;
  listing.hidden = false;
  if (view !== "history") historyView = null;
  byId("views").hidden = !manage || !!historyView;
  byId("history-tools").hidden = !historyView;
  for (const button of byId("views").children)
    button.setAttribute("aria-pressed", String(button.id === view));
  form.hidden = byId("heading").hidden = view !== "find";
  byId("recent").hidden = view !== "activity";
  byId("relationship-tools").hidden = view !== "relationships";
  byId("pager").hidden = true;
  results.replaceChildren();
  if (view === "relationships" || historyView)
    return loadRelationships(message);
  const activity = view === "activity";
  results.setAttribute("aria-label", activity ? "Source versions" : "Passages");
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

function loadRelationships(message) {
  const filter = reviewStatus.value;
  const pages = historyView?.pages ?? cursors;
  const query = historyView
    ? { id: historyView.id, revision: pages.at(-1) }
    : { status: filter, limit: pageSize, before: pages.at(-1) };
  nextCursor = null;
  results.setAttribute(
    "aria-label",
    historyView ? "Relationship revisions" : "Relationships",
  );
  status.textContent =
    message + (historyView ? "Loading history…" : "Loading relationships…");
  post(
    historyView ? "/relationships/history" : "/relationships/search",
    query,
    ({ relationships, next }) => {
      if (!relationships.length && pages.length) {
        pages.pop();
        return loadRelationships(message);
      }
      results.replaceChildren(...relationships.map(relationship));
      nextCursor = next;
      byId("pager").hidden = !next && !pages.length;
      byId("previous").disabled = !pages.length;
      byId("next").disabled = !next;
      if (historyView) {
        status.textContent = relationships.length
          ? "Read only · Page " +
            (pages.length + 1) +
            " · Newest revision first"
          : "History is no longer available.";
        return;
      }
      status.textContent =
        message +
        (relationships.length
          ? "Page " + (pages.length + 1) + " · Newest decisions first"
          : "No " + filter + " relationships.");
    },
    () => {
      status.textContent = historyView
        ? "Could not load history. Return to relationships to refresh the list."
        : message +
          "Could not load relationships. Refresh the view to try again.";
    },
  );
}

function relationship(link) {
  const row = byId("relationship").content.cloneNode(true);
  for (const field of row.querySelectorAll("[data-field]"))
    field.textContent = link[field.dataset.field] ?? "Open-ended";
  if (historyView) {
    row.querySelector(".relationship-actions").remove();
    row.querySelector(".revision-info").hidden = false;
    row.querySelector(".historical").hidden = !link.superseded_at;
    return row;
  }
  row.querySelector(".history").addEventListener("click", () => {
    historyView = { id: link.id, pages: [] };
    showPage();
  });
  row
    .querySelector(".inspect")
    .addEventListener("click", () => openRecord(link.source_id));
  const allowed = {
    pending: ["approve", "reject", "correct"],
    approved: ["revoke", "correct"],
    rejected: ["correct"],
    revoked: [],
  }[link.status];
  for (const button of row.querySelectorAll("[data-action]")) {
    if (!allowed.includes(button.dataset.action)) button.remove();
    else button.addEventListener("click", () => review(link, button));
  }
  return row;
}

function review(link, button) {
  byId("review")?.remove();
  const action = button.dataset.action;
  const correct = action === "correct";
  const panel = byId("decision").content.firstElementChild.cloneNode(true);
  const fields = panel.querySelector("fieldset");
  fields.hidden = fields.disabled = !correct;
  if (correct) {
    for (const field of fields.elements) field.value = link[field.name] ?? "";
  }
  const [note, label] = {
    approve: [
      "This claim will appear in approved relationships.",
      "Confirm approval",
    ],
    reject: [
      "This claim will move to rejected relationships.",
      "Confirm rejection",
    ],
    revoke: [
      "Revocation is final. The relationship will no longer be approved.",
      "Confirm revocation",
    ],
    correct: [
      "This correction returns to pending and needs fresh approval.",
      "Save as pending",
    ],
  }[action];
  panel.querySelector("h2").textContent =
    button.textContent + " revision " + link.revision + "?";
  panel.querySelector("#decision-note").textContent = note;
  const cancel = panel.querySelector("#review-cancel");
  cancel.addEventListener("click", () => {
    panel.remove();
    button.focus();
  });
  const confirm = panel.querySelector("#review-confirm");
  confirm.textContent = label;
  confirm.addEventListener("click", () => {
    if (listing.inert || !panel.isConnected || !panel.reportValidity()) return;
    const request = { id: link.id, revision: link.revision, action };
    if (correct) {
      for (const field of fields.elements) {
        const value = field.value.trim();
        if (value || field.name !== "valid_until") request[field.name] = value;
      }
    }
    // Keep Lock outside the disabled list. An interrupted write may have
    // committed, so never offer to repeat it without fetching fresh revisions.
    listing.inert = true;
    confirm.textContent = "Saving…";
    function refresh(message) {
      listing.inert = false;
      browse("relationships", message);
      reviewStatus.focus();
    }
    post(
      "/relationships/review",
      request,
      () => {
        if (correct) {
          cursors.length = 0;
          reviewStatus.value = "pending";
        }
        refresh(
          correct ? "Correction saved for approval. " : "Decision saved. ",
        );
      },
      (code) => {
        if (correct && code === 400) {
          listing.inert = false;
          confirm.textContent = label;
          panel.querySelector('[role="alert"]').textContent =
            "Check names, distinct IDs and UTC dates. The end must follow the start.";
          confirm.focus();
        } else {
          refresh(
            code === 409
              ? "This relationship or its source changed. Review the latest version. "
              : "The decision could not be verified. Check its current status. ",
          );
        }
      },
    );
  });
  panel.addEventListener("submit", (event) => event.preventDefault());
  button.parentElement.after(panel);
  (correct ? fields.elements[0] : cancel).focus();
}

reviewStatus.addEventListener("change", () => {
  cursors.length = 0;
  browse("relationships");
});
byId("previous").addEventListener("click", () => {
  (historyView?.pages ?? cursors).pop();
  showPage();
});
byId("next").addEventListener("click", () => {
  if (!nextCursor) return;
  (historyView?.pages ?? cursors).push(nextCursor);
  showPage();
});
byId("history-back").addEventListener("click", () => {
  historyView = null;
  showPage();
});

function showPage() {
  browse(historyView ? "history" : "relationships");
  (historyView ? byId("history-back") : reviewStatus).focus();
}

const detail = byId("detail-status");
const forget = byId("forget");

function openRecord(id) {
  if (!manage) return;
  results.replaceChildren();
  listing.hidden = true;
  byId("inspector").hidden = false;
  byId("back").textContent =
    "← Back to " + (view === "find" ? "results" : view);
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
    ({ versions, deferred, relationships, turns, reminders, confirm }) => {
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
        (turns
          ? " It also removes " +
            turns +
            (turns === 1 ? " saved turn." : " saved turns.")
          : "") +
        (reminders
          ? " It also removes " +
            reminders +
            (reminders === 1 ? " linked reminder." : " linked reminders.")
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
        view,
        "Deleted " + versions + (versions === 1 ? " version. " : " versions. "),
      );
      byId(view).focus();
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
  browse(view);
  byId(view).focus();
});
for (const button of byId("views").children) {
  button.addEventListener("click", () => {
    if (button.id === "relationships") {
      cursors.length = 0;
      reviewStatus.value = "pending";
    }
    browse(button.id);
  });
}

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
