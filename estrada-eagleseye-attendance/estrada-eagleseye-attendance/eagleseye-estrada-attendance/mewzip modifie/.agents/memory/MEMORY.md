# Memory Index

- [Multi-tenant org isolation strategy](multi-org-isolation.md) — orgs are isolated by spreadsheetId, not a schema-wide orgId migration; keep new endpoints consistent with this.
- [Facial recognition architecture](facial-recognition-architecture.md) — client-side face-api.js backup attendance method sharing one camera with the QR scanner; fuzzy name matching flags ambiguous results instead of guessing.
- [Mobile scanner orientation and face states](mobile-scanner-orientation.md) — preserve natural camera orientation and distinguish empty, multiple, unmatched, and expired facial-recognition states.
- [Publishing startup behavior](publishing-startup.md) — bind the HTTP server before database or model initialization so Autoscale health checks can reach the app.
- [Bot integration constraints](bot-integration.md) — Telegram polling is single-instance on Autoscale; outbound bot API calls must remain available on every replica.
- [Attendance reconciliation](attendance-reconciliation.md) — MongoDB is durable, while Sheets is checked, repaired, and backfilled through verified organization-scoped reconciliation.
- [Nested app dependency resolution](nested-app-dependencies.md) — imported apps under a project root must use normal package resolution, not hardcoded local node_modules paths.
