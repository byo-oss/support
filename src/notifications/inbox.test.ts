// The bridge against a real @byo-oss/notifications inbox, wired the way an app
// writes it: inline in `betterAuth({ plugins })`, reading `auth` lazily.
// Staff notices carry the staff org, so the inbox's member cleanup removes
// them when an agent leaves the staff organization.

import { getAuthTables } from "@better-auth/core/db";
import { type MemoryDB, memoryAdapter } from "@better-auth/memory-adapter";
import { inbox } from "@byo-oss/notifications";
import { betterAuth } from "better-auth";
import { describe, expect, it } from "vitest";
import type { AuthWithContext } from "../adapter";
import { support } from "../index";
import {
  mergeAuthOptions,
  removeMember,
  STAFF_ORG_ID,
  seedSupportWorld,
  type TestUser,
  testOrganization,
  wrapAdapterFactory,
} from "../test-utils";
import { supportNotificationHandler } from "./index";

function createApp() {
  const plugins = [
    testOrganization(),
    support({
      staffOrganizationId: STAFF_ORG_ID,
      onEvent: supportNotificationHandler({
        auth: (): AuthWithContext => auth,
        notify: (input): Promise<unknown> => auth.api.notify(input),
      }),
    }),
    inbox(),
  ] as const;
  const options = { ...mergeAuthOptions(undefined), plugins: [...plugins] };
  const db = Object.keys(getAuthTables(options)).reduce<MemoryDB>(
    (acc, table) => {
      acc[table] = [];
      return acc;
    },
    {},
  );
  const auth = betterAuth({
    ...options,
    database: wrapAdapterFactory(memoryAdapter(db)),
  });
  return auth;
}

describe("with @byo-oss/notifications", () => {
  it("an agent removed from the staff org loses their staff notices and gets no new ones", async () => {
    const auth = createApp();
    const world = await seedSupportWorld(auth, STAFF_ORG_ID);
    const inboxOf = async (user: TestUser) =>
      (
        await auth.api.listNotifications({
          headers: user.headers,
          query: { filter: "all" },
        })
      ).notifications.map((n) => ({
        type: n.type,
        organizationId: n.organizationId,
      }));
    const leaving = world.agents.admin;
    const staying = world.agents.member;
    const open = () =>
      auth.api.createSupportTicket({
        body: { subject: "Cannot log in", body: "It says no" },
        headers: world.customer.headers,
      });

    const { ticket } = await open();
    const staffNotice = {
      type: "support.ticket.created",
      organizationId: STAFF_ORG_ID,
    };
    expect(await inboxOf(leaving)).toStrictEqual([staffNotice]);
    expect(await inboxOf(staying)).toStrictEqual([staffNotice]);

    await removeMember(auth, {
      organizationId: STAFF_ORG_ID,
      member: leaving,
      by: world.agents.owner,
    });
    expect(await inboxOf(leaving)).toStrictEqual([]);

    await open();
    expect(await inboxOf(leaving)).toStrictEqual([]);
    expect(await inboxOf(staying)).toStrictEqual([staffNotice, staffNotice]);

    // the requester's notice is personal: no organization to be cleaned up from
    await auth.api.replyAsSupportAgent({
      body: { ticketId: ticket.id, body: "Try again now" },
      headers: staying.headers,
    });
    const requester = await auth.api.listNotifications({
      headers: world.customer.headers,
      query: { filter: "all" },
    });
    expect(requester.notifications).toMatchObject([
      {
        userId: world.customer.user.id,
        type: "support.agent.replied",
        title: "Support replied to your ticket",
        data: { ticketId: ticket.id },
      },
    ]);
    expect(requester.notifications[0]?.organizationId ?? null).toBeNull();
  });
});
