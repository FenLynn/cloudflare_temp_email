# Dashboard inbox

`/dashboard?parent_origin=https%3A%2F%2F660415.xyz` is a read-only iframe entry.
It never logs in to Admin, saves a password, or exchanges a bearer token. The
parent and child accept messages only from their exact expected origins and
window references, with bounded in-flight requests and matched request IDs.

The Dashboard sends a bounded inbox query to its own Worker. That Worker verifies
the existing Cloudflare Access assertion and, when enabled, the existing Web
browser trust record for every read. The existing `TEMP_EMAIL` service binding
calls `DashboardMailEntrypoint.getInboxPage`. This producer executes only SELECTs
on `raw_mails` and exposes no arbitrary Admin route or mailbox credentials.

Reading, address filtering, existing pagination, local body rendering and
attachment/EML downloads are available. Sending, deletion, mailbox creation,
settings, keys and authorization remain at `/admin` under its existing checks.
There is no new database schema, secret, third-party token, refresh timer or
background job. The iframe uses manual refresh even if the standalone mailbox's
auto-refresh preference is enabled.

Publish the mailbox producer/frontend first, then the Dashboard Worker, then
the Dashboard iframe entry. Missing producer capability fails closed with 503;
it must never fall back to bypassing Admin authentication. To roll back, restore
the Dashboard entry first and revert the two additive server changes afterward.
Standalone `/admin` and incoming-mail automation remain independent throughout.
