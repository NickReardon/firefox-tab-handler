import assert from "node:assert/strict";
import test from "node:test";

import { deleteWarning, sortEntries } from "../src/saved.js";
import {
  deleteSavedEntry,
  getSavedTabs,
  renameSavedEntry,
  restoreSavedEntry,
  saveGroup,
  saveSelectedTabs,
  saveWindow,
} from "../src/saved-tabs.js";

const WINDOW_ID = 1;

function tab(id, overrides = {}) {
  return {
    id,
    windowId: WINDOW_ID,
    groupId: -1,
    pinned: false,
    hidden: false,
    cookieStoreId: "firefox-default",
    url: `https://example.com/${id}`,
    title: `Tab ${id}`,
    ...overrides,
  };
}

function fakeBrowser({ tabs = [], groups = [] } = {}) {
  const state = { tabs: [...tabs], groups: [...groups], stored: {}, calls: [] };
  let nextId = 100;

  const api = {
    storage: {
      local: {
        get: async (key) => structuredClone(
          key in state.stored ? { [key]: state.stored[key] } : {},
        ),
        set: async (values) => {
          state.calls.push("store");
          Object.assign(state.stored, structuredClone(values));
        },
      },
    },
    tabs: {
      query: async ({ windowId }) =>
        structuredClone(state.tabs.filter((item) => item.windowId === windowId)),
      remove: async (ids) => {
        state.calls.push("close");
        state.tabs = state.tabs.filter((item) => !ids.includes(item.id));
      },
      create: async (properties) => {
        const created = tab(nextId++, { url: "about:newtab", title: "", ...properties });
        state.tabs.push(created);
        return structuredClone(created);
      },
      group: async ({ tabIds, createProperties }) => {
        const group = { id: nextId++, windowId: createProperties.windowId };
        state.groups.push(group);
        for (const item of state.tabs.filter(({ id }) => tabIds.includes(id))) {
          item.groupId = group.id;
        }
        return group.id;
      },
    },
    tabGroups: {
      query: async () => structuredClone(state.groups),
      update: async (id, changes) =>
        Object.assign(state.groups.find((group) => group.id === id), changes),
    },
  };

  return { api, state };
}

async function onlyEntry(api) {
  const entries = Object.entries((await getSavedTabs(api)).entries);
  assert.equal(entries.length, 1);
  return entries[0];
}

test("stores a selection as one entry before closing its tabs", async () => {
  const { api, state } = fakeBrowser({ tabs: [tab(1), tab(2), tab(3)] });

  const result = await saveSelectedTabs(api, WINDOW_ID, [1, 2]);

  assert.deepEqual(result, { savedEntries: 1, savedTabs: 2, leftOpen: 0 });
  assert.deepEqual(state.tabs.map(({ id }) => id), [3]);
  assert.ok(state.calls.lastIndexOf("store") < state.calls.indexOf("close"));
  const [, entry] = await onlyEntry(api);
  assert.equal(entry.name, "2 tabs");
  assert.equal(entry.color, null);
  assert.equal(entry.revision, 1);
  assert.equal(entry.revisedBy, state.stored.savedTabsDeviceId);
  assert.deepEqual(entry.tabs, [
    { url: "https://example.com/1", title: "Tab 1" },
    { url: "https://example.com/2", title: "Tab 2" },
  ]);
});

test("closes nothing when the write fails, and keeps working afterward", async () => {
  const { api, state } = fakeBrowser({ tabs: [tab(1), tab(2)] });
  const { set } = api.storage.local;
  api.storage.local.set = async () => { throw new Error("disk full"); };

  await assert.rejects(saveSelectedTabs(api, WINDOW_ID, [1]), /disk full/);
  assert.equal(state.tabs.length, 2);
  assert.ok(!state.calls.includes("close"));

  api.storage.local.set = set;
  await saveSelectedTabs(api, WINDOW_ID, [1]);
  assert.deepEqual(state.tabs.map(({ id }) => id), [2]);
});

test("leaves tabs open that could not be reopened later", async () => {
  const kept = [
    tab(1, { pinned: true }),
    tab(2, { hidden: true }),
    tab(3, { cookieStoreId: "firefox-container-1" }),
    tab(4, { url: "file:///tmp/notes.html" }),
    tab(5, { url: "about:config" }),
  ];
  const { api, state } = fakeBrowser({ tabs: [...kept, tab(6)] });

  const result = await saveWindow(api, WINDOW_ID);

  assert.deepEqual(result, { savedEntries: 1, savedTabs: 1, leftOpen: 5 });
  assert.deepEqual(state.tabs.map(({ id }) => id), [1, 2, 3, 4, 5]);
  await assert.rejects(saveWindow(api, WINDOW_ID), /None of these tabs can be saved/);
});

test("saves a window as one entry per group and keeps the window open", async () => {
  const { api, state } = fakeBrowser({
    tabs: [tab(1), tab(2, { groupId: 9 }), tab(3, { groupId: 9 }), tab(4)],
    groups: [{ id: 9, title: "Work", color: "blue" }],
  });

  await saveWindow(api, WINDOW_ID);

  const entries = Object.values((await getSavedTabs(api)).entries);
  assert.deepEqual(
    entries.map(({ name, color, tabs }) => [name, color, tabs.length]),
    [["2 tabs", null, 2], ["Work", "blue", 2]],
  );
  assert.deepEqual(state.tabs.map(({ url }) => url), ["about:newtab"]);
});

test("keeps a tab open if it navigated while it was being saved", async () => {
  const { api, state } = fakeBrowser({ tabs: [tab(1), tab(2)] });
  const { set } = api.storage.local;
  api.storage.local.set = async (values) => {
    await set(values);
    state.tabs[0].url = "https://example.com/next";
  };

  const result = await saveSelectedTabs(api, WINDOW_ID, [1, 2]);

  assert.equal(result.leftOpen, 1);
  assert.deepEqual(state.tabs.map(({ id }) => id), [1]);
});

test("restores a group with its name and color, then removes the entry", async () => {
  const { api, state } = fakeBrowser({
    tabs: [tab(1, { groupId: 9 }), tab(2, { groupId: 9 }), tab(3)],
    groups: [{ id: 9, title: "Work", color: "blue" }],
  });
  await saveGroup(api, WINDOW_ID, 9);
  const [id] = await onlyEntry(api);

  assert.deepEqual(await restoreSavedEntry(api, id, 7), { restoredTabs: 2 });

  const restored = state.tabs.filter(({ windowId }) => windowId === 7);
  assert.deepEqual(restored.map(({ url }) => url), [
    "https://example.com/1",
    "https://example.com/2",
  ]);
  assert.ok(restored.every((item) => item.discarded && !item.active));
  const group = state.groups.find((item) => item.id === restored[0].groupId);
  assert.deepEqual([group.title, group.color], ["Work", "blue"]);
  const saved = await getSavedTabs(api);
  assert.deepEqual(saved.entries, {});
  assert.deepEqual(saved.deleted, [id]);
});

test("restores loose tabs without a group", async () => {
  const { api, state } = fakeBrowser({ tabs: [tab(1), tab(2)] });
  await saveSelectedTabs(api, WINDOW_ID, [1]);
  const [id] = await onlyEntry(api);

  await restoreSavedEntry(api, id, WINDOW_ID);

  assert.equal(state.tabs.at(-1).groupId, -1);
});

test("keeps the entry and closes partial tabs when a restore fails", async () => {
  const { api, state } = fakeBrowser({ tabs: [tab(1), tab(2), tab(3)] });
  await saveSelectedTabs(api, WINDOW_ID, [1, 2]);
  const [id] = await onlyEntry(api);
  const { create } = api.tabs;
  api.tabs.create = async (properties) => {
    if (properties.url.endsWith("/2")) {
      throw new Error("blocked");
    }
    return create(properties);
  };

  await assert.rejects(restoreSavedEntry(api, id, WINDOW_ID), /entry was kept.*blocked/);

  assert.deepEqual(state.tabs.map((item) => item.id), [3]);
  await onlyEntry(api);
});

test("keeps both entries when two saves run at once", async () => {
  const { api } = fakeBrowser({ tabs: [tab(1), tab(2), tab(3)] });

  await Promise.all([
    saveSelectedTabs(api, WINDOW_ID, [1]),
    saveSelectedTabs(api, WINDOW_ID, [2]),
  ]);

  assert.equal(Object.keys((await getSavedTabs(api)).entries).length, 2);
});

test("restores only once when restore is requested twice", async () => {
  const { api, state } = fakeBrowser({ tabs: [tab(1), tab(2)] });
  await saveSelectedTabs(api, WINDOW_ID, [1]);
  const [id] = await onlyEntry(api);

  const results = await Promise.allSettled([
    restoreSavedEntry(api, id, WINDOW_ID),
    restoreSavedEntry(api, id, WINDOW_ID),
  ]);

  assert.deepEqual(results.map(({ status }) => status), ["fulfilled", "rejected"]);
  assert.equal(state.tabs.length, 2);
});

test("renames with a new revision and records deleted IDs", async () => {
  const { api } = fakeBrowser({ tabs: [tab(1), tab(2)] });
  await saveSelectedTabs(api, WINDOW_ID, [1]);
  const [id, original] = await onlyEntry(api);

  await renameSavedEntry(api, id, "  Reading ");
  assert.deepEqual((await onlyEntry(api))[1], { ...original, name: "Reading", revision: 2 });
  await assert.rejects(renameSavedEntry(api, id, "  "), /Enter a name/);

  await deleteSavedEntry(api, id);
  assert.deepEqual((await getSavedTabs(api)).deleted, [id]);
  await assert.rejects(deleteSavedEntry(api, id), /already restored or deleted/);
});

test("refuses to touch a document from a newer version", async () => {
  const { api, state } = fakeBrowser({ tabs: [tab(1)] });
  state.stored.savedTabs = { version: 2, entries: {} };

  await assert.rejects(saveSelectedTabs(api, WINDOW_ID, [1]), /Unsupported saved tabs version 2/);

  assert.equal(state.tabs.length, 1);
  assert.deepEqual(state.stored.savedTabs, { version: 2, entries: {} });
});

test("lists newest entries first and names what a delete removes", () => {
  const entries = {
    old: { createdAt: "2026-01-01T00:00:00.000Z" },
    recent: { createdAt: "2026-02-01T00:00:00.000Z" },
  };
  assert.deepEqual(sortEntries(entries).map(([id]) => id), ["recent", "old"]);
  assert.equal(
    deleteWarning({ name: "", tabs: [{}] }),
    'Delete "Unnamed group" and its 1 saved tab? This cannot be undone.',
  );
});
