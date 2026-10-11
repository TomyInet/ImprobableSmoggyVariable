---
name: Nested app dependency resolution
description: Dependency loading for the imported attendance app nested below the workspace root.
---

Keep runtime imports as package names so Node can resolve dependencies installed in the app directory or an ancestor; hardcoded `./node_modules/...` paths break startup. For publishing, resolve both build and run paths from the actual Replit workspace root, and run a clean install against the nested repository's lockfile.

**Why:** The imported repository sits below the Replit workspace root, and stale bundled native modules lacked Linux x64 runtime libraries. Installing at the wrong root or trusting those old modules can make the server crash before binding its HTTP port.

**How to apply:** When changing deployment setup, use workspace-relative paths and `npm ci --prefix <nested repository>` so dependencies come from its lockfile. Keep module imports package-based, then smoke-test the supervisor and HTTP readiness routes before publishing.