# Handoff — search query highlight

Scope: every search field (sidebar tabs search, sidebar Recent search, popup switcher search) must stay visibly highlighted while it holds a query, and the value must stay readable in light and dark mode, including Windows High Contrast.

Verdict: **closed for the stated scope**. Candidate `feat/search-query-highlight`, based on `main` @ `e0fc401` (version 0.7.2). The exact verified commit hashes are listed in `git log --oneline e0fc401..feat/search-query-highlight`.

## Journey and failure matrix

| ID | Journey or failure | Expected | Observed | Evidence | Status |
| --- | --- | --- | --- | --- | --- |
| J1 | Type a query in the sidebar tabs search | field highlighted, tree filtered, value readable | as expected, light and dark | `verify_mru_switcher.py::search_query_highlight`, 11.5:1 light / 8.93:1 dark | pass |
| J2 | Switch to Recent with a query present | Recent field highlighted, the other mode's query preserved | as expected, both themes | same scenario, real extension page | pass |
| J3 | Popup switcher with a query | field highlighted, value readable | as expected, both themes | same scenario plus `popup-search-highlight-*.png` | pass |
| J4 | Clear the query | exact previous empty look | as expected | `verify_search_highlight.py`, CSSOM-deletion proof | pass |
| F1 | A background tree refresh reapplies the query | highlight stays without JavaScript state | as expected | CSS-only mechanism, no state to drift | pass |
| F2 | The highlight must not resize the search row | identical box | verified empty, filled, cleared, light, dark, forced colors | both checks compare bounding boxes | pass |
| F3 | Dark mode readability | at least 4.5:1 | 8.93:1 | contrast computed from live computed colors | pass |
| F4 | Windows High Contrast (`forced-colors: active`) | query still distinguishable, no resize | border switches from CanvasText to Highlight, box unchanged | emulated media in `verify_search_highlight.py` | pass |
| F5 | The clear glyph on the accent surface | at least 3:1 beside the value | 3.23:1 light, 4.46:1 dark | same check | pass |

## Confirmed defects

None identified within this scope.

## Open unknowns

- **Forced-colors rendering on a physical Windows High Contrast theme.** The media feature and our own rule are verified through emulation; the real system palette was not exercised on a live desktop. Cost: one manual browser run with Windows High Contrast enabled. Return trigger: a report that the highlight is not visible in a high-contrast theme.
- **`test/verify_mru_switcher.py` stops later in `tab_rows()`** with `TargetClosedError`: the switcher popup is dismissed when the options page takes focus. It reproduces identically with the pristine `styles.css` and with `--scenario tab-rows` alone, so it is a pre-existing harness race and not a regression of this change. Return trigger: someone owns the popup focus lifecycle in that scenario.

## Evidence locations

The browser runs keep their profiles, screenshots and `evidence.json` under the harness temp directory (`%TEMP%/opencode/mru-qa-*` and `%TEMP%/opencode/search-highlight-*`). They are disposable scratch and are left in place for manual removal.
