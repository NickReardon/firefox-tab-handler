import assert from "node:assert/strict";
import test from "node:test";

import {
  captureAutosave,
  getAutosaves,
  pruneIndex,
  restoreAutosave,
  setAutosaveEnabled,
} from "../src/autosave.js";
import { autosaveSummary, autosaveTabLabel } from "../src/saved.js";

const MINUTE = 60_000;

function tab(id, overrides = {}) {
  return {
    id,
    groupId: -1,
    pinned: false,
    cookieStoreId: "firefox-default",
    url: `https://example.com/${id}`,
    title: `Tab ${id}`,
    ...overrides,
  };
}

function storageArea() {
  const stored = {};
  return {
    stored,
    get: async (keys) => structuredClone(Object.fromEntries(
      [keys].flat().filter((key) => key in stored).map((key) => [key, stored[key]]),
    )),
    set: async (values) => { Object.assign(stored, structuredClone(values)); },
    remove: async (keys) => { [keys].flat().forEach((key) => delete stored[key]); },
  };
}

function fakeBrowser(windows = [], groups = []) {
  const state = { windows, groups };
  let nextId = 100;
  const allTabs = () => state.windows.flatMap((window) => window.tabs);
  const api = {
    runtime: { getURL: (path) => `moz-extension://own/${path}` },
    storage: { local: storageArea(), session: storageArea() },
    windows: {
      getAll: async () => state.windows,
      getLastFocused: async () => ({ id: state.windows[0]?.id }),
      create: async () => {
        const window = { id: nextId++, tabs: [tab(nextId++, { url: "about:newtab" })] };
        state.windows.push(window);
        return structuredClone(window);
      },
      remove: async (id) => {
        state.windows = state.windows.filter((window) => window.id !== id);
      },
    },
    tabs: {
      create: async ({ windowId, ...properties }) => {
        const created = tab(nextId++, properties);
        state.windows.find((window) => window.id === windowId).tabs.push(created);
        return structuredClone(created);
      },
      update: async (id, changes) => Object.assign(allTabs().find((item) => item.id === id), changes),
      remove: async (ids) => {
        for (const window of state.windows) {
          window.tabs = window.tabs.filter((item) => !ids.includes(item.id));
        }
      },
      group: async ({ tabIds, createProperties }) => {
        const group = { id: nextId++, ...createProperties };
        state.groups.push(group);
        allTabs().filter((item) => tabIds.includes(item.id))
          .forEach((item) => { item.groupId = group.id; });
        return group.id;
      },
    },
    tabGroups: {
      query: async () => state.groups,
      update: async (id, changes) =>
        Object.assign(state.groups.find((group) => group.id === id), changes),
    },
  };
  return { api, state };
}

async function startNewSession(api) {
  await api.storage.session.remove("autosaveSession");
}

function copyKeys(api) {
  return Object.keys(api.storage.local.stored).filter((key) => key.startsWith("autosave:"));
}

test("records only site and organization, and skips blank tabs", async () => {
  const { api } = fakeBrowser(
    [
      {
        id: 1,
        tabs: [
          tab(1, { pinned: true }),
          tab(2, { groupId: 9 }),
          tab(3, { cookieStoreId: "firefox-container-1" }),
          tab(4, { url: "about:newtab" }),
          tab(5, { url: "data:text/html,big" }),
          tab(6, { url: "file:///tmp/a.html" }),
          tab(8, { url: "moz-extension://own/saved.html" }),
        ],
      },
      { id: 2, incognito: true, tabs: [tab(7)] },
    ],
    [{ id: 9, windowId: 1, title: "Work", color: "blue", collapsed: true }],
  );

  await captureAutosave(api);

  const [copy] = await getAutosaves(api);
  assert.deepEqual(copy.windows, [{
    id: 1,
    groups: [{ name: "Work", color: "blue" }],
    tabs: [
      { url: "https://example.com/1", title: "Tab 1", pinned: true },
      { url: "https://example.com/2", title: "Tab 2", group: 0 },
      { url: "https://example.com/3", title: "Tab 3", container: true },
      { url: "file:///tmp/a.html", title: "Tab 6" },
    ],
  }]);
});

test("does not write when nothing changed", async () => {
  const { api } = fakeBrowser([{ id: 1, tabs: [tab(1)] }]);
  await captureAutosave(api);
  api.storage.local.set = () => assert.fail("must not write an unchanged copy");

  await captureAutosave(api);
});

test("keeps the last good copy when a crash is followed by a blank window", async () => {
  const { api, state } = fakeBrowser([{ id: 1, tabs: [tab(1), tab(2)] }]);
  await captureAutosave(api);

  await startNewSession(api);
  state.windows = [{ id: 5, tabs: [tab(50, { url: "about:home" })] }];
  await captureAutosave(api);
  state.windows[0].tabs = [tab(51)];
  await captureAutosave(api);

  const copies = await getAutosaves(api);
  assert.deepEqual(copies.map(({ windows }) => windows[0].tabs.length), [1, 2]);
});

test("replaces the newest copy, but keeps one from before a window closed", async () => {
  const { api, state } = fakeBrowser([
    { id: 1, tabs: [tab(1)] },
    { id: 2, tabs: [tab(2)] },
  ]);
  await captureAutosave(api, 0);
  state.windows[0].tabs.push(tab(3));
  await captureAutosave(api, 1000);
  state.windows[0].tabs.push(tab(4));
  await captureAutosave(api, 2000);
  assert.deepEqual((await getAutosaves(api)).map(({ capturedAt }) => capturedAt), [2000, 0]);

  state.windows.pop();
  await captureAutosave(api, 3000);
  state.windows[0].tabs.push(tab(5));
  await captureAutosave(api, 4000);

  const copies = await getAutosaves(api);
  assert.deepEqual(copies.map(({ capturedAt }) => capturedAt), [4000, 2000, 0]);
  assert.equal(copies[1].windows.length, 2);
  assert.equal(copyKeys(api).length, 3);
});

test("keeps spaced checkpoints and caps them for a long session", async () => {
  const { api, state } = fakeBrowser([{ id: 1, tabs: [] }]);

  for (let minute = 0; minute <= 200; minute += 1) {
    state.windows[0].tabs = [tab(minute)];
    await captureAutosave(api, minute * MINUTE);
  }

  const times = (await getAutosaves(api)).map(({ capturedAt }) => capturedAt / MINUTE);
  assert.equal(times.length, 10);
  assert.equal(times[0], 200);
  assert.ok(times.slice(1, -1).every((time, index) => time - times[index + 2] >= 10));
  assert.equal(copyKeys(api).length, 10);
});

test("keeps pre-close copies when later checkpoints fill the session", async () => {
  const { api, state } = fakeBrowser([
    { id: 1, tabs: [tab(1)] },
    { id: 2, tabs: [tab(2)] },
  ]);
  await captureAutosave(api, 0);
  state.windows.pop();

  for (let minute = 1; minute <= 200; minute += 1) {
    state.windows[0].tabs = [tab(minute + 10)];
    await captureAutosave(api, minute * MINUTE);
  }

  const copies = await getAutosaves(api);
  assert.equal(copies.length, 11);
  assert.equal(copies.at(-1).capturedAt, 0);
  assert.equal(copies.at(-1).windows.length, 2);
});

function indexItem(id, sessionId, overrides = {}) {
  return { id, sessionId, bytes: 100, ...overrides };
}

test("thins older sessions to their final and pre-close copies", () => {
  const index = Array.from({ length: 13 }, (_, number) => `s${number}`).flatMap((sessionId) => [
    indexItem(`${sessionId}-closed`, sessionId, { beforeClose: true }),
    indexItem(`${sessionId}-old`, sessionId),
    indexItem(`${sessionId}-final`, sessionId),
  ]);

  const kept = pruneIndex(index, "s12").map(({ id }) => id);

  assert.ok(!kept.some((id) => id.startsWith("s0-") || id.startsWith("s1-")));
  assert.deepEqual(kept.filter((id) => id.startsWith("s2-")), ["s2-closed", "s2-final"]);
  assert.deepEqual(kept.slice(-6), index.slice(-6).map(({ id }) => id));
  assert.equal(kept.length, 9 * 2 + 3 + 3);
});

test("drops the oldest copies past the size limit, never the newest", () => {
  const megabytes = (count) => ({ bytes: count * 1024 * 1024 });
  const index = [
    indexItem("a", "s1", megabytes(1)),
    indexItem("b", "s2", megabytes(6)),
    indexItem("c", "s3", megabytes(4)),
  ];

  assert.deepEqual(pruneIndex(index, "s3").map(({ id }) => id), ["b", "c"]);
  assert.deepEqual(
    pruneIndex([index[0], indexItem("huge", "s3", megabytes(11))], "s3").map(({ id }) => id),
    ["huge"],
  );
});

test("restores pins, groups, and order into a new window", async () => {
  const { api, state } = fakeBrowser(
    [{ id: 1, tabs: [tab(1, { pinned: true }), tab(2, { groupId: 9 }), tab(3)] }],
    [{ id: 9, windowId: 1, title: "Work", color: "blue" }],
  );
  await captureAutosave(api);
  const [{ windows }] = await getAutosaves(api);

  assert.deepEqual(await restoreAutosave(api, windows), {
    restoredWindows: 1,
    restoredTabs: 3,
    skippedTabs: 0,
  });

  const restored = state.windows.at(-1).tabs;
  assert.deepEqual(restored.map(({ url }) => url), [1, 2, 3].map((id) => `https://example.com/${id}`));
  assert.deepEqual(restored.map(({ pinned }) => pinned), [true, false, false]);
  const group = state.groups.find(({ id }) => id === restored[1].groupId);
  assert.deepEqual([group.title, group.color], ["Work", "blue"]);
  assert.equal((await getAutosaves(api)).length, 1);
});

test("skips tabs that cannot reopen and leaves no empty window behind", async () => {
  const { api, state } = fakeBrowser();
  const web = { url: "https://example.com/", title: "Web" };
  const container = { ...web, container: true };

  assert.deepEqual(
    await restoreAutosave(api, [
      { groups: [], tabs: [web, container, { url: "file:///a", title: "File" }] },
      { groups: [], tabs: [container] },
    ]),
    { restoredWindows: 1, restoredTabs: 1, skippedTabs: 3 },
  );
  assert.equal(state.windows.length, 1);

  api.tabs.create = async () => { throw new Error("blocked"); };
  const logged = test.mock.method(console, "error", () => {});
  await assert.rejects(restoreAutosave(api, [{ groups: [], tabs: [web] }]), /None of these tabs/);
  logged.mock.restore();
  assert.equal(state.windows.length, 1);
});

test("deletes every copy when turned off and stops capturing", async () => {
  const { api } = fakeBrowser([{ id: 1, tabs: [tab(1)] }]);
  await captureAutosave(api);

  await setAutosaveEnabled(api, false);
  await captureAutosave(api);

  assert.deepEqual(await getAutosaves(api), []);
  assert.deepEqual(copyKeys(api), []);
});

test("describes copies and marks tabs that will not reopen", () => {
  const copy = { capturedAt: 0, sessionId: "a", windows: [{ tabs: [{}, {}] }] };
  assert.match(autosaveSummary(copy, "a"), /: 1 window, 2 tabs \(this session\)$/);
  assert.match(autosaveSummary(copy, "b"), /\(earlier session\)$/);
  assert.equal(
    autosaveTabLabel({ url: "https://a.test/", title: "A", group: 0 }, [{ name: "" }]),
    "A (group: unnamed)",
  );
  assert.equal(
    autosaveTabLabel({ url: "file:///a", title: "A" }, []),
    "A (not restored: file:///a)",
  );
});
