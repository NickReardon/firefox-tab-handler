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

async function render() {
  try {
    const { entries } = await getSavedTabs(browser);
    const list = document.querySelector("#entries");
    const openIds = new Set(
      [...list.querySelectorAll("details[open]")]
        .map((details) => details.closest(".saved-entry").dataset.entryId),
    );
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
  render();
}
