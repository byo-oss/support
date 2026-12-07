// The support notifications bridge, driven by support's real endpoints: who
// gets each event's notice, with which organization, and what happens when
// something fails. `notify` is a fake that records each call.

import { runWithTransaction } from "@better-auth/core/context";
import type { ByoEvent } from "@byo-oss/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuthWithContext, authRuntime } from "../adapter";
import type { SupportOptions } from "../index";
import {
  createTestAuth,
  getContext,
  STAFF_ORG_ID,
  type SupportTestWorld,
  seedSupportWorld,
  type TestAuth,
  type TestRole,
  type TestUser,
} from "../test-utils";
import { createTicket } from "../tickets";
import {
  type NotifyBody,
  type SupportNotificationHandlerOptions,
  supportNotificationHandler,
} from "./index";

// staff roles in the seeded world whose role grants `support: ["read"]`
const AGENT_ROLES: TestRole[] = [
  "owner",
  "admin",
  "member",
  "readOnly",
  "lacksReply",
  "lacksUpdate",
  "lacksManage",
  "lacksDelete",
];

const agentIds = (world: SupportTestWorld, roles = AGENT_ROLES) =>
  roles.map((role) => world.agents[role].user.id).sort();

type Setup = {
  auth: TestAuth;
  world: SupportTestWorld;
  /** Every notify call, in order. */
  sent: NotifyBody[];
  /** Every event support emitted. */
  events: ByoEvent[];
  /** better-auth logger errors. */
  logged: string[];
  of: (type: string) => NotifyBody[];
};

async function setup(
  opts: {
    support?: SupportOptions;
    handler?: Partial<SupportNotificationHandlerOptions>;
    /** notify throws for these users. */
    failFor?: (world: SupportTestWorld) => string[];
  } = {},
): Promise<Setup> {
  const ref: { world?: SupportTestWorld } = {};
  const sent: NotifyBody[] = [];
  const events: ByoEvent[] = [];
  const logged: string[] = [];
  const handler = supportNotificationHandler({
    auth: (): AuthWithContext => auth,
    notify: async ({ body }) => {
      const world = ref.world as SupportTestWorld;
      if (body.userId && opts.failFor?.(world).includes(body.userId))
        throw new Error(`notify failed for ${body.userId}`);
      sent.push(body);
    },
    ...opts.handler,
  });
  const auth: TestAuth = createTestAuth(
    {
      staffOrganizationId: STAFF_ORG_ID,
      onEvent: async (event) => {
        events.push(event);
        await handler(event);
      },
      ...opts.support,
    },
    {
      authOptions: {
        logger: {
          level: "error",
          log: (_level, message) => void logged.push(message),
        },
      },
    },
  );
  const world = await seedSupportWorld(auth, STAFF_ORG_ID);
  ref.world = world;
  return {
    auth,
    world,
    sent,
    events,
    logged,
    of: (type) => sent.filter((body) => body.type === type),
  };
}

const openTicket = async (s: Setup, as: TestUser = s.world.customer) =>
  (
    await s.auth.api.createSupportTicket({
      body: { subject: "Cannot log in", body: "It says no" },
      headers: as.headers,
    })
  ).ticket;

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Staff notices: new tickets and customer replies
// ---------------------------------------------------------------------------

describe("new tickets and customer replies go to support's agents", () => {
  it("by the default rule: staff-org members whose role grants support:read, stamped with the staff org", async () => {
    const s = await setup();
    const ticket = await openTicket(s);
    const created = s.of("support.ticket.created");
    expect(created.map((b) => b.userId).sort()).toEqual(agentIds(s.world));
    for (const body of created) {
      expect(body).toStrictEqual({
        userId: body.userId,
        organizationId: STAFF_ORG_ID,
        type: "support.ticket.created",
        title: `New support ticket #${ticket.number}`,
        data: { ticketId: ticket.id },
      });
    }
    const got = created.map((b) => b.userId);
    // staff members without support:read
    expect(got).not.toContain(s.world.agents.billing.user.id);
    expect(got).not.toContain(s.world.agents.lacksRead.user.id);
    // customer-org members whose roles grant support:read
    expect(got).not.toContain(s.world.customer.user.id);
    expect(got).not.toContain(s.world.teammate.user.id);

    await s.auth.api.replyToSupportTicket({
      body: { ticketId: ticket.id, body: "Still broken" },
      headers: s.world.customer.headers,
    });
    const replied = s.of("support.customer.replied");
    expect(replied.map((b) => b.userId).sort()).toEqual(agentIds(s.world));
    expect(new Set(replied.map((b) => b.organizationId))).toEqual(
      new Set([STAFF_ORG_ID]),
    );
    expect(s.logged).toEqual([]);
  });

  it("by a custom isAgent", async () => {
    const ref: { world?: SupportTestWorld } = {};
    const s = await setup({
      support: {
        // a staff member without support:read, not the admin who has it
        isAgent: (userId) =>
          userId === (ref.world as SupportTestWorld).agents.billing.user.id,
      },
    });
    ref.world = s.world;
    await openTicket(s);
    expect(s.of("support.ticket.created")).toMatchObject([
      {
        userId: s.world.agents.billing.user.id,
        organizationId: STAFF_ORG_ID,
      },
    ]);
  });

  it("to recipients() instead, personally, without the actor or duplicates", async () => {
    const s = await setup({
      handler: {
        recipients: async () => [
          s.world.outsider.user.id,
          s.world.customer.user.id,
          s.world.outsider.user.id,
        ],
      },
    });
    await openTicket(s);
    expect(s.of("support.ticket.created")).toStrictEqual([
      expect.objectContaining({ userId: s.world.outsider.user.id }),
    ]);
    expect(s.of("support.ticket.created")[0]).not.toHaveProperty(
      "organizationId",
    );
  });

  it("skips a recipients() entry that isn't a user id, and reports it to onError", async () => {
    const failures: { message: string; userId?: string }[] = [];
    const s = await setup({
      handler: {
        recipients: async () => ["", s.world.outsider.user.id],
        onError: (error, { userId }) =>
          void failures.push({ message: (error as Error).message, userId }),
      },
    });
    await openTicket(s);
    expect(s.sent).toStrictEqual([
      expect.objectContaining({
        type: "support.ticket.created",
        userId: s.world.outsider.user.id,
      }),
    ]);
    expect(failures).toStrictEqual([
      {
        message: expect.stringMatching(
          /^\[@byo-oss\/support\] .*recipients returned "", not a user id/,
        ),
        userId: undefined,
      },
    ]);
  });

  it("sends nothing and reports once when recipients() doesn't return an array", async () => {
    const failures: { message: string; userId?: string }[] = [];
    const s = await setup({
      handler: {
        recipients: (async () => s.world.outsider.user.id) as never,
        onError: (error, { userId }) =>
          void failures.push({ message: (error as Error).message, userId }),
      },
    });
    await openTicket(s);
    expect(s.of("support.ticket.created")).toStrictEqual([]);
    expect(failures).toStrictEqual([
      {
        message: expect.stringMatching(
          /^\[@byo-oss\/support\] .*recipients returned .*not an array of user ids/,
        ),
        userId: undefined,
      },
    ]);
  });

  it.each([
    ["null", null],
    ["unset", undefined],
  ] as const)(
    "recipients() wins over staffOrganizationId %s",
    async (_name, value) => {
      const s = await setup({
        support: { staffOrganizationId: value },
        handler: { recipients: async () => [s.world.outsider.user.id] },
      });
      await openTicket(s);
      expect(s.of("support.ticket.created").map((b) => b.userId)).toStrictEqual(
        [s.world.outsider.user.id],
      );
      expect(s.logged).toEqual([]);
    },
  );

  it("staffOrganizationId: null sends nothing and logs nothing", async () => {
    const s = await setup({ support: { staffOrganizationId: null } });
    const ticket = await openTicket(s);
    await s.auth.api.replyToSupportTicket({
      body: { ticketId: ticket.id, body: "Hello?" },
      headers: s.world.customer.headers,
    });
    expect(s.sent).toEqual([]);
    expect(s.logged).toEqual([]);
  });

  it("staffOrganizationId unset, without recipients(), sends nothing and logs one prefixed error", async () => {
    const s = await setup({ support: { staffOrganizationId: undefined } });
    const ticket = await openTicket(s);
    await s.auth.api.replyToSupportTicket({
      body: { ticketId: ticket.id, body: "Hello?" },
      headers: s.world.customer.headers,
    });
    await openTicket(s);
    expect(s.events.map((e) => e.type)).toEqual([
      "support.ticket.created",
      "support.customer.replied",
      "support.ticket.created",
    ]);
    expect(s.sent).toEqual([]);
    expect(s.logged).toHaveLength(1);
    expect(s.logged[0]).toMatch(/^\[@byo-oss\/support\] .*staffOrganizationId/);
  });

  it("works from support's after-commit hook, on a joined runtime", async () => {
    const s = await setup();
    const order: string[] = [];
    const { adapter } = await getContext(s.auth);
    await runWithTransaction(adapter, async () => {
      const rt = await authRuntime(s.auth, "handler.test");
      await createTicket(rt, {
        subject: "Hello",
        body: "World",
        channel: "web",
        userId: s.world.customer.user.id,
        organizationId: s.world.customerOrg.id,
        verified: true,
        actorId: s.world.customer.user.id,
      });
      order.push(`in transaction: ${s.sent.length} sent`);
    });
    expect(order).toEqual(["in transaction: 0 sent"]);
    const created = s.of("support.ticket.created");
    expect(created.map((b) => b.userId).sort()).toEqual(agentIds(s.world));
    expect(new Set(created.map((b) => b.organizationId))).toEqual(
      new Set([STAFF_ORG_ID]),
    );
    expect(s.logged).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// One person: assignments and mentions
// ---------------------------------------------------------------------------

describe("assignments and mentions go to that user", () => {
  it("an assignment, stamped with the staff org for a staff member", async () => {
    const s = await setup();
    const ticket = await openTicket(s);
    await s.auth.api.updateSupportTickets({
      body: { ids: [ticket.id], assigneeId: s.world.agents.admin.user.id },
      headers: s.world.agents.member.headers,
    });
    expect(s.of("support.ticket.assigned")).toStrictEqual([
      {
        userId: s.world.agents.admin.user.id,
        organizationId: STAFF_ORG_ID,
        type: "support.ticket.assigned",
        title: "A support ticket was assigned to you",
        data: { ticketId: ticket.id },
      },
    ]);
  });

  it("a mention on an internal note, and nothing for the note itself", async () => {
    const s = await setup();
    const ticket = await openTicket(s);
    s.sent.length = 0;
    await s.auth.api.replyAsSupportAgent({
      body: {
        ticketId: ticket.id,
        body: "Internal: refund policy applies",
        internal: true,
        mentions: [s.world.agents.admin.user.id],
      },
      headers: s.world.agents.member.headers,
    });
    expect(s.events.map((e) => e.type)).toContain("support.note.added");
    expect(s.sent).toStrictEqual([
      {
        userId: s.world.agents.admin.user.id,
        organizationId: STAFF_ORG_ID,
        type: "support.agent.mentioned",
        title: "You were mentioned on a support ticket",
        data: { ticketId: ticket.id },
      },
    ]);
    expect(JSON.stringify(s.sent)).not.toContain("refund policy");
  });

  it("personally, without an organization, when the user isn't in the staff org", async () => {
    const ref: { world?: SupportTestWorld } = {};
    const s = await setup({
      support: {
        isAgent: (userId) => {
          const w = ref.world as SupportTestWorld;
          return (
            userId === w.agents.member.user.id || userId === w.outsider.user.id
          );
        },
      },
    });
    ref.world = s.world;
    const ticket = await openTicket(s);
    await s.auth.api.updateSupportTickets({
      body: { ids: [ticket.id], assigneeId: s.world.outsider.user.id },
      headers: s.world.agents.member.headers,
    });
    await s.auth.api.replyAsSupportAgent({
      body: {
        ticketId: ticket.id,
        body: "See this",
        internal: true,
        mentions: [s.world.outsider.user.id],
      },
      headers: s.world.agents.member.headers,
    });
    const personal = [
      ...s.of("support.ticket.assigned"),
      ...s.of("support.agent.mentioned"),
    ];
    expect(personal.map((b) => [b.type, b.userId])).toEqual([
      ["support.ticket.assigned", s.world.outsider.user.id],
      ["support.agent.mentioned", s.world.outsider.user.id],
    ]);
    for (const body of personal)
      expect(body).not.toHaveProperty("organizationId");
  });
});

// ---------------------------------------------------------------------------
// The requester: replies, solved, merged
// ---------------------------------------------------------------------------

describe("replies from support, solved and merged tickets go to the requester", () => {
  it("a reply, personally", async () => {
    const s = await setup();
    const ticket = await openTicket(s);
    s.sent.length = 0;
    await s.auth.api.replyAsSupportAgent({
      body: { ticketId: ticket.id, body: "Try again now" },
      headers: s.world.agents.member.headers,
    });
    expect(s.sent).toStrictEqual([
      {
        userId: s.world.customer.user.id,
        type: "support.agent.replied",
        title: "Support replied to your ticket",
        data: { ticketId: ticket.id },
      },
    ]);
  });

  it("reply-and-solve sends one notice, which says solved", async () => {
    const s = await setup();
    const ticket = await openTicket(s);
    s.sent.length = 0;
    await s.auth.api.replyAsSupportAgent({
      body: { ticketId: ticket.id, body: "Fixed it", status: "solved" },
      headers: s.world.agents.member.headers,
    });
    // both events fired: the status change carries the reply's messageId
    const solved = s.events.find(
      (e) => e.type === "support.ticket.status_changed",
    );
    expect(solved?.data).toMatchObject({ to: "solved" });
    expect(solved?.data.messageId).toEqual(expect.any(String));
    expect(s.sent).toStrictEqual([
      {
        userId: s.world.customer.user.id,
        type: "support.agent.replied",
        title: "Support replied and marked your ticket solved",
        data: { ticketId: ticket.id },
      },
    ]);
  });

  it("a status change only to solved", async () => {
    const s = await setup();
    const ticket = await openTicket(s);
    s.sent.length = 0;
    for (const status of ["pending", "open", "solved"] as const) {
      await s.auth.api.updateSupportTickets({
        body: { ids: [ticket.id], status },
        headers: s.world.agents.member.headers,
      });
    }
    expect(
      s.events
        .filter((e) => e.type === "support.ticket.status_changed")
        .map((e) => e.data.to),
    ).toEqual(["pending", "open", "solved"]);
    expect(s.sent).toStrictEqual([
      {
        userId: s.world.customer.user.id,
        type: "support.ticket.status_changed",
        title: "Your support ticket was solved",
        data: { ticketId: ticket.id },
      },
    ]);
  });

  it("a note that solves still sends the solved notice", async () => {
    const s = await setup();
    const ticket = await openTicket(s);
    s.sent.length = 0;
    await s.auth.api.replyAsSupportAgent({
      body: {
        ticketId: ticket.id,
        body: "Internal: closing out",
        internal: true,
        status: "solved",
      },
      headers: s.world.agents.member.headers,
    });
    expect(s.sent).toStrictEqual([
      {
        userId: s.world.customer.user.id,
        type: "support.ticket.status_changed",
        title: "Your support ticket was solved",
        data: { ticketId: ticket.id },
      },
    ]);
    expect(JSON.stringify(s.sent)).not.toContain("closing out");
  });

  it("a merge", async () => {
    const s = await setup();
    const source = await openTicket(s);
    const target = await openTicket(s);
    s.sent.length = 0;
    await s.auth.api.mergeSupportTickets({
      body: { sourceId: source.id, targetId: target.id },
      headers: s.world.agents.member.headers,
    });
    expect(s.of("support.ticket.merged")).toStrictEqual([
      {
        userId: s.world.customer.user.id,
        type: "support.ticket.merged",
        title: "Your support ticket was merged into another",
        data: { ticketId: target.id },
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// The actor
// ---------------------------------------------------------------------------

describe("the actor", () => {
  it("never gets a notice about their own action, on any event type", async () => {
    const s = await setup();
    // an agent who is also the requester does everything themselves
    const me = s.world.agents.admin;
    const first = await openTicket(s, me);
    const second = await openTicket(s, me);
    await s.auth.api.replyToSupportTicket({
      body: { ticketId: first.id, body: "More detail" },
      headers: me.headers,
    });
    await s.auth.api.updateSupportTickets({
      body: { ids: [first.id], assigneeId: me.user.id },
      headers: me.headers,
    });
    await s.auth.api.replyAsSupportAgent({
      body: {
        ticketId: first.id,
        body: "Note to self",
        internal: true,
        mentions: [me.user.id],
      },
      headers: me.headers,
    });
    await s.auth.api.replyAsSupportAgent({
      body: { ticketId: first.id, body: "Answering myself" },
      headers: me.headers,
    });
    await s.auth.api.updateSupportTickets({
      body: { ids: [second.id], status: "solved" },
      headers: me.headers,
    });
    await s.auth.api.mergeSupportTickets({
      body: { sourceId: second.id, targetId: first.id },
      headers: me.headers,
    });
    expect(new Set(s.events.map((e) => e.type))).toEqual(
      new Set([
        "support.ticket.created",
        "support.customer.replied",
        "support.ticket.assigned",
        "support.note.added",
        "support.agent.mentioned",
        "support.agent.replied",
        "support.ticket.status_changed",
        "support.ticket.merged",
      ]),
    );
    expect(s.events.every((e) => e.actorId === me.user.id)).toBe(true);
    expect(s.sent.filter((b) => b.userId === me.user.id)).toEqual([]);
    // the other agents still heard about the new tickets and the reply
    expect(
      s
        .of("support.ticket.created")
        .map((b) => b.userId)
        .sort(),
    ).toEqual(
      [
        ...agentIds(
          s.world,
          AGENT_ROLES.filter((role) => role !== "admin"),
        ),
        ...agentIds(
          s.world,
          AGENT_ROLES.filter((role) => role !== "admin"),
        ),
      ].sort(),
    );
    expect(s.of("support.customer.replied")).toHaveLength(
      AGENT_ROLES.length - 1,
    );
  });
});

// ---------------------------------------------------------------------------
// render and failures
// ---------------------------------------------------------------------------

describe("render", () => {
  it("returning null sends nothing for that event", async () => {
    const s = await setup({
      handler: {
        render: async (event) =>
          event.type === "support.ticket.created"
            ? null
            : { title: "Something happened" },
      },
    });
    const ticket = await openTicket(s);
    expect(s.sent).toEqual([]);
    await s.auth.api.replyAsSupportAgent({
      body: { ticketId: ticket.id, body: "Hi" },
      headers: s.world.agents.member.headers,
    });
    expect(s.sent).toStrictEqual([
      {
        userId: s.world.customer.user.id,
        type: "support.agent.replied",
        title: "Something happened",
      },
    ]);
  });

  it("its title, body, href and data are what notify gets", async () => {
    const s = await setup({
      handler: {
        render: async (event) => ({
          title: "Reply",
          body: "Open it",
          href: `/help?ticket=${event.subject.id}`,
          data: { ticketId: event.subject.id, extra: 1 },
        }),
      },
    });
    const ticket = await openTicket(s);
    s.sent.length = 0;
    await s.auth.api.replyAsSupportAgent({
      body: { ticketId: ticket.id, body: "Hi" },
      headers: s.world.agents.member.headers,
    });
    expect(s.sent).toStrictEqual([
      {
        userId: s.world.customer.user.id,
        type: "support.agent.replied",
        title: "Reply",
        body: "Open it",
        href: `/help?ticket=${ticket.id}`,
        data: { ticketId: ticket.id, extra: 1 },
      },
    ]);
  });
});

describe("render output the handler doesn't trust", () => {
  it("keeps the recipient, the staff org and event.type when render returns routing fields", async () => {
    const s = await setup({
      handler: {
        render: async () =>
          ({
            title: "Hello",
            userId: "someone-else",
            organizationId: "another-org",
            roles: ["owner"],
            excludeUserIds: [],
            type: "app.other",
          }) as never,
      },
    });
    await openTicket(s);
    const sent = s.of("support.ticket.created");
    expect(sent.map((b) => b.userId).sort()).toEqual(agentIds(s.world));
    for (const body of sent) {
      expect(body.organizationId).toBe(STAFF_ORG_ID);
      expect(body.title).toBe("Hello");
      expect(body).not.toHaveProperty("roles");
      expect(body).not.toHaveProperty("excludeUserIds");
    }
    expect(new Set(s.sent.map((b) => b.type))).toEqual(
      new Set(["support.ticket.created"]),
    );
  });
});

describe("failures", () => {
  it("one recipient's notify failing doesn't stop the others, and goes to onError", async () => {
    const failures: { message: string; type: string; userId?: string }[] = [];
    const s = await setup({
      failFor: (world) => [world.agents.admin.user.id],
      handler: {
        onError: (error, { event, userId }) =>
          void failures.push({
            message: (error as Error).message,
            type: event.type,
            userId,
          }),
      },
    });
    await openTicket(s);
    expect(
      s
        .of("support.ticket.created")
        .map((b) => b.userId)
        .sort(),
    ).toEqual(
      agentIds(
        s.world,
        AGENT_ROLES.filter((role) => role !== "admin"),
      ),
    );
    expect(failures).toStrictEqual([
      {
        message: `notify failed for ${s.world.agents.admin.user.id}`,
        type: "support.ticket.created",
        userId: s.world.agents.admin.user.id,
      },
    ]);
  });

  it("without onError, goes to console.error with the prefix", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const s = await setup({ failFor: (world) => [world.agents.admin.user.id] });
    await openTicket(s);
    expect(s.of("support.ticket.created")).toHaveLength(AGENT_ROLES.length - 1);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]?.[0]).toMatch(
      /^\[@byo-oss\/support\] .*support\.ticket\.created/,
    );
  });

  it("an onError that throws doesn't stop the other recipients, and falls back to console.error", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const s = await setup({
      failFor: (world) => [world.agents.admin.user.id],
      handler: {
        onError: () => {
          throw new Error("onError broke");
        },
      },
    });
    await openTicket(s);
    expect(s.of("support.ticket.created")).toHaveLength(AGENT_ROLES.length - 1);
    expect(consoleError).toHaveBeenCalled();
    expect(
      consoleError.mock.calls.some((call) =>
        String(call[0]).startsWith("[@byo-oss/support]"),
      ),
    ).toBe(true);
  });

  it("an async onError that rejects doesn't stop the other recipients, and falls back to console.error", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const s = await setup({
      failFor: (world) => [world.agents.admin.user.id],
      handler: {
        onError: async () => {
          throw new Error("onError rejected");
        },
      },
    });
    await openTicket(s);
    expect(s.of("support.ticket.created")).toHaveLength(AGENT_ROLES.length - 1);
    expect(
      consoleError.mock.calls.some(
        (call) =>
          String(call[0]).startsWith("[@byo-oss/support]") &&
          (call[1] as Error)?.message === "onError rejected",
      ),
    ).toBe(true);
    expect(
      consoleError.mock.calls.some(
        (call) =>
          (call[1] as Error)?.message ===
          `notify failed for ${s.world.agents.admin.user.id}`,
      ),
    ).toBe(true);
  });

  it("a recipient lookup that throws (a broken isAgent) goes to onError, and the request still succeeds", async () => {
    const failures: { message: string; userId?: string }[] = [];
    const s = await setup({
      support: {
        isAgent: () => {
          throw new Error("isAgent broke");
        },
      },
      handler: {
        onError: (error, { userId }) =>
          void failures.push({ message: (error as Error).message, userId }),
      },
    });
    const ticket = await openTicket(s);
    expect(ticket.id).toEqual(expect.any(String));
    expect(s.sent).toEqual([]);
    expect(failures).toStrictEqual([
      { message: "isAgent broke", userId: undefined },
    ]);
  });
});

describe("options are checked when the handler is built", () => {
  const valid = {
    auth: (): AuthWithContext => ({}) as AuthWithContext,
    notify: async () => undefined,
  };
  const build = (extra: Record<string, unknown>) => () =>
    supportNotificationHandler({ ...valid, ...extra } as never);

  it.each([
    ["auth", { auth: "auth" }],
    ["notify", { notify: undefined }],
    ["notify", { notify: {} }],
    ["recipients", { recipients: ["user-1"] }],
    ["render", { render: "render" }],
    ["onError", { onError: true }],
  ])("throws, naming %s, when it isn't a function", (name, extra) => {
    expect(build(extra)).toThrow(
      new RegExp(
        `^\\[@byo-oss/support\\] supportNotificationHandler: .*\\b${name}\\b`,
      ),
    );
  });

  it("accepts the required options alone", () => {
    expect(build({})).not.toThrow();
  });
});
