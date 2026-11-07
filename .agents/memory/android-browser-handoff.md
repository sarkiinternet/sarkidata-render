---
name: Android in-app browser handoff
description: Verified handoff behavior for SarkiData opened from TikTok on Android.
---

Automatically opening the same page in Chrome from TikTok's Android in-app browser was tested and confirmed to work. Preserve a small fallback message in case TikTok or Android blocks the handoff; do not require a tap for the normal handoff. The user said no iPhone handoff is needed because most users are on Android.

**Why:** the user confirmed the behavior works and specified the Android-first scope.

**How to apply:** keep the handoff scoped to Android in-app browsers, preserve the requested page URL, and show fallback instructions only when the automatic launch is blocked.
