---
name: Publishing startup behavior
description: Deployment startup ordering for the Node attendance service and Replit Autoscale health checks.
---

The HTTP server must bind to `0.0.0.0` and expose its health/root routes before connecting to MongoDB or warming heavyweight models.

**Why:** Replit Autoscale promotes the service only after an HTTP readiness check succeeds. Waiting for an external database connection can make a healthy application appear unavailable and fail publishing even when the database eventually connects.

**How to apply:** keep external-service initialization asynchronous after `app.listen()`. Database-backed routes should tolerate a not-yet-ready connection and report their own errors; never block the initial HTTP bind on MongoDB or model loading.

The current MongoDB driver rejects legacy `useNewUrlParser` and `useUnifiedTopology` connection options.

**Why:** those options were removed from the supported driver API and can leave the service in a degraded state even when the connection string and database are valid.

**How to apply:** pass only options still supported by the installed driver, such as the selected database name, when establishing the MongoDB connection.