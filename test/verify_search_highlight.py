"""Verify the search-query highlight contract on the shipped sidebar and switcher documents.

This is a pure style check: it serves the real `src/` directory over HTTP and reads computed styles,
so it needs no extension APIs, no Chrome fixtures and no background worker. It pins the two states
the user asked for, on every search surface that exists in the product:

* an empty field must keep its previous quiet look (proved by deleting the new rules from CSSOM and
  requiring an identical computed style);
* a non-empty query must be visibly highlighted, must keep its geometry, and must stay readable in
  both themes (relative-luminance contrast ratio of the value against the field's own background).

The Recent sidebar input and the popup switcher input are created here with exactly the element
shape `MruView.mount()` produces (`src/mru/view.js`), because those inputs are generated at run time
and therefore are not present in the shipped HTML. `test/verify_mru_switcher.py` additionally checks
the same behaviour on the real extension instances.

Reuse an installed Chromium with `--executable`; acquiring a new Playwright browser revision is a
host installation and stays outside this check's scope.
"""

import argparse
import re
import tempfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

from browser_finder import find_chromium_executable

ROOT = Path(__file__).resolve().parents[1] / "src"

# Computed properties that fully describe the field's surface. Border sides are read separately
# because the `borderColor` shorthand serializes to "" whenever the four sides differ.
SURFACE_PROPERTIES = (
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
    "backgroundColor",
    "boxShadow",
    "outlineStyle",
    "outlineWidth",
    "color",
)

# Every search input the product exposes. `selector` locates the field; `build` recreates the
# run-time-generated ones with the same classes, placeholder and role as the shipped view code.
SURFACES = (
    {"name": "sidebar search", "selector": "#search-input", "build": None, "sidebar": True},
    {
        "name": "sidebar recent search",
        "selector": ".search-input-wrapper .mru-search",
        "build": """() => {
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'mru-search sidebar-search-input';
            input.placeholder = 'Search recent tabs...';
            input.value = '';
            document.querySelector('.search-input-wrapper').prepend(input);
        }""",
        "sidebar": True,
    },
    {
        "name": "popup switcher search",
        "selector": "#mru-popup-root .mru-search",
        "build": """() => {
            const root = document.createElement('main');
            root.id = 'mru-popup-root';
            root.className = 'mru-root';
            root.append(document.createElement('div'));
            document.body.append(root);
            const input = document.createElement('input');
            input.type = 'search';
            input.className = 'mru-search';
            input.placeholder = 'Find a recently viewed tab…';
            input.value = '';
            root.prepend(input);
        }""",
        "sidebar": False,
    },
)

QUERY = "github pull requests"


def luminance(color: str) -> float:
    """sRGB relative luminance of an `rgb(...)`/`rgba(...)` computed color, WCAG 2.x definition."""
    channels = [int(part) / 255 for part in re.findall(r"\d+", color)[:3]]
    linear = [value / 12.92 if value <= 0.03928 else ((value + 0.055) / 1.055) ** 2.4 for value in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def contrast_ratio(first: str, second: str) -> float:
    """WCAG contrast ratio between two opaque colors, independent of which one is the text."""
    lighter, darker = sorted((luminance(first), luminance(second)), reverse=True)
    return (lighter + 0.05) / (darker + 0.05)


def read_surface(page, selector: str) -> dict:
    """Snapshot the computed surface properties plus the box, so a highlight cannot silently resize."""
    return page.locator(selector).evaluate(
        """(element, properties) => {
            const style = getComputedStyle(element);
            const box = element.getBoundingClientRect();
            const surface = Object.fromEntries(properties.map(key => [key, style[key]]));
            surface.box = [box.width, box.height];
            return surface;
        }""",
        list(SURFACE_PROPERTIES),
    )


def write_query(page, selector: str, value: str) -> dict:
    """Set the field's value, drop focus, and return its surface.

    Focus must be released before measuring: in forced-colors mode Chrome paints the border of a
    focused input with the palette's Highlight, which would mask whether our own rule is what keeps
    the signal. It is also the state a user sees while reading the tab list.
    """
    page.locator(selector).fill(value)
    page.evaluate("() => document.activeElement?.blur()")
    return read_surface(page, selector)


def remove_highlight_rules(page) -> int:
    """Delete the content-dependent rules from CSSOM.

    Removing the rules and re-measuring proves that an empty field renders exactly the same with and
    without them, instead of comparing against hardcoded colors that a future theme change would
    break. Returns the number of deleted rules so a silent selector rename cannot turn this into a
    no-op. Callers reload the page afterwards, because the deletion is intentionally irreversible
    within a document.
    """
    return page.evaluate(
        """() => {
            let removed = 0;
            for (const sheet of document.styleSheets) {
                let rules;
                try { rules = sheet.cssRules; } catch (error) { continue; }
                for (let index = rules.length - 1; index >= 0; index--) {
                    const selector = rules[index].selectorText || '';
                    if (selector.includes(':placeholder-shown')) { sheet.deleteRule(index); removed++; }
                }
            }
            return removed;
        }"""
    )


class QuietHandler(SimpleHTTPRequestHandler):
    """Serve `src/` without logging every request into an agent session's console."""

    def log_message(self, format, *args):  # noqa: A002 - signature fixed by http.server
        pass


def prepare(state: dict, surface_index: int) -> None:
    """Reload the sidebar so CSSOM is pristine, then rebuild the state this measurement needs."""
    page = state["page"]
    page.reload()
    for surface in SURFACES[: surface_index + 1]:
        if surface["build"]:
            page.evaluate(surface["build"])
    page.eval_on_selector("#search-clear", "button => button.style.display = 'block'")
    page.evaluate("dark => document.body.classList.toggle('dark-mode', dark)", state["theme"] == "dark")


def check_surface(page, surface: dict) -> dict:
    """Exercise the empty -> filled -> cleared cycle for one surface in the current theme."""
    selector = surface["selector"]
    empty = write_query(page, selector, "")
    filled = write_query(page, selector, QUERY)

    # Highlight present, and only as a surface change: an identical box keeps the search row stable.
    assert filled["borderTopColor"] != empty["borderTopColor"], f"{surface['name']}: query has no accent border"
    assert filled["backgroundColor"] != empty["backgroundColor"], f"{surface['name']}: query has no accent surface"
    assert filled["boxShadow"] != empty["boxShadow"], f"{surface['name']}: query has no accent ring"
    assert filled["box"] == empty["box"], f"{surface['name']}: highlight changed the field geometry"
    for side in ("borderRightColor", "borderBottomColor", "borderLeftColor"):
        assert filled[side] == filled["borderTopColor"], f"{surface['name']}: {side} is not part of the highlight"

    # The typed value must stay readable on the highlighted surface in whichever theme is active.
    value_contrast = contrast_ratio(filled["color"], filled["backgroundColor"])
    assert value_contrast >= 4.5, f"{surface['name']}: query text contrast {value_contrast:.2f} < 4.5"

    # Clearing must return the field to the exact empty look, not merely to "some" neutral surface.
    cleared = write_query(page, selector, "")
    assert cleared == empty, f"{surface['name']}: clearing the query did not restore the empty look"

    return {"value_contrast": round(value_contrast, 2)}


def check_clear_button(page, surface: dict) -> dict:
    """The clear glyph shares the highlighted surface, so it must keep control-level contrast there."""
    if not surface["sidebar"]:
        return {}
    filled = write_query(page, surface["selector"], QUERY)
    glyph = page.eval_on_selector("#search-clear", "button => getComputedStyle(button).color")
    ratio = contrast_ratio(glyph, filled["backgroundColor"])
    write_query(page, surface["selector"], "")
    assert ratio >= 3, f"clear button contrast {ratio:.2f} < 3 on the highlighted field"
    return {"clear_contrast": round(ratio, 2)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", type=Path, help="Reuse an installed full Chromium instead of the Playwright revision")
    parser.add_argument("--artifacts-dir", type=Path, help="Keep light/dark screenshots of both states in a fresh folder here")
    args = parser.parse_args()
    if args.executable is None:
        discovered = find_chromium_executable()
        if discovered:
            args.executable = Path(discovered)

    artifacts = Path(tempfile.mkdtemp(prefix="search-highlight-", dir=args.artifacts_dir)) if args.artifacts_dir else None
    server = ThreadingHTTPServer(("127.0.0.1", 0), lambda *handler_args, **handler_kwargs: QuietHandler(
        *handler_args, directory=str(ROOT), **handler_kwargs))
    Thread(target=server.serve_forever, daemon=True).start()
    state = {"sidebar_url": f"http://127.0.0.1:{server.server_port}/sidebar.html", "theme": "light"}

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                headless=True,
                executable_path=str(args.executable) if args.executable else None,
            )
            try:
                page = browser.new_page(viewport={"width": 420, "height": 780})
                page.goto(state["sidebar_url"])
                state["page"] = page
                evidence = {}

                # 1. Behaviour with the shipped rules: highlight, readability and a stable box.
                for theme in ("light", "dark"):
                    state["theme"] = theme
                    evidence[theme] = {}
                    for index, surface in enumerate(SURFACES):
                        prepare(state, index)
                        evidence[theme][surface["name"]] = check_surface(page, surface)
                        evidence[theme][surface["name"]].update(check_clear_button(page, surface))

                # 2. Proof that an empty field is untouched: with the content-dependent rules deleted it
                #    must compute to exactly the same surface, and a filled field must fall back to that
                #    neutral surface, so the rules are the only difference between the two states.
                evidence["neutral_baseline"] = {}
                for theme in ("light", "dark"):
                    state["theme"] = theme
                    evidence["neutral_baseline"][theme] = {}
                    for index, surface in enumerate(SURFACES):
                        prepare(state, index)
                        selector = surface["selector"]
                        with_rules = write_query(page, selector, "")
                        filled_with_rules = write_query(page, selector, QUERY)
                        assert filled_with_rules != with_rules, (
                            f"{surface['name']} ({theme}): a query is not highlighted by the shipped rules")

                        assert remove_highlight_rules(page) >= 1, "The content-dependent highlight rule is missing from the shipped CSS"
                        without_rules = write_query(page, selector, "")
                        filled_without_rules = write_query(page, selector, QUERY)

                        assert with_rules == without_rules, (
                            f"{surface['name']} ({theme}): the highlight rule changed the empty field, "
                            f"{with_rules} != {without_rules}")
                        assert filled_without_rules == without_rules, (
                            f"{surface['name']} ({theme}): a filled field is only highlighted by the removed rule")
                        evidence["neutral_baseline"][theme][surface["name"]] = without_rules

                # 3. Forced-colors (Windows High Contrast) replaces the surface with the system canvas and
                #    forces box-shadow to none, so the signal is restated with the palette's Highlight color.
                #    Only our own rule is asserted here: the media feature is emulated, the forced palette is
                #    Chrome's, so the comparison is between the empty and the filled field of the same mode.
                evidence["forced_colors"] = {}
                for index, surface in enumerate(SURFACES):
                    prepare(state, index)
                    selector = surface["selector"]
                    normal_empty = write_query(page, selector, "")
                    page.emulate_media(forced_colors="active")
                    forced_empty = write_query(page, selector, "")
                    forced_active = write_query(page, selector, QUERY)
                    page.emulate_media(forced_colors="none")
                    normal_active = write_query(page, selector, QUERY)

                    assert forced_active["borderTopColor"] != forced_empty["borderTopColor"], (
                        f"{surface['name']}: forced colors lose the query highlight")
                    assert forced_active["box"] == normal_active["box"] == normal_empty["box"], (
                        f"{surface['name']}: the forced-colors highlight resized the field")
                    evidence["forced_colors"][surface["name"]] = {
                        "empty": forced_empty["borderTopColor"], "query": forced_active["borderTopColor"]}

                if artifacts:
                    # Capture the persistent (unfocused) state the user sees while reading the tab list,
                    # plus the focused state, because the browser's native focus ring draws on top.
                    for theme in ("light", "dark"):
                        state["theme"] = theme
                        prepare(state, 0)
                        page.locator("#search-input").fill(QUERY)
                        page.screenshot(path=str(artifacts / f"search-highlight-focused-{theme}.png"),
                                        clip={"x": 0, "y": 40, "width": 420, "height": 140})
                        page.evaluate("() => document.activeElement.blur()")
                        page.screenshot(path=str(artifacts / f"search-highlight-{theme}.png"),
                                        clip={"x": 0, "y": 40, "width": 420, "height": 140})
                        page.locator("#search-input").fill("")
                        page.evaluate("() => document.activeElement.blur()")
                        # The real sidebar hides the clear glyph when the field is empty; the checks above
                        # force it visible, so restore the shipped state before capturing the evidence.
                        page.eval_on_selector("#search-clear", "button => button.style.display = 'none'")
                        page.screenshot(path=str(artifacts / f"search-empty-{theme}.png"),
                                        clip={"x": 0, "y": 40, "width": 420, "height": 140})

                print("search highlight checks passed", flush=True)
                for theme in ("light", "dark"):
                    print(f"  {theme}: " + ", ".join(
                        f"{name} value-contrast={data['value_contrast']}"
                        + (f" clear-contrast={data['clear_contrast']}" if "clear_contrast" in data else "")
                        for name, data in evidence[theme].items()), flush=True)
                print(f"  forced-colors border: {evidence['forced_colors']}", flush=True)
                if artifacts:
                    print(f"artifacts: {artifacts}", flush=True)
            finally:
                browser.close()
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
