import { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { memoryMailer } from "@byo-oss/mailer";
import { inbox } from "@byo-oss/notifications";
import { type AuthWithContext, support } from "@byo-oss/support";
import {
  type NotifyFn,
  renderSupportNotification,
  supportNotificationHandler,
  supportNotificationTypes,
} from "@byo-oss/support/notifications";
import { ac, roles } from "./access.ts";
import { STAFF_ORGANIZATION_ID } from "./constants.ts";

/** Mail the plugin would send, kept in memory. Swap for `wrapsMailer(...)`. */
export const mailer = memoryMailer();

// The plugins are built before `auth` exists, so the bridge reads it through
// this slot. auth.ts fills it; scripts/migrate.ts and scripts/seed.ts never
// send a notice, so they leave it empty. The slot is typed with the bridge's
// `NotifyFn`, so `notify` below is checked against the body `auth.api.notify`
// takes, with no cast. The real `auth.api.notify` is assignable to it.
let boundAuth: (AuthWithContext & { api: { notify: NotifyFn } }) | undefined;
export function bindAuth(value: NonNullable<typeof boundAuth>): void {
  boundAuth = value;
}
function current(): NonNullable<typeof boundAuth> {
  if (!boundAuth) throw new Error("auth is not bound yet");
  return boundAuth;
}

// Notices for staff open the staff inbox, the rest open the help page.
const staffEvents = new Set([
  "support.ticket.created",
  "support.customer.replied",
  "support.ticket.assigned",
  "support.agent.mentioned",
]);

// Shared with scripts/migrate.ts and scripts/seed.ts, which run under plain
// Node and so can't import the TanStack cookie plugin.
export const authOptions = {
  // node:sqlite ships with Node; better-auth's Kysely adapter takes it as is
  database: new DatabaseSync(process.env.DB_PATH ?? "./example.db"),
  emailAndPassword: { enabled: true },
  plugins: [
    organization({ ac, roles }), // before support()
    inbox({ types: supportNotificationTypes() }),
    support({
      staffOrganizationId: STAFF_ORGANIZATION_ID,
      mailer,
      onEvent: supportNotificationHandler({
        auth: (): AuthWithContext => current(),
        notify: (input): Promise<unknown> => current().api.notify(input),
        render: async (event) => {
          const notice = await renderSupportNotification(event);
          if (!notice) return null;
          const id = event.subject.id;
          const href = staffEvents.has(event.type) ? `/inbox/${id}` : `/help?ticket=${id}`;
          return { ...notice, href };
        },
      }),
      email: {
        from: "Example Support <support@example.dev>",
        replyDomain: "support.example.dev",
        appUrl: "http://localhost:3000",
        // links in support mail open the ticket in the widget on /help
        ticketPath: (id) => `/help?ticket=${id}`,
        replyDelay: 0,
        // the seeded customer has no verified address
        requireVerifiedEmail: false,
      },
    }),
  ],
} satisfies BetterAuthOptions;
