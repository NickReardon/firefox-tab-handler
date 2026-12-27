# Saved tabs

Status: the local list is implemented. Sync is designed but not started.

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
  checkpoint before it is 10 minutes old. `pruneIndex` holds the limits.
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

## Known limits

- Deleted IDs are never cleaned up. The upgrade path is noted in
  `withoutEntry`.
- Container tabs are not saved. Restoring them needs the `cookies` permission.
- There is no import, search, or folder support.
