# Tab Organizer for Firefox

A Firefox-first extension for safely consolidating normal browser windows and organizing loose tabs into native tab groups.

The extension plans changes before applying them. It preserves pinned tabs and existing groups by default, works locally, and does not inspect page contents.

See [the MVP plan](docs/mvp-plan.md) for scope and acceptance criteria.

Source code and issue tracking are hosted on
[GitHub](https://github.com/NickReardon/firefox-tab-handler). Public releases
will be installed through Firefox Add-ons so Mozilla signing and automatic
updates remain authoritative.

## Install for development

Run `pnpm install --frozen-lockfile`, then either:

- Run `pnpm run run` to launch Firefox with a temporary profile.
- Open `about:debugging`, choose **This Firefox**, choose **Load Temporary Add-on**, and select `src/manifest.json`.

Temporary add-ons are removed when Firefox restarts. The ZIP produced by
`pnpm run build` is unsigned and is not a permanent-install release artifact.
See [the release guide](docs/release.md) before distributing it.

## Rules

Open **Edit rules** from the extension popup. Rules run from top to bottom and
the first match wins. Each rule assigns loose, unpinned tabs to a native group
by exact hostname, URL text, or title text. Existing groups remain intact.
If the destination already has a group with the exact rule name, matching tabs
and other exact-name groups join it, retaining its color and collapsed state.
Rules with the same name share one group.
After Apply, pinned tabs remain first, groups follow, and unmatched unpinned
tabs are placed last in their preserved window and tab order.

Each rule can also list **Don't include** hostnames, URL text, or title text.
A tab that matches an exclusion skips that rule and moves on to the next one,
so a title rule for `unreal engine` can exclude `mail.google.com` and leave
newsletters in the mail group.

A rule marked **Possible match only** never sorts tabs automatically. It only
offers its group in the tab context menu. Pair it with a normal rule of the
same name to suggest extra sites for a group, such as a possible-match Gaming
rule for `www.youtube.com` next to the normal Gaming rule for game stores.
Possible-match names still count when the full plan merges groups that share a
name.

### Default and custom rules

The extension ships a default rule set covering communication, docs, AI,
development, research, school, gaming, media, social, news, and shopping
sites. Its order is app sites (mail, chat, docs) first, then topic title
phrases, then content sites, so a topic such as `unreal engine` wins over
YouTube or Reddit but not over Gmail.

Defaults apply until you make your own set, either by copying the defaults or
by starting empty. Once you have a custom set, defaults are ignored entirely
and extension updates never change your rules. From your set you can copy any
default group back in, or revert to defaults, which deletes your set after a
confirmation.

## Tab context menu

Right-click a tab, or a selection of tabs, for quick actions:

- **Auto-sort into X** groups the selected loose tabs by their first matching
  rule. For a selection it shows the tab count and up to two group names.
  Grouped tabs are never pulled out of their group by auto-sort.
- **Other possible groups** lists every other group the selected tabs match,
  normal rules first in rule order and then possible-match rules. **Move tab
  into X** moves the matching tabs into that group, including tabs from other
  groups. A group is left out when auto-sort already moves the same tabs there.
- **Preview full plan** opens the popup.
- **Save and close tab** and **Save and close group** move tabs to the
  [saved tabs](#saved-tabs) list.

Context actions apply immediately because they touch only the selected tabs in
one window. The full organization always shows a preview first.

## Saved tabs

Save tabs to a list and close them, then restore them later:

- **Save and close tab** in the tab context menu saves the clicked tab, or the
  whole selection as one entry.
- **Save and close group** saves the clicked tab's group with its name and color.
- **Save and close window** in the popup saves each group as its own entry and
  the loose tabs as another. The window stays open.

Tabs close only after Firefox confirms the entry was stored. If storing fails,
nothing closes. These tabs are always left open: pinned tabs, container tabs,
tabs hidden by another extension, and pages that are not `http` or `https`,
such as `file:` and `about:` pages.

Open **Saved tabs** from the popup to restore, rename, delete, or export
entries. Restoring opens the tabs in that window, recreates the group, and
removes the entry. Each page loads only when you first select its tab. If any
tab cannot be opened, the tabs already opened are closed and the entry is kept.

Undo does not reopen saved tabs. Restore the entry instead. Deleting an entry
cannot be undone. Removing the extension deletes the list, so export it first.
See [the saved tabs design](docs/saved-tabs.md) for the storage format.

## Autosaved windows

The extension keeps copies of your open windows in case Firefox cannot restore
them. Try Firefox's own **History > Restore Previous Session** first. To use a
copy, open **Saved tabs** and look under **Autosaved windows**.

- A copy is made about 5 seconds after tabs change, and only if something
  differs. Nothing is closed.
- Each copy holds every tab's URL and title, its window, order, and pinned
  state, and its group's name and color. It does not hold form data, scroll
  position, or back history.
- For the current session and the one before it, the extension keeps up to 10
  regular copies, about 10 minutes apart, and up to 10 more taken before a window
  closed. A session is one run of Firefox.
- For 9 older sessions, it keeps the last copy and the ones taken before a window
  closed.
- Copies use at most about 10 MB in total. Past that, the oldest go first.
- Restore one window or all of them. They open as new windows, and the copy is
  kept. The first tab in each window loads, and the rest load when selected.
- Container tabs and pages that are not `http` or `https` are listed with their
  URLs but not reopened.

Copies stay on this device and are not part of the saved tabs export. They also
remain after you clear Firefox's history. To delete them, turn off **Autosave
open windows** on the same page. Private windows are never copied. Removing the
extension or losing the Firefox profile deletes the copies.

## Undo

Undo reverts the last action only, whether it came from the popup or the
context menu. It restores the layout captured before that action, except for
tabs you moved to another window or group, pinned or unpinned, or closed
afterward. Those stay where you put them, and the popup reports how many were
skipped. Undo does not track reordering within a group, so it restores the
original order there. Tabs opened after the action stay with their group.

## Import and export

Rule configurations can be exported and imported from the options page. Import
shows added, changed, and removed rules before replacing saved rules, and an
import always creates or replaces your custom set. Exports use config version
3, which adds possible-match rules. Version 2 added exclusions. Version 1 and 2
files still import.

The popup exports a local tab inventory. Query strings and fragments are
removed by default; including them requires the explicit full-URL checkbox.

## Debug logging

Use the **Detailed background logging** checkbox in the extension popup. The
setting persists across extension and browser restarts.

Logs include operation stages, browser object IDs, counts, and failures. They do
not include tab titles or URLs.

## Privacy and permissions

The extension runs locally and makes no network requests. It uses `tabs` and
`tabGroups` to preview and apply organization, `menus` for the tab context menu, and
`storage` for rules, logging preference, one undo snapshot, saved tabs, and
autosaved copies of open windows. Private browsing is disabled.

Tab titles and URLs remain inside Firefox unless the user explicitly downloads
a tab inventory. Inventory URLs omit credentials, query strings, and fragments
by default. The full-URL checkbox includes query strings and fragments, but
credentials remain removed.

Saved tabs keep full titles and URLs, including query strings and fragments, in
Firefox's local extension storage. They leave Firefox only if you export them,
and that export contains the full URLs. Autosaved copies hold the same details
for all open tabs outside private windows. They cannot be exported.

## License

Tab Organizer for Firefox is licensed under the [Mozilla Public License 2.0](LICENSE).
