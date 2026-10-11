---
name: Multi-org isolation strategy
description: How multi-tenant organization isolation was implemented in the Estrada attendance app, and the tradeoff behind it.
---

Organizations are isolated by each org's unique Google Sheet `spreadsheetId`, not by
adding an `orgId` field across every Mongo collection.

**Why:** the codebase already threaded `spreadsheetId` through nearly every
attendance function (roster loading, marking cells, Discord routing) before
multi-org support was requested. Two orgs never share a spreadsheetId, so
scoping every roster/attendance/Discord lookup by the active org's
spreadsheetId gives real data isolation without a risky schema-wide migration
across every collection.

**How to apply:** any new endpoint or background job that reads/writes
attendance, roster, or Discord data must resolve the active org's
spreadsheetId first (via the request's org-context resolver) and scope all
Sheets/Mongo/Discord calls to it — never operate on a global/unscoped roster
cache or a hardcoded default spreadsheet. Built-in legacy orgs are seeded into
the same Organization collection as user-created ones so they share one
lookup path, but their Sheets I/O stays on the original static-target code
path to avoid double-writes. Facial recognition is intentionally out of scope
for new orgs (only a reserved unimplemented stub) — surface this limitation
whenever discussing org onboarding.
