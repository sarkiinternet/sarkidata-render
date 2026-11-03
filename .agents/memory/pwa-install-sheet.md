---
name: PWA launch and install
description: SarkiData's standalone entry behavior and browser install preview rules.
---

In standalone mode, start on the login screen and never show the marketing landing page, even if a prior session is restored. Keep the normal browser landing page unchanged.

**Why:** The user explicitly chose a login-first entry for the installed app.

**How to apply:** Preserve this route rule during PWA startup and back-navigation changes without changing API behavior.

The install progress ring must run for at least ten seconds after acceptance. Show “Installed” only after the browser confirms installation; if confirmation is late, hold near completion instead of guessing.

**Why:** A timer alone cannot prove installation completed.

**How to apply:** Use the browser's install-complete event as confirmation and keep the progress state honest.

Keep the PWA name, description, icon, and public signed-out screenshot in the manifest. Android browsers own the native install-sheet layout; app code cannot style it directly.

**Why:** Manifest screenshots let supported browsers show a richer install preview while preserving the direct native install flow.

**How to apply:** Use app CSS for the in-page install button and manifest metadata for the browser sheet. Never use a signed-in wallet screenshot or other personal account data in install imagery.
