---
name: Sarki database scope
description: The project-specific boundary for future database migrations and storage changes.
---

When changing Sarki's database implementation, preserve the existing API routes, request and response contracts, and business behavior. Keep changes limited to the database adapter, schema, and related dependencies unless the user explicitly expands the scope.

**Why:** the user has repeatedly emphasized that the APIs already work and database changes should not alter them.

**How to apply:** isolate SQL dialect and connection changes behind the database layer; do not refactor API handlers or purchase logic as part of a database migration.

Sarki uses the user's Supabase PostgreSQL database through `SUPABASE_DATABASE_URL`. Do not switch back to Neon or Replit's managed database unless the user explicitly asks. Keep the pool able to reach zero idle connections, release checked-out clients before provider/network calls, and close the pool during graceful shutdown.

**Why:** the user chose Supabase to reduce database costs and authorized moving existing records from Neon.

**How to apply:** keep pool idle settings short and do not hold a database client across external API work; preserve API contracts and purchase behavior.

Supabase tables are backend-only: enable RLS with no client policies and revoke `PUBLIC`, `anon`, and `authenticated` table grants. Keep access through the server-side `postgres` connection; never expose its secret in browser code.

**Why:** the app uses its own authenticated API routes, and its public Supabase roles must not reach password hashes, sessions, wallet balances, or virtual-account data.

**How to apply:** when adding public-schema tables or changing the database schema, preserve the same backend-only access boundary and verify the server role still works.
