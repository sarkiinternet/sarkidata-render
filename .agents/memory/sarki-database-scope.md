---
name: Sarki database scope
description: The project-specific boundary for future database migrations and storage changes.
---

When changing Sarki's database implementation, preserve the existing API routes, request and response contracts, and business behavior. Keep changes limited to the database adapter, schema, and related dependencies unless the user explicitly expands the scope.

**Why:** the user has repeatedly emphasized that the APIs already work and database changes should not alter them.

**How to apply:** isolate SQL dialect and connection changes behind the database layer; do not refactor API handlers or purchase logic as part of a database migration.

Sarki uses the user's Neon PostgreSQL database through `DATABASE_URL`. Do not switch back to Replit's managed database unless the user explicitly asks. Keep the pool able to reach zero idle connections, release checked-out clients before provider/network calls, and close the pool during graceful shutdown.

**Why:** the user explicitly moved Sarki's data to Neon and requires the server to scale down to zero when traffic stops to avoid idle billing.

**How to apply:** keep pool idle settings short and do not hold a database client across external API work; preserve existing API contracts and purchase behavior.
