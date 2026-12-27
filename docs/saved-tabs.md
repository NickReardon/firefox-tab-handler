# Saved tabs

Status: the local list and autosaved windows are implemented. Sync and synced
windows are designed but not started.

## Ownership

- `src/saved-tabs.js` owns the stored document. Only the background script calls
  the functions that write it, and they run one at a time.
- `src/saved.js` is the list page. It reads the document directly and sends
  every change to the background script.

## Stored document

The document lives in `storage.local` under `savedTabs`:

```json
{
  "version": 1,
  "entries": {
    "<uuid>": {
      "name": "Research",
      "color": "blue",
      "createdAt": "2026-12-26T12:00:00.000Z",
      "revision": 1,
      "revisedBy": "<device uuid>",
      "tabs": [{ "url": "https://example.com/", "title": "Example" }]
    }
  },
  "deleted": ["<uuid>"]
}
```

- `color` is `null` for loose tabs. Those restore without a group.
- `name` is empty for a saved group that had no name.
- An entry's `tabs` never change. Only `name` can be edited, and each rename
  raises `revision`.
- Restoring and deleting both remove the entry and add its ID to `deleted`.
- An unknown `version` is refused, never overwritten.
- The device ID is stored separately under `savedTabsDeviceId`.

## Ordering for safety

- Save: store the entry, then close its tabs. A tab that navigated in between
  stays open.
- Restore: open every tab, then remove the entry. If opening fails, close the
  tabs already opened and keep the entry.
- An interruption between the two steps can leave a tab both open and saved. It
  never loses one.

## Autosaved windows

`src/autosave.js` keeps copies of all open windows, separate from the saved tabs
document. They are never synced, because that would put the whole browsing trail
in git history.

- `autosaveIndex` lists the copies, oldest first. Each copy's windows are stored
  under `autosave:<id>`, so a change rewrites one copy and not all of them.
- A session ID in `storage.session` tells sessions apart. Firefox clears it on
  exit, so a blank window after a crash starts a new session and cannot replace
  the copies from before it. Copies with no real tabs are not stored.
- The newest copy is replaced on each change, except when a window closed or the
  checkpoint before it is 10 minutes old. A copy kept because a window closed is
  marked `beforeClose` and has its own limit, so later checkpoints cannot push
  it out. `pruneIndex` holds the limits.
- Each index item records its copy's size in `bytes`, so the 10 MB limit is
  checked without loading the copies.
- The capture delay runs from the first change, so constant activity cannot
  postpone it.
- Restore skips a tab that fails instead of undoing the window, because the copy
  is kept either way.
- Known limit: an exit between storing the index and removing old copies leaves
  an unlisted copy behind. If that ever adds up, remove unlisted `autosave:`
  keys at startup.

## Planned sync

Sync will share this document through one file in a private GitHub repository.

Merge rules:

- Keep new entries from both sides.
- A deleted ID always wins, so an offline device cannot bring an entry back.
- For the same entry, the higher `revision` wins. Ties go to the greater
  `revisedBy`. Clocks are never compared.
- Validate the remote file before merging, and accept only `http` and `https`
  URLs from it.

To sync, fetch, merge, and write with the file's expected SHA, and repeat if
GitHub rejects the write as stale. Merging is repeatable, so no queue of pending
edits is needed.

Setup: a button opens GitHub's new repository page with the name and private
visibility filled in. The user installs a GitHub App on only that repository,
then signs in with a device code once per profile. The app needs only read and
write access to repository contents. No client secret or server is involved.

The token and sync status stay out of the document. Sync also needs an optional
browsing-activity data permission and updated privacy text, because the
extension currently makes no network requests.

## Planned synced windows

A synced window is one open window whose tabs follow it between machines. It is
separate from autosave, which stays local, and from saved entries, whose tabs
never change. Build saved tabs sync first, because this reuses its sign-in and
uploads.

### Behavior

- **Sync this window** is a per-window switch, off by default.
- **Open here** on another machine opens the window and links it. If it is
  already open there, that window is focused instead.
- When a newer version exists, the extension offers it, for example "Update this
  window: 4 added, 2 removed". It never changes an open window without asking,
  and it autosaves a copy first.
- Closing a window only stops syncing it on that machine. Deleting it everywhere
  is a separate action.
- Status is always visible: synced, waiting to upload, update available, or
  offline. **Sync now** uploads right away.

### Storage

Each synced window is its own file in the repository, `windows/<uuid>.json`. The
saved tabs document does not change. An edit then uploads one window, and two
machines editing different windows do not merge each other's data.

```json
{
  "version": 1,
  "groups": { "<group uuid>": { "name": "Research", "color": "blue" } },
  "tabs": [
    {
      "id": "<tab uuid>",
      "url": "https://example.com/",
      "title": "Example",
      "pinned": false,
      "group": "<group uuid>"
    }
  ]
}
```

Each machine also stores, locally, the last version its window matched. This is
the base for merging.

### Matching

- The window's UUID is attached with `sessions.setWindowValue`. Firefox window
  IDs are local and change on restart.
- If a second window with the same UUID appears, for example because Firefox
  restores the original after **Open here**, the first stays linked. The second
  is unlinked, stays open, and the user is told.
- A window that lost its tag is an ordinary window. It is never matched by its
  tabs, because a wrong guess could merge two unrelated windows.
- Tabs need their own UUIDs through `sessions.setTabValue`. Otherwise following
  a link looks like one tab removed and another added.

Tested on 2026-12-27 with a throwaway add-on in headless Firefox 140.17 ESR and
162. The window value was still there after:

- Closing and reopening the window in the same run.
- Quitting, then restarting with automatic session restore.
- Killing the process, then restarting with automatic session restore.
- Starting blank, then using Restore Previous Session.
- Closing the window, quitting, restarting, then reopening the closed window.

The value could be read as soon as `windows.onCreated` or `runtime.onStartup`
fired. On 162 the add-on was reloaded after each restart, so `onStartup` was
checked only on 140 ESR. The tests saved session data every second. Firefox's
default interval is longer, so a tag set just before a crash can be lost.

Not tested: tab values, including whether duplicating a tab copies its value.

### Merging

Compare the window and the remote file with the base, tab by tab:

- Changed on one side only: take that change.
- Removed on one side and untouched on the other: remove it.
- Removed on one side and changed on the other: keep the changed tab.
- Changed to different pages on both sides: keep both, and give one a new UUID.
- Order follows the remote file. Tabs added here go after their left neighbor.
- A group's name or color changed on both sides: the remote value wins.

The base moves forward only to a version the window really shows. If a newer
version is waiting, uploads for that window pause until the user updates it or
chooses to keep this window's version. Uploading a merged result without
updating the window would make its missing tabs look like removals later. The
replaced version stays in git history.

A file that is missing although a base exists was deleted elsewhere. Unlink the
window, leave it open, and do not recreate the file. This needs no list of
deleted IDs. A failed or denied request must not count as a missing file.

Container tabs and pages that are not `http` or `https` stay on their machine.
They are never uploaded or counted as removed. Tabs that disappear because their
window is closing do not count as removed either.

### Timing

- Upload 30 seconds after the last change, or 2 minutes after the first if
  changes continue. Upload nothing if nothing changed.
- Check for newer versions at startup, when a synced window gets focus after
  being away, and every few minutes while one is open.
- Keep the delays as named constants. They are not settings.
- Use the `alarms` API. Firefox may suspend the background script after about 30
  seconds idle, which would drop a `setTimeout` of that length.

### Costs

- It needs the `sessions` and `alarms` permissions. `sessions` can be requested
  when the user first syncs a window: `web-ext lint` accepts it as optional.
- Every synced window leaves its browsing trail in git history.
- Form data, logins, scroll position, and back history do not transfer.

## Known limits

- Deleted IDs are never cleaned up. The upgrade path is noted in
  `withoutEntry`.
- Container tabs are not saved. Restoring them needs the `cookies` permission.
- There is no import, search, or folder support.
