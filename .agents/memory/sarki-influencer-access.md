---
name: Influencer account access
description: How a SarkiData user activates influencer access and how revocation applies.
---

Influencer invite IDs are redeemed while the person is signed into their existing SarkiData account; they do not create separate influencer credentials. Each invite can be redeemed once, and admin revocation must be enforced server-side.

**Why:** the user requested influencer login from the wallet using admin-generated, single-use IDs, with admin revocation.

**How to apply:** keep influencer permissions attached to the authenticated user and check active, unrevoked access on every influencer-only endpoint.
