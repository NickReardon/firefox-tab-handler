import { createDebugLogger } from "./logger.js";

const NO_GROUP = -1;
const UNDO_KEY = "undoSnapshot";
const UNDO_ANCHORS_KEY = "undoAnchorIds";
const UNDO_LAYOUT_KEY = "undoAppliedLayout";

export async function applyOrganization(api, snapshot, plan) {
  const log = await createDebugLogger(api);
  log("apply:start", {
    destinationWindowId: plan.destinationWindowId,
    sourceWindowCount: movedSourceWindowIds(plan).length,
    preservedGroupCount: plan.preservedGroups.filter((group) => group.requiresMove).length,
    movedTabCount: movedTabCount(plan),
    ungroupedTabCount: plan.looseTabMoves.filter((move) => !move.pinned).length,
    newGroupCount: plan.newGroups.filter((group) => group.targetGroupId === undefined).length,
    reusedGroupCount: plan.newGroups.filter((group) => group.targetGroupId !== undefined).length,
  });
  await validatePreApply(api, snapshot, plan.destinationWindowId);
  log("apply:preflight-complete");
  await api.storage.local.set({
    [UNDO_KEY]: snapshot,
    [UNDO_ANCHORS_KEY]: [],
    [UNDO_LAYOUT_KEY]: null,
  });
  log("apply:undo-snapshot-stored", { capturedAt: snapshot.capturedAt });

  const sourceWindowIds = movedSourceWindowIds(plan);
  const anchors = new Map();
  const anchorIds = [];

  for (const windowId of sourceWindowIds) {
    const anchor = await api.tabs.create({
      windowId,
      active: false,
      url: "about:blank",
    });
    anchors.set(windowId, anchor.id);
    anchorIds.push(anchor.id);
    await api.storage.local.set({ [UNDO_ANCHORS_KEY]: anchorIds });
    log("apply:anchor-created", { windowId, tabId: anchor.id });
  }

  for (const group of plan.preservedGroups.filter((item) => item.requiresMove)) {
    await api.tabGroups.move(group.id, {
      windowId: plan.destinationWindowId,
      index: -1,
    });
    log("apply:group-moved", {
      groupId: group.id,
      sourceWindowId: group.sourceWindowId,
      destinationWindowId: plan.destinationWindowId,
    });
  }

  const moves = orderedMoves(snapshot, plan);

  for (const move of moves.filter((item) => item.pinned)) {
    await api.tabs.move(move.tabId, {
      windowId: plan.destinationWindowId,
      index: move.destinationIndex,
    });
    await leaveJoinedGroup(api, move.tabId);
    log("apply:tab-moved", {
      tabId: move.tabId,
      sourceWindowId: move.sourceWindowId,
      destinationWindowId: plan.destinationWindowId,
      destinationIndex: move.destinationIndex,
      pinned: true,
    });
  }
  for (const move of moves.filter((item) => !item.pinned)) {
    await api.tabs.move(move.tabId, {
      windowId: plan.destinationWindowId,
      index: move.destinationIndex,
    });
    log("apply:tab-moved", {
      tabId: move.tabId,
      sourceWindowId: move.sourceWindowId,
      destinationWindowId: plan.destinationWindowId,
      destinationIndex: move.destinationIndex,
      pinned: false,
    });
  }

  const affectedGroups = [];

  for (const group of plan.newGroups) {
    const mergeGroupIds = new Set(group.mergeGroupIds ?? []);
    const tabIds = [
      ...group.tabMoves.map((move) => move.tabId),
      ...plan.preservedGroups
        .filter((candidate) => mergeGroupIds.has(candidate.id))
        .flatMap((candidate) => candidate.tabIds),
    ];
    const groupId = await api.tabs.group({
      tabIds,
      ...(group.targetGroupId === undefined
        ? { createProperties: { windowId: plan.destinationWindowId } }
        : { groupId: group.targetGroupId }),
    });

    if (group.targetGroupId === undefined) {
      await api.tabGroups.update(groupId, {
        title: group.title,
        color: group.color,
      });
    }
    affectedGroups.push({ groupId, tabIds });
    log(group.targetGroupId === undefined ? "apply:group-created" : "apply:group-joined", {
      groupId,
      ruleId: group.ruleId,
      tabIds,
      mergedGroupIds: group.mergeGroupIds ?? [],
    });
  }

  const hasGroups = plan.preservedGroups.length > 0 || plan.newGroups.length > 0;

  for (const move of plan.looseTabMoves.filter(
    (item) => !item.pinned && (item.requiresMove || hasGroups),
  )) {
    await api.tabs.move(move.tabId, {
      windowId: plan.destinationWindowId,
      index: -1,
    });
    await leaveJoinedGroup(api, move.tabId);
    log("apply:loose-tab-placed", {
      tabId: move.tabId,
      sourceWindowId: move.sourceWindowId,
      destinationWindowId: plan.destinationWindowId,
    });
  }

  if (plan.activeTabId !== null) {
    await api.tabs.update(plan.activeTabId, { active: true });
    log("apply:active-tab-restored", { tabId: plan.activeTabId });
  }
  await recollapseMovedGroups(api, plan);
  await validateApplied(api, snapshot, plan, affectedGroups, anchors);
  log("apply:validation-complete");

  for (const windowId of sourceWindowIds) {
    await api.windows.remove(windowId);
    log("apply:source-window-closed", { windowId });
  }
  await api.storage.local.set({
    [UNDO_LAYOUT_KEY]: await captureLayout(api, snapshot),
  });

  const result = {
    movedGroups: plan.preservedGroups.filter((item) => item.requiresMove).length,
    movedTabs: movedTabCount(plan),
    createdGroups: plan.newGroups.filter((group) => group.targetGroupId === undefined).length,
    closedWindows: sourceWindowIds.length,
  };
  log("apply:complete", result);
  return result;
}

export async function undoLastOrganization(api) {
  const log = await createDebugLogger(api);
  const {
    [UNDO_KEY]: snapshot,
    [UNDO_ANCHORS_KEY]: applyAnchorIds = [],
    [UNDO_LAYOUT_KEY]: appliedLayout,
  } = await api.storage.local.get([UNDO_KEY, UNDO_ANCHORS_KEY, UNDO_LAYOUT_KEY]);

  if (!snapshot) {
    log("undo:unavailable");
    return {
      restoredTabs: 0,
      restoredGroups: 0,
      unchangedTabs: 0,
      unchangedGroups: 0,
      skippedTabs: 0,
      warnings: ["No undo is available."],
    };
  }

  // A missing layout means apply failed partway, so undo restores every tab as recovery.
  const changedIds = appliedLayout
    ? changedTabIds(appliedLayout, await captureLayout(api, snapshot))
    : new Set();
  const isRestorable = (tab) => !changedIds.has(tab.id);

  log("undo:start", {
    originalWindowCount: snapshot.windows.length,
    originalTabCount: snapshot.windows.flatMap((window) => window.tabs).length,
    skippedTabIds: [...changedIds],
  });

  const warnings = [];
  const windowIds = new Map();
  const anchors = new Map();

  async function removeAnchor(windowId) {
    const anchorId = anchors.get(windowId);

    if (anchorId !== undefined) {
      await api.tabs.remove(anchorId);
      anchors.delete(windowId);
    }
  }

  for (const original of snapshot.windows) {
    if (!original.tabs.some(isRestorable)) {
      log("undo:window-skipped", { originalWindowId: original.id });
      continue;
    }

    try {
      await api.windows.get(original.id);
      windowIds.set(original.id, original.id);
      log("undo:window-reused", { originalWindowId: original.id });
    } catch {
      const created = await api.windows.create({
        focused: false,
        ...(original.state ? { state: original.state } : {}),
      });
      windowIds.set(original.id, created.id);
      anchors.set(created.id, created.tabs[0].id);
      log("undo:window-created", {
        originalWindowId: original.id,
        restoredWindowId: created.id,
        anchorTabId: created.tabs[0].id,
      });
    }
  }

  // Apply can merge tabs from several windows into a surviving group. Take them out
  // first, or moving that group back would carry them along and could empty, and so
  // close, the window they belong in.
  const originalGroupIds = new Map(
    snapshot.windows.flatMap((window) => window.tabs.map((tab) => [tab.id, tab.groupId])),
  );

  for (const live of await api.tabs.query({})) {
    if (
      isRestorable(live) &&
      originalGroupIds.has(live.id) &&
      live.groupId !== NO_GROUP &&
      live.groupId !== originalGroupIds.get(live.id)
    ) {
      try {
        await api.tabs.ungroup(live.id);
      } catch (error) {
        warnings.push(`Tab ${live.id} could not be ungrouped: ${error.message}`);
      }
    }
  }

  const liveGroups = new Map(
    (await api.tabGroups.query({})).map((group) => [group.id, group]),
  );
  const restoreWindows = [
    ...snapshot.windows.filter((window) => window.id !== snapshot.focusedWindowId),
    ...snapshot.windows.filter((window) => window.id === snapshot.focusedWindowId),
  ];
  const collapsedGroupIds = new Set();
  let restoredGroups = 0;
  let unchangedGroups = 0;

  for (const original of restoreWindows) {
    const targetWindowId = windowIds.get(original.id);

    if (targetWindowId === undefined) {
      continue;
    }

    const groups = new Map(original.groups.map((group) => [group.id, group]));
    const restorableTabs = original.tabs.filter(isRestorable);
    const groupIds = restorableTabs
      .filter((tab) => tab.groupId !== NO_GROUP)
      .map((tab) => tab.groupId)
      .filter((groupId, index, ids) => ids.indexOf(groupId) === index);

    for (const groupId of groupIds) {
      const group = groups.get(groupId);
      const live = liveGroups.get(groupId);

      if (!live) {
        const tabIds = [];

        for (const expected of restorableTabs.filter((tab) => tab.groupId === groupId)) {
          try {
            const tab = await api.tabs.get(expected.id);

            if (tab.groupId !== NO_GROUP) {
              await api.tabs.ungroup(tab.id);
            }
            if (tab.windowId !== targetWindowId) {
              await api.tabs.move(tab.id, { windowId: targetWindowId, index: -1 });
            }
            tabIds.push(tab.id);
          } catch {
            warnings.push(`Tab ${expected.id} disappeared and could not be restored.`);
          }
        }

        if (!tabIds.length) {
          warnings.push(`Group ${groupId} disappeared and could not be restored.`);
          continue;
        }

        try {
          const restoredGroupId = await api.tabs.group({
            tabIds,
            createProperties: { windowId: targetWindowId },
          });
          if (group) {
            await api.tabGroups.update(restoredGroupId, {
              title: group.title,
              color: group.color,
              collapsed: group.collapsed,
            });
            if (group.collapsed) {
              collapsedGroupIds.add(restoredGroupId);
            }
          }
          await removeAnchor(targetWindowId);
          restoredGroups += 1;
          log("undo:group-recreated", {
            originalGroupId: groupId,
            restoredGroupId,
            originalWindowId: original.id,
            restoredWindowId: targetWindowId,
            tabIds,
          });
        } catch (error) {
          warnings.push(`Group ${groupId} could not be restored: ${error.message}`);
        }
        continue;
      }

      const needsMove = live.windowId !== targetWindowId;
      const applied = appliedLayout?.groups?.find((candidate) => candidate.id === groupId);
      const metadata = group ? metadataToRestore(group, live, applied) : {};
      const needsMetadata = Object.keys(metadata).length > 0;
      if (metadata.collapsed ?? live.collapsed) {
        collapsedGroupIds.add(groupId);
      }
      const missingMemberIds = [];

      for (const expected of restorableTabs.filter((tab) => tab.groupId === groupId)) {
        try {
          const tab = await api.tabs.get(expected.id);

          if (tab.windowId !== targetWindowId || tab.groupId !== groupId) {
            missingMemberIds.push(tab.id);
          }
        } catch {
          warnings.push(`Tab ${expected.id} disappeared and could not be restored.`);
        }
      }

      if (!group) {
        warnings.push(`Group ${groupId} metadata was unavailable during undo.`);
      }
      if (!needsMove && !needsMetadata && !missingMemberIds.length) {
        unchangedGroups += 1;
        continue;
      }

      try {
        if (needsMove) {
          await api.tabGroups.move(groupId, { windowId: targetWindowId, index: -1 });
        }
        if (needsMetadata) {
          await api.tabGroups.update(groupId, metadata);
        }
        for (const tabId of missingMemberIds) {
          const tab = await api.tabs.get(tabId);

          if (tab.windowId !== targetWindowId) {
            if (tab.groupId !== NO_GROUP) {
              await api.tabs.ungroup(tabId);
            }
            await api.tabs.move(tabId, { windowId: targetWindowId, index: -1 });
          }
        }
        if (missingMemberIds.length) {
          await api.tabs.group({ tabIds: missingMemberIds, groupId });
        }
        if (needsMove) {
          await removeAnchor(targetWindowId);
        }
        restoredGroups += 1;
        log("undo:group-restored", {
          groupId,
          originalWindowId: original.id,
          restoredWindowId: targetWindowId,
          moved: needsMove,
          metadataUpdated: needsMetadata,
          restoredMemberIds: missingMemberIds,
        });
      } catch (error) {
        warnings.push(`Group ${groupId} could not be restored: ${error.message}`);
      }
    }
  }

  let restoredTabs = 0;
  let unchangedTabs = 0;

  for (const original of restoreWindows) {
    const targetWindowId = windowIds.get(original.id);

    if (targetWindowId === undefined) {
      continue;
    }

    const desiredTabs = [
      ...original.tabs.filter((tab) => tab.pinned),
      ...original.tabs.filter((tab) => !tab.pinned),
    ];
    const desiredIndexes = new Map(desiredTabs.map((tab, index) => [tab.id, index]));
    const looseTabs = desiredTabs.filter(
      (tab) => tab.groupId === NO_GROUP && isRestorable(tab),
    );

    for (const expected of looseTabs) {
      let live;

      try {
        live = await api.tabs.get(expected.id);
      } catch {
        warnings.push(`Tab ${expected.id} disappeared and could not be restored.`);
        continue;
      }

      try {
        const desiredIndex = desiredIndexes.get(expected.id);

        if (
          live.windowId === targetWindowId &&
          live.groupId === NO_GROUP &&
          live.pinned === expected.pinned &&
          live.index === desiredIndex
        ) {
          unchangedTabs += 1;
          continue;
        }

        if (live.groupId !== NO_GROUP) {
          await api.tabs.ungroup(expected.id);
        }
        if (live.pinned !== expected.pinned) {
          await api.tabs.update(expected.id, { pinned: expected.pinned });
        }

        const targetTabs = await api.tabs.query({ windowId: targetWindowId });
        const index = Math.min(desiredIndex, targetTabs.length);
        await api.tabs.move(expected.id, { windowId: targetWindowId, index });

        // Ceiling: ungrouping leaves the tab beside that group, so its position can
        // differ from the snapshot. Upgrade path: restore group order before tabs.
        await leaveJoinedGroup(api, expected.id);
        await removeAnchor(targetWindowId);
        restoredTabs += 1;
        log("undo:tab-restored", {
          tabId: expected.id,
          originalWindowId: original.id,
          restoredWindowId: targetWindowId,
          destinationIndex: index,
          pinned: expected.pinned,
        });
      } catch (error) {
        warnings.push(`Tab ${expected.id} could not be restored: ${error.message}`);
      }
    }

    const activeTab = original.tabs.find((tab) => tab.active);

    // A changed active tab stays where the user put it, so it must not take focus.
    if (activeTab && isRestorable(activeTab)) {
      try {
        await api.tabs.update(activeTab.id, { active: true });
      } catch {
        warnings.push(`Active tab ${activeTab.id} could not be restored.`);
      }
    }
  }

  // Moving a group to another window or activating a tab in it expands it, so groups
  // are collapsed again once every tab is in place.
  for (const live of await api.tabGroups.query({})) {
    if (collapsedGroupIds.has(live.id) && !live.collapsed) {
      try {
        await api.tabGroups.update(live.id, { collapsed: true });
      } catch (error) {
        warnings.push(`Group ${live.id} could not be collapsed: ${error.message}`);
      }
    }
  }

  for (const [windowId, anchorId] of anchors) {
    const tabs = await api.tabs.query({ windowId });

    if (tabs.length > 1) {
      await api.tabs.remove(anchorId);
    } else {
      warnings.push(`Window ${windowId} was left open because none of its tabs survived.`);
    }
  }

  for (const anchorId of applyAnchorIds) {
    try {
      const anchor = await api.tabs.get(anchorId);
      const tabs = await api.tabs.query({ windowId: anchor.windowId });

      if (tabs.length > 1) {
        await api.tabs.remove(anchorId);
      } else {
        warnings.push(`Temporary anchor tab ${anchorId} was left open for safety.`);
      }
    } catch {
      // Successful apply closes source windows and their temporary anchors.
    }
  }

  const focusedWindowId = windowIds.get(snapshot.focusedWindowId);

  if (focusedWindowId !== undefined) {
    await api.windows.update(focusedWindowId, { focused: true });
    log("undo:focused-window-restored", { windowId: focusedWindowId });
  }

  await api.storage.local.remove([UNDO_KEY, UNDO_ANCHORS_KEY, UNDO_LAYOUT_KEY]);

  const result = {
    restoredTabs,
    restoredGroups,
    unchangedTabs,
    unchangedGroups,
    skippedTabs: changedIds.size,
    warnings,
  };
  log("undo:complete", result);
  return result;
}

export async function hasUndoSnapshot(api) {
  const { [UNDO_KEY]: snapshot } = await api.storage.local.get(UNDO_KEY);
  return Boolean(snapshot);
}

// Records window, group, and pin state of the snapshot's tabs, and the metadata of
// its groups. Tabs opened later are not tracked, so undo leaves them alone.
async function captureLayout(api, snapshot) {
  const trackedIds = new Set(snapshot.windows.flatMap((window) => window.tabs.map((tab) => tab.id)));
  const trackedGroupIds = new Set(
    snapshot.windows.flatMap((window) => window.groups.map((group) => group.id)),
  );

  return {
    groups: (await api.tabGroups.query({}))
      .filter((group) => trackedGroupIds.has(group.id))
      .map(({ id, title, color, collapsed }) => ({ id, title, color, collapsed })),
    tabs: (await api.tabs.query({}))
      .filter((tab) => trackedIds.has(tab.id))
      .map((tab) => [tab.id, tab.windowId, tab.groupId, Boolean(tab.pinned)]),
  };
}

// Returns the original group metadata that undo should write back. A field that
// changed since apply was edited by the user, so it is left alone. Without a
// recorded state, apply failed partway and every difference is restored.
function metadataToRestore(original, live, applied) {
  return Object.fromEntries(
    ["title", "color", "collapsed"]
      .filter((field) => live[field] !== original[field])
      .filter((field) => !applied || live[field] === applied[field])
      .map((field) => [field, original[field]]),
  );
}

// Returns tabs the user changed after apply: moved to another window or group,
// pinned or unpinned, or closed. Undo skips them so it never reverts those changes.
// Order is ignored because one drag shifts every later index, which would also
// flag untouched tabs. Ceiling: a reorder within the same window and group is
// reverted by undo. Upgrade path: compare each tab's preceding tracked neighbor.
function changedTabIds(appliedLayout, liveLayout) {
  const liveEntries = new Map(liveLayout.tabs.map((entry) => [entry[0], entry]));
  const changed = new Set();

  for (const applied of appliedLayout.tabs) {
    const live = liveEntries.get(applied[0]);

    if (!live || live.some((value, index) => value !== applied[index])) {
      changed.add(applied[0]);
    }
  }
  return changed;
}

// Firefox can add a tab to a group when tabs.move places it beside a member, not
// only between two members. Pinned tabs can join a group this way too.
async function leaveJoinedGroup(api, tabId) {
  const tab = await api.tabs.get(tabId);

  if (tab.groupId === NO_GROUP) {
    return;
  }
  if (!tab.pinned) {
    await api.tabs.ungroup(tabId);
    return;
  }
  // Firefox 140 does not ungroup a pinned tab, so unpin it first.
  await api.tabs.update(tabId, { pinned: false });
  await api.tabs.ungroup(tabId);
  await api.tabs.update(tabId, { pinned: true });
}

// Firefox expands a collapsed group when it moves to another window. The group that
// holds the active tab stays expanded, because collapsing it can hide or switch that tab.
async function recollapseMovedGroups(api, plan) {
  const collapsedIds = new Set(
    plan.preservedGroups.filter((group) => group.collapsed).map((group) => group.id),
  );

  if (!collapsedIds.size) {
    return;
  }

  const activeGroupId = plan.activeTabId === null
    ? NO_GROUP
    : (await api.tabs.get(plan.activeTabId)).groupId;

  for (const live of await api.tabGroups.query({})) {
    if (collapsedIds.has(live.id) && !live.collapsed && live.id !== activeGroupId) {
      await api.tabGroups.update(live.id, { collapsed: true });
    }
  }
}

function movedSourceWindowIds(plan) {
  return [
    ...plan.preservedGroups,
    ...plan.looseTabMoves,
    ...plan.newGroups.flatMap((group) => group.tabMoves),
  ]
    .filter((item) => item.requiresMove)
    .map((item) => item.sourceWindowId)
    .filter((windowId, index, windowIds) => windowIds.indexOf(windowId) === index);
}

function orderedMoves(snapshot, plan) {
  const moves = new Map(
    [
      ...plan.looseTabMoves.filter((move) => move.pinned),
      ...plan.newGroups.flatMap((group) => group.tabMoves),
    ]
      .filter((move) => move.requiresMove)
      .map((move) => [move.tabId, move]),
  );

  const destination = snapshot.windows.find(
    (window) => window.id === plan.destinationWindowId,
  );
  const sources = snapshot.windows.filter(
    (window) => window.id !== plan.destinationWindowId,
  );
  const desiredTabs = [
    ...destination.tabs.filter((tab) => tab.pinned),
    ...sources.flatMap((window) => window.tabs.filter((tab) => tab.pinned)),
    ...destination.tabs.filter((tab) => !tab.pinned),
    ...sources.flatMap((window) => window.tabs.filter((tab) => !tab.pinned)),
  ];

  return desiredTabs
    .map((tab) => moves.get(tab.id))
    .map((move, destinationIndex) =>
      move ? { ...move, destinationIndex } : undefined,
    )
    .filter(Boolean);
}

function movedTabCount(plan) {
  return [
    ...plan.looseTabMoves,
    ...plan.newGroups.flatMap((group) => group.tabMoves),
  ].filter((move) => move.requiresMove).length;
}

async function validatePreApply(api, snapshot, destinationWindowId) {
  const destination = await api.windows.get(destinationWindowId);

  if (destination.type !== "normal" || destination.incognito) {
    throw new Error("Destination is no longer an eligible normal window.");
  }

  const liveTabs = new Map((await api.tabs.query({})).map((tab) => [tab.id, tab]));

  for (const expected of snapshot.windows.flatMap((window) => window.tabs)) {
    const live = liveTabs.get(expected.id);

    if (
      !live ||
      live.windowId !== expected.windowId ||
      live.groupId !== expected.groupId
    ) {
      throw new Error(`Tab ${expected.id} changed after preview. Refresh the plan.`);
    }
  }

}

async function validateApplied(api, snapshot, plan, affectedGroups, anchors) {
  const destinationTabs = new Map(
    (await api.tabs.query({ windowId: plan.destinationWindowId })).map((tab) => [
      tab.id,
      tab,
    ]),
  );

  for (const expected of snapshot.windows.flatMap((window) => window.tabs)) {
    const live = destinationTabs.get(expected.id);

    if (!live) {
      throw new Error(`Tab ${expected.id} did not reach the destination window.`);
    }
    if (expected.pinned && live.groupId !== NO_GROUP) {
      throw new Error(`Pinned tab ${expected.id} was grouped.`);
    }
  }

  const lastGroupedIndex = Math.max(
    -1,
    ...[...destinationTabs.values()]
      .filter((tab) => tab.groupId !== NO_GROUP)
      .map((tab) => tab.index),
  );

  for (const move of plan.looseTabMoves.filter((item) => !item.pinned)) {
    const live = destinationTabs.get(move.tabId);

    if (live.groupId !== NO_GROUP) {
      throw new Error(`Loose tab ${move.tabId} was grouped.`);
    }
    if (live.index < lastGroupedIndex) {
      throw new Error(`Loose tab ${move.tabId} was not placed after the groups.`);
    }
  }

  if (
    plan.activeTabId !== null &&
    !destinationTabs.get(plan.activeTabId)?.active
  ) {
    throw new Error(`Active tab ${plan.activeTabId} was not restored.`);
  }

  const mergedGroupIds = new Set(
    plan.newGroups.flatMap((group) => group.mergeGroupIds ?? []),
  );

  for (const group of plan.preservedGroups) {
    if (mergedGroupIds.has(group.id)) {
      continue;
    }
    // Collapsed state is not checked: Firefox can expand a group on its own, and
    // that must not fail an apply that placed every tab correctly.
    const live = await api.tabGroups.get(group.id);

    if (
      live.windowId !== plan.destinationWindowId ||
      live.title !== group.title ||
      live.color !== group.color
    ) {
      throw new Error(`Preserved group ${group.id} failed validation.`);
    }
  }

  for (const group of affectedGroups) {
    for (const tabId of group.tabIds) {
      if (destinationTabs.get(tabId)?.groupId !== group.groupId) {
        throw new Error(`Rule group ${group.groupId} failed validation.`);
      }
    }
  }

  for (const [windowId, anchorId] of anchors) {
    const tabs = await api.tabs.query({ windowId });

    if (tabs.length !== 1 || tabs[0].id !== anchorId) {
      throw new Error(`Source window ${windowId} is not safe to close.`);
    }
  }
}
