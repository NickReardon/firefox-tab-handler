import { createDebugLogger } from "./logger.js";
import { createQueue } from "./queue.js";
import { isDefaultContainer, isWebUrl } from "./saved-tabs.js";
import { snapshotBrowser } from "./snapshot.js";

const INDEX_KEY = "autosaveIndex";
const COPY_KEY_PREFIX = "autosave:";
const ENABLED_KEY = "autosaveEnabled";
const SESSION_KEY = "autosaveSession";
const CAPTURE_DELAY_MS = 5_000;
const CHECKPOINT_INTERVAL_MS = 10 * 60_000;
const COPIES_PER_KIND = 10;
const EARLIER_SESSIONS = 10;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

// Copies outlive a crash because each one is written to storage.local. They are
// a private backup: unlike the saved tabs document, they are never synced.
const runExclusive = createQueue();
let captureTimer = null;

export function startAutosave(api) {
  const schedule = () => scheduleCapture(api);

  // Page titles are left out because some pages change theirs every second.
  api.tabs.onUpdated.addListener(schedule, {
    properties: ["groupId", "pinned", "status", "url"],
  });
  for (const event of [
    api.tabs.onCreated,
    api.tabs.onMoved,
    api.tabs.onAttached,
    api.tabs.onRemoved,
    api.tabGroups.onCreated,
    api.tabGroups.onUpdated,
    api.tabGroups.onRemoved,
  ]) {
    event.addListener(schedule);
  }
  schedule();
}

// The delay runs from the first change, not the last, so constant activity
// cannot postpone a copy forever. It must stay under the 30 seconds after which
// Firefox may suspend an idle background script.
function scheduleCapture(api) {
  captureTimer ??= setTimeout(() => {
    captureTimer = null;
    captureAutosave(api).catch((error) =>
      console.error("Could not autosave open windows.", error),
    );
  }, CAPTURE_DELAY_MS);
}

export function captureAutosave(api, now = Date.now()) {
  return runExclusive(async () => {
    if (!(await getAutosaveEnabled(api))) {
      return;
    }

    const windows = describeWindows(
      await snapshotBrowser(api),
      api.runtime.getURL(""),
    );

    // A blank window after a crash must not push out the copies from before it.
    if (!windows.length) {
      return;
    }

    const [index, sessionId] = await Promise.all([
      getIndex(api),
      getAutosaveSession(api),
    ]);
    const session = index.filter((item) => item.sessionId === sessionId);
    const latest = session.at(-1);
    let previousCopies = index;

    if (latest) {
      const latestWindows = await getCopy(api, latest.id);
      if (JSON.stringify(latestWindows) === JSON.stringify(windows)) {
        return;
      }
      if (windowClosedSince(latestWindows, windows)) {
        previousCopies = index.map((item) =>
          item === latest ? { ...item, beforeClose: true } : item);
      } else if (!isCheckpoint(latest, session.at(-2))) {
        previousCopies = index.filter((item) => item !== latest);
      }
    }

    const current = {
      id: crypto.randomUUID(),
      sessionId,
      capturedAt: now,
      bytes: new TextEncoder().encode(JSON.stringify(windows)).length,
    };
    const kept = pruneIndex([...previousCopies, current], sessionId);
    const keptIds = new Set(kept.map(({ id }) => id));
    const removedIds = index.map(({ id }) => id).filter((id) => !keptIds.has(id));

    await api.storage.local.set({
      [INDEX_KEY]: kept,
      [copyKey(current.id)]: windows,
    });
    await api.storage.local.remove(removedIds.map(copyKey));

    const log = await createDebugLogger(api);
    log("autosave:stored", { windowCount: windows.length, copyCount: kept.length });
  });
}

// The newest copy is normally replaced. It is kept when a window closed since,
// or as a checkpoint when the copy before it is old enough.
function windowClosedSince(latestWindows, windows) {
  const openIds = new Set(windows.map(({ id }) => id));
  return latestWindows.some(({ id }) => !openIds.has(id));
}

function isCheckpoint(latest, previous) {
  return !previous || latest.capturedAt - previous.capturedAt >= CHECKPOINT_INTERVAL_MS;
}

// The index is oldest first. This session and the one before it keep their
// recent checkpoints and the copies from before a window closed. Older sessions
// keep only the latter and their final copy. Past the size limit, the oldest
// copies go first, but the newest always stays.
export function pruneIndex(index, currentSessionId) {
  const earlierIds = [...new Set(index.map(({ sessionId }) => sessionId))]
    .filter((id) => id !== currentSessionId)
    .slice(-EARLIER_SESSIONS);
  const previousId = earlierIds.at(-1);
  const kept = new Set();

  for (const sessionId of [...earlierIds, currentSessionId]) {
    const session = index.filter((item) => item.sessionId === sessionId);
    const beforeClose = session.filter((item) => item.beforeClose);
    const others = session.filter((item) => !item.beforeClose);
    const isRecent = sessionId === currentSessionId || sessionId === previousId;

    beforeClose.slice(-COPIES_PER_KIND).forEach((item) => kept.add(item));
    others.slice(isRecent ? -COPIES_PER_KIND : -1).forEach((item) => kept.add(item));
  }

  const newestFirst = index.filter((item) => kept.has(item)).reverse();
  let totalBytes = 0;
  const overLimit = newestFirst.findIndex((item, position) => {
    totalBytes += item.bytes;
    return position > 0 && totalBytes > MAX_TOTAL_BYTES;
  });

  return (overLimit === -1 ? newestFirst : newestFirst.slice(0, overLimit)).reverse();
}

function describeWindows(snapshot, extensionUrl) {
  return snapshot.windows
    .map((window) => {
      const groupIndexes = new Map(window.groups.map((group, index) => [group.id, index]));

      return {
        id: window.id,
        groups: window.groups.map(({ title, color }) => ({ name: title ?? "", color })),
        tabs: window.tabs.filter((tab) => hasContent(tab, extensionUrl)).map((tab) => ({
          url: tab.url,
          title: tab.title || tab.url,
          ...(tab.pinned ? { pinned: true } : {}),
          ...(groupIndexes.has(tab.groupId) ? { group: groupIndexes.get(tab.groupId) } : {}),
          ...(isDefaultContainer(tab) ? {} : { container: true }),
        })),
      };
    })
    .filter((window) => window.tabs.length);
}

// Leaves out blank tabs and this extension's own pages. data: and blob: URLs
// can be megabytes long and do not reopen.
function hasContent(tab, extensionUrl) {
  return Boolean(tab.url) &&
    !tab.url.startsWith(extensionUrl) &&
    !/^(about:(blank|home|newtab|privatebrowsing)\b|data:|blob:)/i.test(tab.url);
}

// Container tabs are listed but not reopened, because without the cookies
// permission they would open outside their container.
export function canReopen(tab) {
  return !tab.container && isWebUrl(tab.url);
}

// Opens each window as a new one. A tab that fails is skipped and counted
// instead of undoing the rest, because the copy stays available either way.
export async function restoreAutosave(api, windows) {
  const log = await createDebugLogger(api);
  const result = { restoredWindows: 0, restoredTabs: 0, skippedTabs: 0 };

  for (const window of windows) {
    const restored = await restoreWindow(api, window);
    result.restoredWindows += restored > 0 ? 1 : 0;
    result.restoredTabs += restored;
    result.skippedTabs += window.tabs.length - restored;
  }

  log("autosave:restored", result);
  if (!result.restoredTabs) {
    throw new Error("None of these tabs could be reopened.");
  }
  return result;
}

async function restoreWindow(api, { groups, tabs }) {
  const reopenable = tabs.filter(canReopen);

  if (!reopenable.length) {
    return 0;
  }

  const created = await api.windows.create({ focused: false });
  const placeholderIds = created.tabs.map((tab) => tab.id);
  const groupTabIds = new Map();
  const openedIds = [];

  for (const tab of reopenable) {
    try {
      const { id } = await api.tabs.create({
        windowId: created.id,
        url: tab.url,
        title: tab.title,
        active: false,
        discarded: true,
      });
      openedIds.push(id);

      // Firefox refuses to create a tab that is both pinned and discarded.
      if (tab.pinned) {
        await api.tabs.update(id, { pinned: true });
      } else if (tab.group !== undefined) {
        groupTabIds.set(tab.group, [...(groupTabIds.get(tab.group) ?? []), id]);
      }
    } catch (error) {
      console.error("Could not reopen an autosaved tab.", error);
    }
  }

  if (!openedIds.length) {
    await api.windows.remove(created.id);
    return 0;
  }

  for (const [index, tabIds] of groupTabIds) {
    const { name, color } = groups[index];
    const groupId = await api.tabs.group({
      tabIds,
      createProperties: { windowId: created.id },
    });
    await api.tabGroups.update(groupId, { title: name, color });
  }

  // Every window needs a selected tab, so the first one loads right away.
  await api.tabs.update(openedIds[0], { active: true });
  await api.tabs.remove(placeholderIds);
  return openedIds.length;
}

export async function getAutosaves(api) {
  const index = await getIndex(api);
  const copies = await api.storage.local.get(index.map(({ id }) => copyKey(id)));

  return index
    .map((item) => ({ ...item, windows: copies[copyKey(item.id)] }))
    .filter(({ windows }) => windows)
    .reverse();
}

export async function getAutosaveEnabled(api) {
  const { [ENABLED_KEY]: enabled } = await api.storage.local.get(ENABLED_KEY);
  return enabled !== false;
}

export function setAutosaveEnabled(api, enabled) {
  if (typeof enabled !== "boolean") {
    throw new TypeError("Autosave must be true or false.");
  }

  return runExclusive(async () => {
    await api.storage.local.set({ [ENABLED_KEY]: enabled });

    if (enabled) {
      scheduleCapture(api);
      return;
    }

    const index = await getIndex(api);
    await api.storage.local.remove([INDEX_KEY, ...index.map(({ id }) => copyKey(id))]);
  });
}

// storage.session is cleared when Firefox exits, so a missing ID means a new
// session started. An extension update also starts one.
export async function getAutosaveSession(api) {
  const { [SESSION_KEY]: existing } = await api.storage.session.get(SESSION_KEY);

  if (existing) {
    return existing;
  }

  const sessionId = crypto.randomUUID();
  await api.storage.session.set({ [SESSION_KEY]: sessionId });
  return sessionId;
}

async function getIndex(api) {
  const { [INDEX_KEY]: index = [] } = await api.storage.local.get(INDEX_KEY);
  return index;
}

async function getCopy(api, id) {
  const key = copyKey(id);
  return (await api.storage.local.get(key))[key] ?? [];
}

function copyKey(id) {
  return `${COPY_KEY_PREFIX}${id}`;
}
