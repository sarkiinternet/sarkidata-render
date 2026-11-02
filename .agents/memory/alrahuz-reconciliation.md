---
name: Alrahuz order reconciliation
description: Safe handling of data purchases whose provider response times out.
---

The provided Alrahuz Postman collection documents `GET /api/data/` for paginated data transactions and `GET /api/data/{id}` for a transaction's status. A timed-out order without an ID can be matched from the list only when recipient, network, plan, and Lagos-local transaction time identify exactly one record; otherwise leave it unresolved.

**Why:** A purchase can be accepted even when the HTTP response times out. The list's `create_date` is Lagos local time without a timezone offset, so compare it as UTC+01:00; a blind retry or refund can cause duplicate delivery or an incorrect debit.

**How to apply:** Query the documented transaction endpoint after a unique list match. Never replay an ambiguous purchase, and preserve the debit until the provider confirms success or failure.
