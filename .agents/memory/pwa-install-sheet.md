---
name: PWA install sheet
description: Why SarkiData's install preview is driven by the web app manifest.
---

Keep the PWA name, description, icon, and public signed-out screenshot in the manifest. Android browsers own the native install-sheet layout; app code cannot style it directly.

**Why:** Manifest screenshots let supported browsers show a richer install preview while preserving the direct one-tap native install flow.

**How to apply:** Use app CSS for the in-page install button and manifest metadata for the browser sheet. Never use a signed-in wallet screenshot or other personal account data in install imagery.
