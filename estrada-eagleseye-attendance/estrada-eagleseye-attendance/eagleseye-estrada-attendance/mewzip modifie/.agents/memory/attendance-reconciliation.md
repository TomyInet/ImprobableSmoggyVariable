---
name: Attendance reconciliation
description: MongoDB is the durable attendance record, with verified Google Sheets synchronization and Sheets-only backfill.
---

MongoDB stores each attendance record scoped by spreadsheetId. Attendance flows save there first, then write and read the Google Sheets cell back to verify synchronization. Dashboard and summary reads reconcile both sources: an existing system mark repairs a missing or conflicting Sheets cell, while a Sheets-only mark is imported into MongoDB.

**Why:** Sheets writes can be interrupted or cells can be edited outside the app; writing Sheets first caused attendance to disappear from the system when the external write failed.

**How to apply:** new attendance reads and writes must use the active spreadsheet scope and preserve the system-first, verified-Sheets-sync behavior. Automated absence marking must skip the run when Sheets cannot be checked.