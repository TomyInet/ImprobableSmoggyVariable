---
name: Current-day attendance source
description: The attendance system's authority and date-key rules for current-day counts.
---

For current-day attendance counts and routine reconciliation, the selected organization's live Google Sheets cells are authoritative; MongoDB mirrors those verified marks. If Sheets cannot be checked, do not show a MongoDB fallback count. Explicit scans and manual overrides remain intentional writes to Sheets.

**Why:** Month/day-only MongoDB keys allowed an old October 2 record to appear current, and stale MongoDB marks could disagree with blank cells in the live sheet.

**How to apply:** Use a year-qualified Manila date key for new attendance records. If reconciling a legacy month/day entry, treat it as today's only when that entry's `updatedAt` falls on the current Manila date; preserve older historical entries. Routine dashboard reads must never write MongoDB marks back into Sheets.