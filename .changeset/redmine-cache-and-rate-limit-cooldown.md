---
"@rastrokit/redmine-plugin": patch
---

Add short-lived in-memory caches for current user, observer timeline queries, and correlation lookups, and activate a client-side HTTP 429 cooldown with Retry-After handling when rate-limited or receiving burst 403 responses from proxies/WAFs.
