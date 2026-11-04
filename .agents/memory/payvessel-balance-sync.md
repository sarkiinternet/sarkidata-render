---
name: PayVessel balance sync
description: How deposit webhooks reach Sarki's wallet UI without keeping Autoscale active.
---

PayVessel's webhook updates the wallet in PostgreSQL but does not notify a browser that is already open. Sarki uses a user-triggered balance check after a transfer instead of periodic balance polling.

**Why:** recurring database requests increase usage, while a persistent push connection can keep an Autoscale instance active; a webhook may also land on a different instance than the user's browser.

**How to apply:** preserve the manual post-transfer refresh unless the user explicitly requests real-time updates. Any push implementation must handle multi-instance delivery and scale-to-zero costs.
