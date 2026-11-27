# New empty session

Add a **+** immediately to the right of Rename in the session selector. It creates a normally named, empty session in the current window. If more than one browsing tab would be unloaded, ask for confirmation; cancellation does not save, create, or unload anything. The old session and its logical tabs stay available in the selector. One internal placeholder keeps the window open without becoming a logical tab. Other windows, startup preferences, and crash recovery are unchanged.

Reuse bookmark-backed sessions and the existing workspace placeholder. Calling the ordinary switch handler unchanged would leave a saved `about:blank` in the destination. Opening a separate window instead would leave the original tabs loaded. The new action therefore saves its source tabs before closing them, then binds the new folder to the same window. A newly opened tab is not covered by a confirmation for earlier tabs.
