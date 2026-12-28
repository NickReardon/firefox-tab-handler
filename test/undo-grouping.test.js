import assert from "node:assert/strict";
import test from "node:test";

import { applyOrganization, undoLastOrganization } from "../src/executor.js";
import { planOrganization } from "../src/planner.js";

const NO_GROUP = -1;

// Models the Firefox behavior that apply and undo depend on, as seen in 140 and 162:
// a tab moved beside a group member joins that group, a pinned tab can only leave a
// group once unpinned, a group expands when it changes window, and a window closes
// when its last tab leaves.
function orderedBrowser(snapshot, liveWindows) {
  const windows = new Map(Object.entries(liveWindows).map(([id, tabs]) => [Number(id), tabs]));
  const groups = new Map(
    snapshot.windows.flatMap((window) => window.groups).map((group) => [group.id, { ...group }]),
  );
  const stored = { undoSnapshot: snapshot };
  let nextId = 100;

  const locate = (id) => {
    for (const [windowId, tabs] of windows) {
      const index = tabs.findIndex((tab) => tab.id === id);

      if (index !== -1) {
        return { windowId, tabs, index };
      }
    }
    throw new Error(`Invalid tab ID: ${id}`);
  };
  const describe = (windowId) => windows.get(windowId).map(
    (tab, index) => ({ pinned: false, ...tab, windowId, index }),
  );
  const take = (id) => {
    const { windowId, tabs, index } = locate(id);
    const [tab] = tabs.splice(index, 1);

    if (!tabs.length) {
      windows.delete(windowId);
    }
    return tab;
  };
  const groupWindowId = (id) => [...windows.keys()].find(
    (windowId) => windows.get(windowId).some((tab) => tab.groupId === id),
  );

  const api = {
    storage: {
      local: {
        get: async () => stored,
        set: async (values) => { Object.assign(stored, values); },
        remove: async () => {},
      },
    },
    windows: {
      get: async (id) => {
        if (!windows.has(id)) {
          throw new Error("missing");
        }
        return { id, type: "normal", incognito: false };
      },
      remove: async (id) => { windows.delete(id); },
      create: async () => {
        const id = nextId++;
        windows.set(id, [{ id: nextId++, groupId: NO_GROUP }]);
        return { id, tabs: describe(id) };
      },
      update: async () => {},
    },
    tabs: {
      get: async (id) => {
        const { windowId, index } = locate(id);
        return describe(windowId)[index];
      },
      query: async ({ windowId } = {}) => [...windows.keys()]
        .filter((id) => windowId === undefined || id === windowId)
        .flatMap(describe),
      move: async (id, { windowId, index }) => {
        const target = windows.get(windowId);

        if (!target) {
          throw new Error("missing window");
        }

        const tab = take(id);
        const at = index === -1 ? target.length : Math.min(index, target.length);
        const before = target[at - 1]?.groupId ?? NO_GROUP;
        const after = target[at]?.groupId ?? NO_GROUP;
        target.splice(at, 0, { ...tab, groupId: before === NO_GROUP ? after : before });
      },
      create: async ({ windowId }) => {
        const tab = { id: nextId++, groupId: NO_GROUP };
        windows.get(windowId).push(tab);
        return { ...tab, windowId };
      },
      ungroup: async (id) => {
        const { tabs, index } = locate(id);

        if (tabs[index].pinned) {
          return;
        }

        const [tab] = tabs.splice(index, 1);
        const last = tabs.findLastIndex((other) => other.groupId === tab.groupId);
        tabs.splice(last === -1 ? index : last + 1, 0, { ...tab, groupId: NO_GROUP });
      },
      group: async ({ tabIds, groupId: existingId, createProperties }) => {
        const groupId = existingId ?? nextId++;
        const target = windows.get(createProperties?.windowId ?? groupWindowId(groupId));

        if (!groups.has(groupId)) {
          groups.set(groupId, { id: groupId, title: "", color: "grey", collapsed: false });
        }

        for (const id of tabIds) {
          const tab = take(id);
          const last = target.findLastIndex((other) => other.groupId === groupId);
          target.splice(last === -1 ? target.length : last + 1, 0, { ...tab, groupId });
        }
        return groupId;
      },
      update: async (id, { active, ...changes }) => {
        const { windowId, tabs, index } = locate(id);

        if (active) {
          windows.set(windowId, tabs.map((tab) => ({ ...tab, active: tab.id === id })));
          return;
        }
        tabs[index] = { ...tabs[index], ...changes };
      },
      remove: async (id) => { take(id); },
    },
    tabGroups: {
      query: async () => [...groups.values()]
        .map((group) => ({ ...group, windowId: groupWindowId(group.id) }))
        .filter((group) => group.windowId !== undefined),
      get: async (id) => ({ ...groups.get(id), windowId: groupWindowId(id) }),
      move: async (id, { windowId }) => {
        const members = windows.get(groupWindowId(id)).filter((tab) => tab.groupId === id);

        for (const tab of members) {
          windows.get(windowId).push(take(tab.id));
        }
        groups.get(id).collapsed = false;
      },
      update: async (id, changes) => { Object.assign(groups.get(id), changes); },
    },
  };
  const layout = () => [...windows.values()].map(
    (tabs) => tabs.map((tab) => [tab.id, tab.groupId]),
  );

  return { api, groups, layout };
}

function snapshotOf(windows, groupIds) {
  return {
    focusedWindowId: 1,
    windows: Object.entries(windows).map(([id, tabs]) => ({
      id: Number(id),
      tabs: tabs.map(([tabId, groupId], index) => ({
        id: tabId, windowId: Number(id), index, pinned: false, groupId,
      })),
      groups: groupIds
        .filter((groupId) => tabs.some((tab) => tab[1] === groupId))
        .map((groupId) => ({ id: groupId, title: "A", color: "blue", collapsed: false })),
    })),
  };
}

test("undo separates merged tabs before moving their group back", async () => {
  // Apply merged tab 1 and tab 3 into group 50 and closed window 2.
  const original = { 1: [[1, NO_GROUP]], 2: [[2, 50], [3, NO_GROUP]] };
  const { api, layout } = orderedBrowser(snapshotOf(original, [50]), {
    1: [{ id: 2, groupId: 50 }, { id: 1, groupId: 50 }, { id: 3, groupId: 50 }],
  });

  const result = await undoLastOrganization(api);

  assert.deepEqual(result.warnings, []);
  assert.deepEqual(layout(), Object.values(original));
});

test("undo keeps a loose tab out of a group it lands inside", async () => {
  // A tab opened after apply shifts every index, so tab 3 lands inside group 50.
  const { api, layout } = orderedBrowser(
    snapshotOf({ 1: [[1, 50], [2, 50], [3, NO_GROUP]] }, [50]),
    {
      1: [
        { id: 9, groupId: NO_GROUP },
        { id: 1, groupId: 50 },
        { id: 2, groupId: 50 },
        { id: 3, groupId: NO_GROUP },
      ],
    },
  );

  const result = await undoLastOrganization(api);

  assert.deepEqual(result.warnings, []);
  assert.deepEqual(layout(), [[[9, NO_GROUP], [1, 50], [2, 50], [3, NO_GROUP]]]);
});

test("undo leaves a tab in the group the user moved it to after apply", async () => {
  const { api, layout } = orderedBrowser(
    snapshotOf({ 1: [[1, 50], [2, NO_GROUP], [3, NO_GROUP]] }, [50]),
    { 1: [{ id: 1, groupId: 50 }, { id: 2, groupId: 50 }, { id: 3, groupId: NO_GROUP }] },
  );
  const getStored = api.storage.local.get;
  api.storage.local.get = async (keys) => ({
    ...await getStored(keys),
    undoAppliedLayout: {
      tabs: [[1, 1, 50, false], [2, 1, NO_GROUP, false], [3, 1, NO_GROUP, false]],
    },
  });

  const result = await undoLastOrganization(api);

  assert.equal(result.skippedTabs, 1);
  assert.deepEqual(layout(), [[[1, 50], [2, 50], [3, NO_GROUP]]]);
});

// Group 50 was "A", blue, and expanded before apply.
function groupMetadataBrowser({ live, applied }) {
  const snapshot = snapshotOf({ 1: [[1, 50]] }, [50]);
  const { api } = orderedBrowser(snapshot, { 1: [{ id: 1, groupId: 50 }] });
  const updates = [];

  api.storage.local.get = async () => ({
    undoSnapshot: snapshot,
    undoAppliedLayout: applied && {
      groups: [{ id: 50, ...applied }],
      tabs: [[1, 1, 50, false]],
    },
  });
  api.tabGroups.query = async () => [{ id: 50, windowId: 1, ...live }];
  api.tabGroups.update = async (id, changes) => { updates.push([id, changes]); };
  return { api, updates };
}

test("undo keeps a group's title, color, and collapsed state the user changed", async () => {
  const { api, updates } = groupMetadataBrowser({
    applied: { title: "A", color: "blue", collapsed: false },
    live: { title: "Renamed", color: "red", collapsed: true },
  });

  const result = await undoLastOrganization(api);

  assert.deepEqual(updates, []);
  assert.equal(result.unchangedGroups, 1);
});

test("undo restores only the group fields that apply changed", async () => {
  const { api, updates } = groupMetadataBrowser({
    applied: { title: "A", color: "blue", collapsed: true },
    live: { title: "Renamed", color: "blue", collapsed: true },
  });

  await undoLastOrganization(api);

  assert.deepEqual(updates, [[50, { collapsed: false }]]);
});

test("undo restores all group metadata after an interrupted apply", async () => {
  const { api, updates } = groupMetadataBrowser({
    applied: null,
    live: { title: "A", color: "red", collapsed: true },
  });

  await undoLastOrganization(api);

  assert.deepEqual(updates, [[50, { color: "blue", collapsed: false }]]);
});

// Applies a plan without rules to tabs given as [id, groupId, pinned].
async function applyTo(windows, { groupIds, collapsedIds = [], activeTabId }) {
  const snapshot = snapshotOf(windows, groupIds);

  for (const window of snapshot.windows) {
    for (const [index, tab] of window.tabs.entries()) {
      tab.pinned = Boolean(windows[window.id][index][2]);
      tab.active = tab.id === activeTabId;
    }
    for (const group of window.groups) {
      group.collapsed = collapsedIds.includes(group.id);
    }
  }

  const live = Object.fromEntries(
    snapshot.windows.map((window) => [window.id, window.tabs.map((tab) => ({ ...tab }))]),
  );
  const browser = orderedBrowser(snapshot, live);

  await applyOrganization(browser.api, snapshot, planOrganization(snapshot));
  return browser;
}

test("apply keeps a loose tab out of the group it is placed after", async () => {
  const { layout } = await applyTo(
    { 1: [[1, NO_GROUP], [2, 50], [3, 50]] },
    { groupIds: [50], activeTabId: 1 },
  );

  assert.deepEqual(layout(), [[[2, 50], [3, 50], [1, NO_GROUP]]]);
});

test("apply keeps a pinned tab out of a group and pinned", async () => {
  const { api, layout } = await applyTo(
    { 1: [[1, 50], [2, 50]], 2: [[3, NO_GROUP, true]] },
    { groupIds: [50], activeTabId: 1 },
  );

  const tab = await api.tabs.get(3);
  assert.equal(tab.groupId, NO_GROUP);
  assert.equal(tab.pinned, true);
  assert.equal(layout().length, 1);
});

test("apply collapses a group again after moving it to another window", async () => {
  const { groups } = await applyTo(
    { 1: [[1, NO_GROUP]], 2: [[2, 50], [3, 50]] },
    { groupIds: [50], collapsedIds: [50], activeTabId: 1 },
  );

  assert.equal(groups.get(50).collapsed, true);
});

test("undo collapses a group again after moving it back to its window", async () => {
  const { api, groups, layout } = await applyTo(
    { 1: [[1, NO_GROUP]], 2: [[2, 50], [3, 50]] },
    { groupIds: [50], collapsedIds: [50], activeTabId: 1 },
  );

  await undoLastOrganization(api);

  assert.equal(layout().length, 2);
  assert.equal(groups.get(50).collapsed, true);
});

test("undo keeps a collapse made after apply when it moves the group back", async () => {
  const { api, groups, layout } = await applyTo(
    { 1: [[1, NO_GROUP]], 2: [[2, 50], [3, 50]] },
    { groupIds: [50], activeTabId: 1 },
  );
  await api.tabGroups.update(50, { collapsed: true });

  await undoLastOrganization(api);

  assert.equal(layout().length, 2);
  assert.equal(groups.get(50).collapsed, true);
});
