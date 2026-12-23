// background.js
//
// Thin MV3 service-worker entry point. BackgroundRuntime owns the IndexedDB-primary core lifecycle
// and runtime message routing; this module registers the synchronous Chrome event listeners that
// wake a suspended worker and keep the background layer small.
//
// Listener ownership preserved from AGENTS.md keyboard shortcut rules: MRU wiring owns Chrome
// commands.onCommand and MRU focus/gesture handling; this module adds no competing shortcut
// listener. LiveTabSync owns native tabs/tabGroups ingestion; background only retains window
// lifecycle, bridge cleanup, and bounded tab-history bookkeeping outside LiveTabSync.

import { BackgroundRuntime } from './core/background-runtime.js';

export const coreRuntime = new BackgroundRuntime({ chrome });
coreRuntime.attachChromeListeners(chrome);
