---
name: Sarki passkey security
description: SarkiData's account recovery and biometric handling boundaries.
---

SarkiData passkeys are optional device verification. The biometric template stays on the user's device; the server stores only the credential ID and public key. Keep password sign-in as a fallback, and do not promise fingerprint-only because a device may use face recognition or its screen lock instead.

**Why:** WebAuthn lets the device confirm user presence without exposing biometric data to the app, and device alternatives improve accessibility.

**How to apply:** For passkey or session-expiry changes, require user verification, keep passkeys optional, preserve password access, and never collect biometric scans.
