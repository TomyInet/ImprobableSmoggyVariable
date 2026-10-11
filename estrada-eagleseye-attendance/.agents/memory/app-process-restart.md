---
name: In-app process restart supervision
description: How a user-triggered full restart can replace the server without ending the managed app workflow.
---

A full restart initiated by an API request must not simply exit the server process unless the managed workflow is guaranteed to relaunch it. Use an explicit supervisor that recognizes the restart exit code, starts a fresh server process, and exits cleanly on workflow termination signals.

**Why:** A direct process exit can stop the Replit workflow instead of restarting the site. The supervised restart was verified by observing a changed server instance ID and both database clients reconnecting.

**How to apply:** Keep the server's restart signal and supervisor's restart handling aligned. Verify a full request-response restart and database reconnection, not just a browser reload.