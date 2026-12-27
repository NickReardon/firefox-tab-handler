# AMO Listing Draft

## Name

Tab Organizer for Firefox

## Summary

Preview, consolidate, and organize Firefox tabs into native groups using deterministic local rules.

## Description

Tab Organizer for Firefox safely consolidates normal browser windows and
organizes loose tabs into Firefox's native tab groups.

- Preview full-window organization before applying it.
- Preserve pinned tabs and existing groups by default.
- Sort with ordered rules that match hostnames, URL text, or title text.
- Start with built-in rules, create your own set, and exclude unwanted matches.
- Merge matching tabs and exact-name groups into an existing destination group.
- Undo the most recent apply operation.
- Sort selected tabs directly from the tab context menu.
- Save tabs, groups, or a whole window to a local list and restore them later.
- Autosave open windows locally so they can be reopened after a crash.
- Import and export rule configurations.
- Export a sanitized tab inventory for building rules.
- Enable detailed local logging without recording tab titles or URLs.

All organization runs locally. The extension makes no network requests and
does not inspect page contents.

Context-menu actions apply immediately to the selected tabs. Undo restores the
layout before the most recent action and asks for confirmation if tracked tabs
have changed since then.

## Category

Tabs

## Privacy disclosure

The extension does not collect or transmit data. It reads tab titles and URLs
inside Firefox to build previews and apply organization rules. Rules, the
logging preference, one undo snapshot, and the titles and full URLs of tabs the
user chooses to save are stored locally in Firefox. Autosave also stores the
titles and full URLs of all open tabs outside private windows locally. It is on
by default, and turning it off deletes its copies.

Tab inventory export happens only after an explicit user action. Credentials
are always removed. Query strings and fragments are omitted unless the user
explicitly enables full URLs. Saved tabs export also requires a user action and
contains full URLs, because it is a backup.

## Reviewer notes

No account, payment, remote service, analytics, telemetry, advertising,
affiliate links, or remote code is used. The extension requires Firefox 140 or
newer because it uses native tab groups.

Suggested acceptance flow:

1. Open multiple normal windows containing pinned, grouped, and loose tabs.
2. Open the toolbar popup and inspect the preview.
3. Apply the plan, then use Undo last apply.
4. Open Edit rules to inspect the built-in defaults. Copy them to create a
   custom set, then edit, reorder, export, and import rules.
5. Right-click a tab selection to auto-sort or move matching tabs into a rule
   group. Confirm only selected tabs move, then undo the action.
6. Right-click a grouped tab and choose Save and close group. Open Saved tabs
   from the popup and restore it.

## Assets and links still needed

- At least one screenshot showing a useful organization preview.
- At least one screenshot showing the rule editor.
- Personal-site project page URL, replacing the GitHub homepage when ready.
- Ko-fi page URL for AMO's Contributions URL field and the personal-site page.
- Support email, if support should be available outside GitHub Issues.
