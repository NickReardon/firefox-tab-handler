import {
  canReopen,
  getAutosaveEnabled,
  getAutosaves,
  getAutosaveSession,
} from "./autosave.js";
import { downloadJson } from "./portable.js";
import { getSavedTabs, SAVED_TABS_KEY } from "./saved-tabs.js";

export function sortEntries(entries) {
  return Object.entries(entries)
    .sort(([, a], [, b]) => b.createdAt.localeCompare(a.createdAt));
}

export function entryLabel(entry) {
  return entry.name || "Unnamed group";
}

export function deleteWarning(entry) {
  const count = entry.tabs.length;
  return `Delete "${entryLabel(entry)}" and its ${count} saved tab${count === 1 ? "" : "s"}? This cannot be undone.`;
}

function showStatus(message, role = "status") {
  const status = document.querySelector("#status");
  status.setAttribute("role", role);
  status.textContent = message;
}

function renderEntry(id, entry) {
  const row = document.querySelector("#entry-template").content.firstElementChild.cloneNode(true);
  const name = row.querySelector(".entry-name");
  const count = entry.tabs.length;

  row.dataset.entryId = id;
  row.style.borderLeftColor = entry.color ?? "";
  name.value = entry.name;
  name.placeholder = entryLabel(entry);
  row.querySelector(".entry-summary").textContent =
    `${count} tab${count === 1 ? "" : "s"}, saved ${new Date(entry.createdAt).toLocaleString()}`;

  for (const tab of entry.tabs) {
    const item = document.createElement("li");
    item.textContent = tab.title;
    item.title = tab.url;
    row.querySelector(".entry-tabs").append(item);
  }

  name.addEventListener("change", () => {
    if (!name.value.trim()) {
      name.value = entry.name;
      return;
    }
    runAction(row, { type: "saved:rename", id, name: name.value }, () => "Renamed.");
  });
  row.querySelector(".restore-entry").addEventListener("click", async () => {
    const { id: windowId } = await browser.windows.getCurrent();
    await runAction(
      row,
      { type: "saved:restore", id, windowId },
      ({ restoredTabs }) => `Restored ${restoredTabs} tab${restoredTabs === 1 ? "" : "s"}.`,
    );
  });
  row.querySelector(".delete-entry").addEventListener("click", async () => {
    if (window.confirm(deleteWarning(entry))) {
      await runAction(row, { type: "saved:delete", id }, () => "Deleted.");
    }
  });
  return row;
}

async function runAction(row, message, describe) {
  const controls = row.querySelectorAll("button, input");
  controls.forEach((control) => { control.disabled = true; });

  try {
    showStatus(describe(await browser.runtime.sendMessage(message)));
  } catch (error) {
    showStatus(error.message, "alert");
  } finally {
    controls.forEach((control) => { control.disabled = false; });
  }
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function autosaveSummary({ capturedAt, sessionId, windows }, currentSessionId) {
  const tabCount = windows.reduce((count, { tabs }) => count + tabs.length, 0);
  const session = sessionId === currentSessionId ? "this session" : "earlier session";
  return `${new Date(capturedAt).toLocaleString()}: ${plural(windows.length, "window")}, ${plural(tabCount, "tab")} (${session})`;
}

export function autosaveTabLabel(tab, groups) {
  const notes = [
    tab.pinned ? "pinned" : undefined,
    tab.group === undefined ? undefined : `group: ${groups[tab.group].name || "unnamed"}`,
    canReopen(tab) ? undefined : `not restored: ${tab.container ? `container tab, ${tab.url}` : tab.url}`,
  ].filter(Boolean);
  return notes.length ? `${tab.title} (${notes.join(", ")})` : tab.title;
}

// Sends the windows shown here rather than an ID, because a newer copy may have
// replaced this one since the page was drawn.
function restoreWindows(row, windows) {
  return runAction(row, { type: "autosave:restore", windows }, (result) =>
    `Restored ${plural(result.restoredTabs, "tab")} in ${plural(result.restoredWindows, "window")}.` +
      (result.skippedTabs ? ` ${plural(result.skippedTabs, "tab")} could not be reopened.` : ""));
}

function renderAutosave(autosave, currentSessionId) {
  const row = document.querySelector("#autosave-template").content.firstElementChild.cloneNode(true);

  row.dataset.entryId = autosave.id;
  row.querySelector(".autosave-summary").textContent = autosaveSummary(autosave, currentSessionId);
  row.querySelector(".restore-all").addEventListener("click", () =>
    restoreWindows(row, autosave.windows));

  autosave.windows.forEach((window, index) => {
    const item = document.querySelector("#autosave-window-template").content.firstElementChild.cloneNode(true);
    item.querySelector(".window-summary").textContent =
      `Window ${index + 1}, ${plural(window.tabs.length, "tab")}`;
    item.querySelector(".restore-window").addEventListener("click", () =>
      restoreWindows(row, [window]));

    for (const tab of window.tabs) {
      const tabItem = document.createElement("li");
      tabItem.textContent = autosaveTabLabel(tab, window.groups);
      tabItem.title = tab.url;
      item.querySelector(".entry-tabs").append(tabItem);
    }
    row.querySelector(".autosave-windows").append(item);
  });
  return row;
}

function openEntryIds(list) {
  return new Set(
    [...list.querySelectorAll("details[open]")]
      .map((details) => details.closest(".saved-entry").dataset.entryId),
  );
}

async function renderAutosaves() {
  try {
    const [enabled, autosaves, currentSessionId] = await Promise.all([
      getAutosaveEnabled(browser),
      getAutosaves(browser),
      getAutosaveSession(browser),
    ]);
    const list = document.querySelector("#autosaves");
    const toggle = document.querySelector("#autosave-enabled");
    const openIds = openEntryIds(list);
    const rows = autosaves.map((autosave) => renderAutosave(autosave, currentSessionId));

    for (const row of rows) {
      row.querySelector("details").open = openIds.has(row.dataset.entryId);
    }
    list.replaceChildren(...rows);
    document.querySelector("#autosave-empty").hidden = rows.length > 0;
    toggle.checked = enabled;
    toggle.disabled = false;
  } catch (error) {
    showStatus(`Could not load autosaved windows: ${error.message}`, "alert");
  }
}

async function render() {
  try {
    const { entries } = await getSavedTabs(browser);
    const list = document.querySelector("#entries");
    const openIds = openEntryIds(list);
    const rows = sortEntries(entries).map(([id, entry]) => renderEntry(id, entry));

    for (const row of rows) {
      row.querySelector("details").open = openIds.has(row.dataset.entryId);
    }
    list.replaceChildren(...rows);
    document.querySelector("#empty").hidden = rows.length > 0;
    document.querySelector("#export-saved").disabled = rows.length === 0;
  } catch (error) {
    showStatus(`Could not load saved tabs: ${error.message}`, "alert");
  }
}

if (typeof document !== "undefined") {
  document.querySelector("#export-saved").addEventListener("click", async () => {
    try {
      downloadJson("firefox-tab-organizer-saved-tabs.json", await getSavedTabs(browser));
      showStatus("Saved tabs exported.");
    } catch (error) {
      showStatus(`Could not export saved tabs: ${error.message}`, "alert");
    }
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[SAVED_TABS_KEY]) {
      render();
    }
  });
  document.querySelector("#autosave-enabled").addEventListener("change", async ({ target }) => {
    const enabled = target.checked;

    if (!enabled && !window.confirm("Turn off autosave and delete its copies? This cannot be undone.")) {
      target.checked = true;
      return;
    }

    target.disabled = true;
    try {
      await browser.runtime.sendMessage({ type: "autosave:set-enabled", enabled });
      showStatus(`Autosave turned ${enabled ? "on" : "off"}.`);
    } catch (error) {
      showStatus(`Could not change autosave: ${error.message}`, "alert");
    }
    await renderAutosaves();
  });
  // Copies change every few seconds while browsing, so the list refreshes when
  // the page is shown instead of moving under the pointer.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      renderAutosaves();
    }
  });
  render();
  renderAutosaves();
}
