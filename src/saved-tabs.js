import { createDebugLogger } from "./logger.js";
import { createQueue } from "./queue.js";

const NO_GROUP = -1;
const DEFAULT_CONTAINER = "firefox-default";
const DOCUMENT_VERSION = 1;
const DEVICE_ID_KEY = "savedTabsDeviceId";

export const SAVED_TABS_KEY = "savedTabs";

// Saves, restores, renames, and deletes all rewrite one stored document, so
// they run one at a time. Only the background script may call the functions
// that write, because each extension page has its own copy of this queue.
const runExclusive = createQueue();

// See docs/saved-tabs.md for the format and the sync rules it is built for.
export async function getSavedTabs(api) {
  const { [SAVED_TABS_KEY]: saved } = await api.storage.local.get(SAVED_TABS_KEY);

  if (saved === undefined) {
    return { version: DOCUMENT_VERSION, entries: {}, deleted: [] };
  }
  if (saved?.version !== DOCUMENT_VERSION) {
    throw new Error(`Unsupported saved tabs version ${saved?.version}.`);
  }

  return saved;
}

export function saveSelectedTabs(api, windowId, tabIds) {
  const selectedIds = new Set(tabIds);

  return saveTabs(api, windowId, (tab) => selectedIds.has(tab.id), (tabs) => [tabs]);
}

export function saveGroup(api, windowId, groupId) {
  return saveTabs(api, windowId, (tab) => tab.groupId === groupId, (tabs) => [tabs]);
}

// Each native group becomes its own entry. Loose tabs share one entry.
export function saveWindow(api, windowId) {
  return saveTabs(api, windowId, () => true, (tabs) => [
    ...Map.groupBy(tabs, (tab) => tab.groupId ?? NO_GROUP).values(),
  ]);
}

// Firefox does not let extensions open file: and most about: pages.
export function isWebUrl(url) {
  return /^https?:/i.test(url ?? "");
}

export function isDefaultContainer(tab) {
  return (tab.cookieStoreId ?? DEFAULT_CONTAINER) === DEFAULT_CONTAINER;
}

// Pinned tabs stay put, as they do when sorting. Hidden tabs belong to another
// extension. Container tabs need the cookies permission to reopen.
export function canSaveTab(tab) {
  return !tab.pinned &&
    !tab.hidden &&
    isDefaultContainer(tab) &&
    isWebUrl(tab.url);
}

function saveTabs(api, windowId, isIncluded, splitIntoEntries) {
  return runExclusive(async () => {
    const log = await createDebugLogger(api);
    const tabs = (await api.tabs.query({ windowId })).filter(isIncluded);
    const savable = tabs.filter(canSaveTab);

    if (!savable.length) {
      throw new Error("None of these tabs can be saved.");
    }

    const [saved, deviceId, groups] = await Promise.all([
      getSavedTabs(api),
      getDeviceId(api),
      api.tabGroups.query({ windowId }),
    ]);
    const groupsById = new Map(groups.map((group) => [group.id, group]));
    const createdAt = new Date().toISOString();
    const entries = splitIntoEntries(savable).map((entryTabs) => [
      crypto.randomUUID(),
      createEntry(entryTabs, groupsById, createdAt, deviceId),
    ]);

    await writeSavedTabs(api, {
      ...saved,
      entries: { ...saved.entries, ...Object.fromEntries(entries) },
    });
    log("saved:stored", { entryCount: entries.length, tabCount: savable.length });

    const closedTabs = await closeSavedTabs(api, windowId, savable);
    const result = {
      savedEntries: entries.length,
      savedTabs: savable.length,
      leftOpen: tabs.length - closedTabs,
    };
    log("saved:tabs-closed", result);
    return result;
  });
}

function createEntry(tabs, groupsById, createdAt, deviceId) {
  const sameGroup = tabs.every((tab) => tab.groupId === tabs[0].groupId);
  const group = sameGroup ? groupsById.get(tabs[0].groupId) : undefined;

  return {
    name: group ? (group.title ?? "") : defaultName(tabs),
    color: group?.color ?? null,
    createdAt,
    revision: 1,
    revisedBy: deviceId,
    tabs: tabs.map((tab) => ({ url: tab.url, title: tab.title || tab.url })),
  };
}

function defaultName(tabs) {
  return tabs.length === 1 ? tabs[0].title || tabs[0].url : `${tabs.length} tabs`;
}

// Runs only after the entries are stored. A tab that navigated in the meantime
// stays open, because its current page was not saved.
async function closeSavedTabs(api, windowId, savedTabs) {
  const savedUrls = new Map(savedTabs.map((tab) => [tab.id, tab.url]));
  const liveTabs = await api.tabs.query({ windowId });
  const closing = liveTabs.filter((tab) => savedUrls.get(tab.id) === tab.url);
  const closingIds = new Set(closing.map((tab) => tab.id));

  // Firefox closes a window along with its last visible tab.
  if (closing.length && liveTabs.every((tab) => tab.hidden || closingIds.has(tab.id))) {
    await api.tabs.create({ windowId });
  }

  await api.tabs.remove([...closingIds]);
  return closing.length;
}

// Tabs open discarded, so a page loads only when its tab is first selected.
export function restoreSavedEntry(api, id, windowId) {
  return runExclusive(async () => {
    const log = await createDebugLogger(api);
    const saved = await getSavedTabs(api);
    const entry = requireEntry(saved, id);
    const tabIds = [];

    try {
      for (const { url, title } of entry.tabs) {
        const tab = await api.tabs.create({
          windowId,
          url,
          title,
          active: false,
          discarded: true,
        });
        tabIds.push(tab.id);
      }
      if (entry.color !== null) {
        const groupId = await api.tabs.group({
          tabIds,
          createProperties: { windowId },
        });
        await api.tabGroups.update(groupId, { title: entry.name, color: entry.color });
      }
    } catch (error) {
      await api.tabs.remove(tabIds).catch(() => {});
      log("saved:restore-failed", { tabCount: entry.tabs.length, message: error.message });
      throw new Error(`The entry was kept because a tab could not be opened: ${error.message}`);
    }

    await writeSavedTabs(api, withoutEntry(saved, id));
    log("saved:restored", { tabCount: tabIds.length });
    return { restoredTabs: tabIds.length };
  });
}

export function renameSavedEntry(api, id, name) {
  return runExclusive(async () => {
    const trimmed = typeof name === "string" ? name.trim() : "";

    if (!trimmed) {
      throw new Error("Enter a name for the saved tabs.");
    }

    const [saved, deviceId] = await Promise.all([getSavedTabs(api), getDeviceId(api)]);
    const entry = requireEntry(saved, id);

    await writeSavedTabs(api, {
      ...saved,
      entries: {
        ...saved.entries,
        [id]: {
          ...entry,
          name: trimmed,
          revision: entry.revision + 1,
          revisedBy: deviceId,
        },
      },
    });
  });
}

export function deleteSavedEntry(api, id) {
  return runExclusive(async () => {
    const saved = await getSavedTabs(api);

    requireEntry(saved, id);
    await writeSavedTabs(api, withoutEntry(saved, id));
  });
}

function requireEntry(saved, id) {
  if (!Object.hasOwn(saved.entries, id)) {
    throw new Error("These saved tabs were already restored or deleted.");
  }

  return saved.entries[id];
}

// Known ceiling: deleted IDs are kept forever, at about 40 bytes each, so an
// offline device can never bring an entry back. If the list ever gets large,
// drop old IDs behind a generation number that forces stale devices to refetch.
function withoutEntry(saved, id) {
  const { [id]: _removed, ...entries } = saved.entries;

  return { ...saved, entries, deleted: [...saved.deleted, id] };
}

function writeSavedTabs(api, saved) {
  return api.storage.local.set({ [SAVED_TABS_KEY]: saved });
}

async function getDeviceId(api) {
  const { [DEVICE_ID_KEY]: existing } = await api.storage.local.get(DEVICE_ID_KEY);

  if (existing) {
    return existing;
  }

  const deviceId = crypto.randomUUID();
  await api.storage.local.set({ [DEVICE_ID_KEY]: deviceId });
  return deviceId;
}
