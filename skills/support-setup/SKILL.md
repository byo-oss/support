---
name: support-setup
description: Customer support for better-auth apps with @byo-oss/support. Use when adding a support widget or ticket inbox, letting customers open tickets in-app or by email, giving staff a shared queue, wiring support email (replies and inbound), attachments, org cleanup or notifications for support events, or exporting and uninstalling support data.
---

# @byo-oss/support

A better-auth plugin: tickets, messages and canned replies are rows in the app's own database, requesters are better-auth users, staff are members of one organization, and a React widget and inbox sit on top. Email in and out, attachments and events are opt-in.

The API reference is `node_modules/@byo-oss/support/llms.txt` once the package is installed, and the README has the schema and the exit path. Read them before writing calls; this skill covers the multi-file wiring and the gotchas.

## Setup

Work through these in order. Each step ends on a check; move on only when it holds.

1. **Install.** `npm install @byo-oss/support` (use the repo's package manager). It needs `better-auth` `^1.7.16`: upgrade an older better-auth first (1.6 is not supported), and `@better-auth/core` at the same version as `better-auth` (better-auth already depends on it; install it yourself when the package manager is strict about peers). `zod` `^4.6.6` is a peer: npm and pnpm install it when it's missing; with Yarn, or if the app is on zod older than 4.6.6 (zod 3 included), add or upgrade zod to 4.6.6 or later. Add `@wraps.dev/email` only for `wrapsMailer`, and `@aws-sdk/client-s3` only for `s3Storage` or `wrapsInbound`. Done when it's in the dependencies of the package that holds the better-auth config (and of the web app if that's a separate package), and that package's `better-auth` resolves to 1.7.16 or newer and its `zod` to 4.6.6 or newer.

2. **Staff organization.** Staff are members of one organization. Use the existing one for the vendor's team or create it, and put its id in config (`SUPPORT_STAFF_ORGANIZATION_ID`). Done when you can name the organization id and its members.

3. **Access control.** The organization plugin's default roles have no `support` actions. In the file that builds the app's `createAccessControl`, spread `supportStatements` from `@byo-oss/support/client` (browser-safe; access files are often shared with the client) next to `defaultStatements`, and add `supportRoles.owner`, `.admin` and `.member` to the matching `ac.newRole({ ...ownerAc.statements, ...supportRoles.owner })`. Give custom roles only the actions their staff need; roles apply in every organization, but only staff-organization members become agents. Done when the roles typecheck and a staff role includes `support`.

4. **Server plugins, in order.** In `betterAuth({ plugins })`: `organization({ ac, roles })`, **then** `support({ staffOrganizationId })`. If the order is reversed the migration can't create `supportTicket` (it references `organization`); if `organization()` is missing, boot throws `ORGANIZATION_PLUGIN_REQUIRED`. If the staff organization's id is only known after boot, pass a function (`staffOrganizationId: () => id`); it is resolved per request, so it must be synchronous and must not throw: look the id up at boot, then pass `() => id` (an `async` function is refused at boot; one that throws or returns a Promise counts as no staff organization). `staffOrganizationId: null` runs without agents and logs nothing. With `null` (or no staff organization) and a custom `authorize`, pass `isAgent` too, or every assignment and @mention fails with `NOT_AN_AGENT`. Done when the app boots without the "every agent endpoint will deny" warning.

5. **Migration.** `npx @better-auth/cli migrate`, or `npx @better-auth/cli generate` then the repo's drizzle or prisma flow. It adds `supportTicket`, `supportCounter`, `supportTicketTag`, `supportMessage` and `supportCannedReply` (and `supportDelivery` and `supportAttachment` once their options are set; rerun it then; with `generate`, the auth config the CLI loads must set `mailer` and `attachments` like production), with nothing on better-auth's own tables. On MongoDB also create unique indexes on `supportCounter.key`, `supportTicket.number`, `supportTicket.replyToken` and `supportMessage.emailMessageId`. Done when the migration is applied to the dev database.

6. **Client plugin.** Add `supportClient()` from `@byo-oss/support/client` to `createAuthClient({ plugins })`. Done when `authClient.support.myTickets` and `authClient.support.agent.tickets` typecheck.

7. **Components.** From `@byo-oss/support/react`:
   - `<SupportWidget client={authClient} organizationId={activeOrganizationId} onNavigate={...} />` once, where signed-in customers ask for help. It is a popover whose panel extends to the left: put it at the right end of the header. For a page of its own, use `variant="inline"`. `organizationId` is the customer's own organization, so tickets can be shared with teammates. New ticket offers a card per kind of support (`categories` option, default question, bug, feature, sales; stored as a tag); word them with `labels.categories`, or pass `categories: false` for a plain form.
   - `<SupportInbox client={authClient} agents={agents} onNavigate={...} />` on a staff-only page. `agents` is the staff organization's members whose role grants `support: ["read"]` (what `isAgent` checks; anyone else fails with `NOT_AN_AGENT` when picked), as `{ id, name, image? }`; the plugin doesn't enumerate staff. Server: `auth.api.getFullOrganization`; browser-only apps: `authClient.organization.listMembers({ query: { organizationId, limit: 100 } })`, filtered with the roles' `authorize({ support: ["read"] })`. For staff notification links, pass `ticketId` from the route and update the route in `onTicketChange`, rendering the inbox once for both paths (an optional param or a layout route; sibling routes remount it and lose its search and filters). Give it a height (`className="min-h-0 flex-1"` in a flex column, or a parent with a fixed height) so its panes scroll on their own and the composer stays in view.
   - `onNavigate` takes the app router (Next.js `(href) => router.push(href)`, TanStack Router `(href) => router.navigate({ href })`).
   - Tailwind v4 skips `node_modules`: add `@source "<relative path>/node_modules/@byo-oss/support/dist";` to the CSS file that imports Tailwind. In a monorepo, add `@byo-oss/support` as a direct dependency of the web app's package so this path and the `./react` import resolve.

   Done when a customer can open a ticket, an agent with a staff role sees it in the inbox, replies, and the customer sees the reply.

8. **Cron.** Add a scheduled call to `auth.api.processSupportDeliveries({})` every minute, in whatever runs the app's cron (call it again while `hasMore`), or `sweepAll(auth)` from `@byo-oss/core` if several BYO plugins are installed. Protect the route. It is required even without email: the sweep closes solved tickets after `autoCloseAfter` and prunes stale uploads. Done when a call returns `{ sent, skipped, retrying, failed, hasMore, closed, pruned }`.

## Add-ons, only if asked for

**Email replies.** Needs `@wraps.dev/email` for Wraps. Add `mailer: wrapsMailer({ from })` (from `@byo-oss/support/wraps`) and `email: { from, replyDomain, appUrl }` together, with `from` the same address; setting one without the other fails at boot. Route `ticketPath(id)` (default `/support/<id>`; set it if that could collide with the app's routes, such as a top-level `/:org` segment) to a page that renders `<SupportWidget variant="inline" ticketId={id} />`, so the link in mail opens that ticket. Rerun the migration (adds `supportDelivery`). Done when an agent reply produces a `sent` row in `supportDelivery` after the sweep runs.

**Inbound email.** Needs `email`. Add `inbound: { source: rawRelay({ secret }) }` (Postmark, Mailgun, Cloudflare: POST the raw message with `Authorization: Bearer <secret>`) or `wrapsInbound({ key, bucket, region })` from `@byo-oss/support/wraps` (EventBridge `email.received`, header `X-Wraps-Inbound-Key`). Point the relay at `<auth base path>/support/inbound` and route every address at `replyDomain`, plus-addresses included, to it.
- For `wrapsInbound` the role needs `s3:GetObject` on `bucket/*` **and** `s3:ListBucket` on the bucket. Without `ListBucket` a missing object is reported as `AccessDenied`, answered 502 and retried forever.
- For `wrapsInbound`, filter the EventBridge rule behind the API destination on `detail.receivingDomain` (the `replyDomain`; add another domain only if it receives nothing but support mail, since Wraps receives every address on a domain): one Wraps stack emits `email.received` for every domain it receives, and without the filter every domain's mail opens tickets. Pattern: `{ "source": ["wraps.inbound"], "detail-type": ["email.received"], "detail": { "receivingDomain": ["support.acme.com"] } }`.
- DKIM is verified through Node's `dns`: don't deploy this endpoint to an edge runtime.
- The endpoint answers 202 for everything it took, so the relay stops retrying; 401 means the secret is wrong. Why a message was dropped is in the server log (`dropped an inbound email: <reason>`, at `warn`).

Done when a mail to `support@<replyDomain>` opens a ticket and a mail to a reply address (`support+<token>@<replyDomain>`) from the requester appends to it.

**Attachments.** Add `attachments: { storage: s3Storage({ bucket, region }) }` from `@byo-oss/support/s3` (role: `s3:PutObject`, `GetObject`, `DeleteObject`, `ListBucket`), rerun the migration (adds `supportAttachment`). Defaults: 10 MiB, png, jpeg, gif, webp, pdf, plain text, csv, zip; never HTML, SVG or XHTML. Done when a file uploaded in the widget can be attached to a reply and downloaded by the agent.

**Org cleanup.** Support cleans up after the organization plugin's `/organization/delete`, `/remove-member` and `/leave` by itself (`organizationCleanup`, default `true`). For deletes made another way, call `deleteOrganizationData(auth, organizationId)` and `deleteMemberData(auth, { userId, organizationId })` from `@byo-oss/support`, or `@byo-oss/core`'s fan-out in `organizationHooks`. Done when deleting a test organization leaves no tickets for it.

**Notifications.** Use the bridge in `@byo-oss/support/notifications`: spread `supportNotificationTypes()` into the inbox's `types` (pass `{ emailChannel: "<channel name>" }` to email assignments and mentions after 15 minutes unread, or right away when the person isn't in the app, with the notifications sweep `processDeliveries` sending the delayed ones; without it every entry is in-app only), and give `support({ onEvent: supportNotificationHandler({ auth: (): AuthWithContext => auth, notify: (input): Promise<unknown> => auth.api.notify(input) }) })` the handler, written inline in `betterAuth({ plugins })`. The handler goes on `support()`, not on `inbox({ onEvent })`, and `auth` and `notify` are closures because `auth` doesn't exist yet when the plugins are built. It sends `support.ticket.created` and `support.customer.replied` to each staff-organization member whose role grants `support: ["read"]` (leaving out the actor, read at send time), `support.ticket.assigned` and `support.agent.mentioned` to `event.userId`, and `support.agent.replied`, `support.ticket.merged` and a solved `support.ticket.status_changed` (unless an agent reply caused it, `data.messageId` set) to the requester. The bridge needs `@byo-oss/notifications` 0.15.0 or later; passing `types` changes routing and in-app opt-out for every type in the inbox and adds the `notificationPreference` table, so re-run `migrate` or `generate` with the same `types` (see notifications' "Upgrading to 0.15": https://byo.dev/docs/notifications/upgrading). Entries without rules stay in-app even with `routes["*"]`; set `routes[type]` to email one. The handler awaits one `notify` per agent inside the request, so pass `recipients` to keep the set small on a large staff. Wrap `renderSupportNotification` in `render` to add an `href`. An app with its own notification layer can write a `createEventBus` handler instead. Never forward `support.note.added` to a customer (it and `support.agent.mentioned` with `kind: "note"` carry no `organizationId`, so don't add one back to fan them out), and skip events whose `data.visibility` is `"private"` when fanning out to a customer organization. Events fire after the write commits: endpoint events fire at once, and `sweepAll` inside the app's `runWithTransaction` holds the sweep's `support.ticket.status_changed` events until it commits (dropped on rollback). Join with `runWithTransaction`, imported from `@better-auth/core/context` (`better-auth` doesn't export it). A plain `adapter.transaction(trx => …)` isn't joined at all, so the plugin's writes commit at once along with their events; wrapping with `runWithAdapter(trx, …)` makes them join, but their events fire before the commit. Pass `{ onAfterCommitHookError }` to your own `runWithTransaction`. Done when an agent reply shows up in the customer's inbox.

## Rules

- `organization()` before `support()`. Always.
- Permissions, not role names. Grant `support` actions through `supportStatements`, or replace `authorize`. Refuse API-key or bearer sessions in `acceptSession`; the default only refuses impersonated sessions.
- App code reaches the package through `auth.api.*`, the client, the React exports and the exported functions. Leave its tables to it, and never expose `replyToken`.
- Errors carry a code from `SUPPORT_ERROR_CODES` (`TICKET_NOT_FOUND`, `NOT_ALLOWED`, `SESSION_NOT_ACCEPTED`, and so on); branch on the code, not the message.
- Every UI string has a `labels` override; reach for it before forking a component.
- Leaving: `exportSupportData(auth, { cursor })` pages everything out (loop until `cursor` is `null`). Uninstalling is documented in the README: remove the plugin, drop the tables in the documented order, delete the `support/` storage prefix.

## Custom providers

A `Mailer` (`@byo-oss/mailer`) resolves `{ id, messageId? }`, throws to retry and throws `PermanentMailError` to fail at once. A `SupportInboundSource` is `{ receive(request) }` resolving `{ raw }` or `{ reject: status }` (401 bad secret, 404 gone for good, 413 too large, 5xx to retry). A `SupportStorage` is `{ put, get, delete, deletePrefix }` that throws to fail. Test them (vitest, ESM):

```ts nocheck
// nocheck: excerpt, it uses names the surrounding steps define
import { testSupportInboundSource, testSupportStorage } from "@byo-oss/support/testing"
testSupportStorage(() => myStorage({ client: fake }), { failing: () => myStorage({ client: rejecting }) })
```

Done when the suite passes.
