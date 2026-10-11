---
name: Nested app dependency resolution
description: Dependency loading for the imported attendance app nested below the workspace root.
---

Keep runtime imports as package names so Node can resolve dependencies installed in the app directory or an ancestor; hardcoded `./node_modules/...` paths break startup. For publishing, resolve both build and run paths from the actual Replit workspace root, and run a clean install against the nested repository's lockfile.

**Why:** The imported repository sits below the Replit workspace root, and stale app-local `node_modules` were included in the deployed image despite being ignored by Git. They shadowed the clean ancestor install and lacked Linux x64 runtime libraries, crashing the server before it bound its HTTP port.

**How to apply:** When changing deployment setup, use workspace-relative paths, remove generated app-local `node_modules` from the build image, then run `npm ci --prefix <nested repository>` from its lockfile. Keep module imports package-based, then smoke-test the supervisor and HTTP readiness routes before publishing.