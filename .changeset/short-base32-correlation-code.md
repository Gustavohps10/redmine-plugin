---
"@rastrokit/redmine-plugin": patch
---

Replace `[mc:<UUID>]` comment correlation markers with an 8-character Crockford Base32 short code (`Comment - R7K2M9W4` or `R7K2M9W4`), prevent duplication on comment edits, ignore ordinary 8-character words, and enforce version-aware comment length limits (255 chars on Redmine 3.4, 1024 chars on Redmine 5.x/6.x).
