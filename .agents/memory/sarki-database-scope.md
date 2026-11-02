---
name: Sarki database scope
description: The project-specific boundary for future database migrations and storage changes.
---

When changing Sarki's database implementation, preserve the existing API routes, request and response contracts, and business behavior. Keep changes limited to the database adapter, schema, and related dependencies unless the user explicitly expands the scope.

**Why:** the user has repeatedly emphasized that the APIs already work and database changes should not alter them.

**How to apply:** isolate SQL dialect and connection changes behind the database layer; do not refactor API handlers or purchase logic as part of a database migration.
