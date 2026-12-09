# Search query highlight — design

Date: 2026-12-09
Status: implemented on `feat/search-query-highlight`

## Intent

Any search field in the product filters the tab list while it holds text: the sidebar search filters the open-tab tree, the Recent view's search filters the recency list, and the popup switcher's search filters its own list. The field itself looked exactly like an idle control, so a forgotten query could keep most tabs hidden with no visible cause. The field must announce its own content without making the empty state noisier.

## Goals

- Empty field: byte-identical to the previous look; it stays deliberately quiet.
- Non-empty field: visibly highlighted at a glance, readable from peripheral vision, without interaction.
- The typed value stays readable in light and dark mode.
- One mechanism covers the sidebar search, the Recent view search and the popup switcher search.
- No layout shift and no change to the search semantics, the placeholder or the clear button placement.

## Non-goals

- Highlighting the rest of the header row, the navigation arrows or the filtered rows.
- New colors outside the existing theme tokens.
- Persisting or restoring queries differently.

## Approaches for the state test

1. **CSS `:not(:placeholder-shown)` on the shared input classes (chosen).** Zero JavaScript, no duplicated state: the selector follows the live value, so typing, IME composition, script writes, `clearSearch()` and the Recent/popup mode swaps are all covered, and the empty state cannot match the rule at all.
2. **A JS class toggled on `input`, clear and mount.** Would duplicate the value in the DOM and could drift after programmatic writes or a mode switch; `MruView` owns a separate input instance per surface, so each one would need its own synchronization.
3. **`input:valid`/`:invalid` with `required`.** Abuses constraint validation, interferes with form and assistive-technology semantics, and has no better coverage than `:placeholder-shown`.

## Highlight treatments compared

- **A (chosen):** `border-color: var(--active-border)`, `background-color: var(--active-bg)`, `box-shadow: 0 0 0 1px var(--active-border)`.
- **B:** accent border plus a 2px ring, no surface change. Reads as a focus ring and is weaker at a glance, which is exactly the failure being fixed.
- **C:** A with a 2px ring. Heavier without adding signal.

Treatment A reuses the app's existing "active" pair, which the themes already guarantee to be readable in both modes, and speaks the same language as active tabs, Live Only and Recent.

## Decisions and rationale

- **`box-shadow` rather than `outline` for the ring.** The native focus outline stays independent, so focus and "there is a query" remain distinguishable, and a shadow never participates in layout.
- **Clear glyph moved from `#888` to `var(--group-text)`.** The glyph now sits on the accent surface; the fixed gray fell below the 3:1 control-contrast floor in dark mode. The token keeps the exact previous light-mode value (`#888`) and uses `#aaa` in dark mode.
- **Forced colors restated with `Highlight`.** Windows High Contrast forces `box-shadow` to `none` and the surface to the system canvas, which would erase the signal. A media-query override sets `border-color: Highlight`, the palette's own "selected" color, which is guaranteed distinguishable from `CanvasText` and needs no width, padding or outline change. Border width was rejected because the vertical auto height grew by 2px, and an inset outline was rejected because it would override the native focus ring.
- **No width, padding or font change.** The ring is drawn outside the border box and the forced-colors variant changes only a color, so no state moves the search row.

## Acceptance

- The empty field computes to an identical surface with and without the new rules (proved by deleting them from CSSOM).
- A non-empty field differs in border, surface and ring, with an unchanged box.
- Query text contrast is at least 4.5:1 in both themes on all three surfaces; the clear glyph keeps at least 3:1.
- Clearing restores the empty surface exactly.
- Under emulated `forced-colors: active`, the query field's border differs from the empty one and the box is unchanged.
