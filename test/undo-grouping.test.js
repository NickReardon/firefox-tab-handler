import assert from "node:assert/strict";
import test from "node:test";

import { undoLastOrganization } from "../src/executor.js";

const NO_GROUP = -1;

// Models tab order, which the group behavior depends on: a tab moved between two
// members of a group joins it, and a window closes when its last tab leaves.
function orderedBrowser(snapshot, liveWindows) {
  const windows = new Map(Object.entries(liveWindows).map(([id, tabs]) => [Number(id), tabs]));
  const groups = new Map(
    snapshot.windows.flatMap((window) => window.groups).map((group) => [group.id, group]),
  );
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
        get: async () => ({ undoSnapshot: snapshot }),
        remove: async () => {},
      },
    },
    windows: {
      get: async (id) => {
        if (!windows.has(id)) {
          throw new Error("missing");
        }
        return { id };
      },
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
        target.splice(at, 0, { ...tab, groupId: before === after ? before : NO_GROUP });
      },
      ungroup: async (id) => {
        const { tabs, index } = locate(id);
        const [tab] = tabs.splice(index, 1);
        const last = tabs.findLastIndex((other) => other.groupId === tab.groupId);
        tabs.splice(last === -1 ? index : last + 1, 0, { ...tab, groupId: NO_GROUP });
      },
      group: async ({ tabIds, groupId }) => {
        const target = windows.get(groupWindowId(groupId));

        for (const id of tabIds) {
          const tab = take(id);
          const last = target.findLastIndex((other) => other.groupId === groupId);
          target.splice(last + 1, 0, { ...tab, groupId });
        }
        return groupId;
      },
      update: async () => {},
      remove: async (id) => { take(id); },
    },
    tabGroups: {
      query: async () => [...groups.values()]
        .map((group) => ({ ...group, windowId: groupWindowId(group.id) }))
        .filter((group) => group.windowId !== undefined),
      move: async (id, { windowId }) => {
        const members = windows.get(groupWindowId(id)).filter((tab) => tab.groupId === id);

        for (const tab of members) {
          windows.get(windowId).push(take(tab.id));
        }
      },
      update: async () => {},
    },
  };
  const layout = () => [...windows.values()].map(
    (tabs) => tabs.map((tab) => [tab.id, tab.groupId]),
  );

  return { api, layout };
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
