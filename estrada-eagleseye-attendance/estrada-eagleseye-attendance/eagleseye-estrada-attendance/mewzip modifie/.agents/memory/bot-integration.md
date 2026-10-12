---
name: Bot integration constraints
description: Durable constraints for the attendance system's Discord and Telegram bot integrations.
---

Discord bot access is intentionally limited to the Guilds intent because the default bot configuration rejects privileged Message Content access. Discord is used for outbound attendance notifications and summaries, with the target guild name configured as Yozpyr's Server and an optional channel override.

**Why:** Enabling Discord message-content handling caused a valid bot token to fail at login with Discord's “Used disallowed intents” error.

**How to apply:** Keep interactive attendance commands on Telegram, where group polling and command registration are enabled. If Discord commands are later required, use slash/application commands or explicitly enable the privileged intent in Discord before adding message-content handling.

Replit PostgreSQL is also used as a cross-instance advisory lock for Telegram long polling; MongoDB remains the durable attendance store.

**Why:** More than one running app instance polling the same Telegram token produces Telegram's 409 `getUpdates` conflict and makes the bot appear offline.

**How to apply:** Acquire the singleton lock before starting Telegram polling, and keep it on a checked-out database connection for the poller's lifetime. The lock governs `getUpdates` only: every Autoscale replica must still be able to send Telegram API messages. If Replit Database is unavailable, do not start an unlocked poller; retry and surface the polling status.

The attendance service must normalize the CommonJS import shape of `node-fetch`, because the installed v3 package exposes the callable fetch function as its `default` export.

**Why:** calling the module object directly makes Telegram authentication fail locally with `fetch is not a function`, even when the bot token is valid.

**How to apply:** support both a directly callable module (v2) and a `.default` function (v3) before using fetch for Telegram or webhook requests.