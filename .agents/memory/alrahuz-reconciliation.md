---
name: Alrahuz order reconciliation
description: Safe handling of data purchases whose provider response times out.
---

Alrahuz's public pages checked here do not expose transaction-status lookup documentation. Do not invent a status endpoint or replay an ambiguous timed-out purchase. Obtain the provider's official lookup or callback contract before automating reconciliation.

**Why:** A purchase can be accepted even when the HTTP response times out, so a blind retry or refund can cause duplicate delivery or an incorrect debit.

**How to apply:** Settle unresolved orders only from a documented provider status or callback, and preserve the original debit until the outcome is confirmed.
