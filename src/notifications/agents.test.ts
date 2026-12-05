// D-7: the staff who get "new ticket" and "customer replied" notices, found by
// support's own agent rule (no request session), inline after a write and
// from an after-commit hook.

import { runWithTransaction } from "@better-auth/core/context";
import { sweepAll } from "@byo-oss/core";
import { organization } from "better-auth/plugins/organization";
import { describe, expect, it } from "vitest";
import { authRuntime } from "../adapter";
import type { SupportOptions } from "../index";
import {
  createTestAuth,
  getContext,
  insertTicket,
  STAFF_ORG_ID,
  type SupportTestWorld,
  seedSupportWorld,
  signUpUser,
  type TestAuth,
  type TestAuthConfig,
  type TestRole,
  testAc,
  testRoles,
} from "../test-utils";
import { createTicket } from "../tickets";
import { resolveSupportAgents, type SupportAgents } from "./agents";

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

const ids = (world: SupportTestWorld, roles: TestRole[]) =>
  roles.map((role) => world.agents[role].user.id).sort();

const sorted = (agents: SupportAgents) => ({
  ...agents,
  userIds: [...agents.userIds].sort(),
});

async function setup(opts: SupportOptions = {}, config: TestAuthConfig = {}) {
  const errors: string[] = [];
  const auth = createTestAuth(
    { staffOrganizationId: STAFF_ORG_ID, ...opts },
    {
      ...config,
      authOptions: {
        logger: {
          level: "error",
          log: (_level, message) => void errors.push(message),
        },
      },
    },
  );
  const world = await seedSupportWorld(auth, STAFF_ORG_ID);
  return { auth, world, errors };
}

describe("resolveSupportAgents: the default rule", () => {
  it("returns staff-org members whose role grants support:read, and nobody else", async () => {
    const { auth, world } = await setup();
    const result = sorted(await resolveSupportAgents(auth));
    expect(result).toStrictEqual({
      organizationId: STAFF_ORG_ID,
      userIds: ids(world, AGENT_ROLES),
    });
    // staff members without support:read
    expect(result.userIds).not.toContain(world.agents.billing.user.id);
    expect(result.userIds).not.toContain(world.agents.lacksRead.user.id);
    // customer-org members whose roles (owner, member) grant support:read
    expect(result.userIds).not.toContain(world.customer.user.id);
    expect(result.userIds).not.toContain(world.teammate.user.id);
    expect(result.userIds).not.toContain(world.outsider.user.id);
  });

  it("reads every page of staff members", async () => {
    const { auth, world } = await setup();
    // 11 staff members, 2 a page: the last agents sit on later pages
    const result = sorted(await resolveSupportAgents(auth, {}, 2));
    expect(result.userIds).toEqual(ids(world, AGENT_ROLES));
  });

  it("leaves out excludeUserIds", async () => {
    const { auth, world } = await setup();
    const result = sorted(
      await resolveSupportAgents(auth, {
        excludeUserIds: [
          world.agents.admin.user.id,
          world.agents.member.user.id,
          world.customer.user.id,
        ],
      }),
    );
    expect(result.userIds).toEqual(
      ids(
        world,
        AGENT_ROLES.filter((role) => role !== "admin" && role !== "member"),
      ),
    );
  });
});

describe("resolveSupportAgents: a custom isAgent", () => {
  it("replaces the default rule for staff-org members", async () => {
    const ref: { world?: SupportTestWorld } = {};
    const asked: string[] = [];
    const { auth, world } = await setup({
      // accepts a staff member without support:read and the customer, and
      // rejects an admin who has it
      isAgent: (userId) => {
        asked.push(userId);
        const w = ref.world as SupportTestWorld;
        return (
          userId === w.agents.billing.user.id ||
          userId === w.agents.readOnly.user.id ||
          userId === w.customer.user.id
        );
      },
    });
    ref.world = world;
    const result = sorted(
      await resolveSupportAgents(auth, {
        excludeUserIds: [world.agents.readOnly.user.id],
      }),
    );
    // staff members only: the customer isn't in the staff org
    expect(result).toStrictEqual({
      organizationId: STAFF_ORG_ID,
      userIds: [world.agents.billing.user.id],
    });
    // excluded users aren't asked
    expect(asked).not.toContain(world.agents.readOnly.user.id);
  });
});

describe("resolveSupportAgents: staffOrganizationId", () => {
  it("calls a function form", async () => {
    const { auth, world } = await setup({
      staffOrganizationId: () => STAFF_ORG_ID,
    });
    expect(sorted(await resolveSupportAgents(auth))).toStrictEqual({
      organizationId: STAFF_ORG_ID,
      userIds: ids(world, AGENT_ROLES),
    });
  });

  it.each([
    ["null", null],
    ["a function returning null", (): null => null],
    ["a function returning undefined", (): undefined => undefined],
  ] as const)(
    "%s: no agents, not flagged unset, nothing logged",
    async (_name, value) => {
      const { auth, errors } = await setup({ staffOrganizationId: value });
      expect(await resolveSupportAgents(auth)).toStrictEqual({
        organizationId: null,
        userIds: [],
      });
      expect(errors).toEqual([]);
    },
  );

  it.each([
    ["unset", undefined],
    ['""', ""],
  ] as const)("%s: no agents, flagged unset", async (_name, value) => {
    const { auth } = await setup({ staffOrganizationId: value });
    expect(await resolveSupportAgents(auth)).toStrictEqual({
      organizationId: null,
      userIds: [],
      unset: true,
    });
  });
});

// ---------------------------------------------------------------------------
// From onEvent: inline after a base-adapter write, and queued after commit
// ---------------------------------------------------------------------------

describe("resolveSupportAgents from onEvent", () => {
  async function handlerSetup(type: string) {
    const ref: { auth?: TestAuth } = {};
    const log: string[] = [];
    const found: SupportAgents[] = [];
    // whether the handler ran on the base adapter: after commit, the
    // transaction is over and must not be what the helper queries
    const onBase: boolean[] = [];
    const s = await setup({
      autoCloseAfter: 60_000,
      onEvent: async (event) => {
        if (event.type !== type) return;
        const auth = ref.auth as TestAuth;
        const rt = await authRuntime(auth, "agents.test");
        onBase.push(rt.adapter === (await getContext(auth)).adapter);
        found.push(await resolveSupportAgents(auth));
        log.push("handler");
      },
    });
    ref.auth = s.auth;
    return { ...s, log, found, onBase };
  }

  it("works inline after createSupportTicket's base-adapter write", async () => {
    const h = await handlerSetup("support.ticket.created");
    await h.auth.api.createSupportTicket({
      body: { subject: "Hello", body: "World" },
      headers: h.world.customer.headers,
    });
    h.log.push("returned");
    expect(h.log).toEqual(["handler", "returned"]);
    expect(h.found.map(sorted)).toStrictEqual([
      { organizationId: STAFF_ORG_ID, userIds: ids(h.world, AGENT_ROLES) },
    ]);
    expect(h.errors).toEqual([]);
  });

  it("works queued after commit, for support.ticket.created on a joined runtime", async () => {
    const h = await handlerSetup("support.ticket.created");
    const { adapter } = await getContext(h.auth);
    await runWithTransaction(adapter, async () => {
      const rt = await authRuntime(h.auth, "agents.test");
      expect(rt.adapter).not.toBe(adapter);
      await createTicket(rt, {
        subject: "Hello",
        body: "World",
        channel: "web",
        userId: h.world.customer.user.id,
        organizationId: h.world.customerOrg.id,
        verified: true,
        actorId: h.world.customer.user.id,
      });
      h.log.push("fn-end");
    });
    expect(h.log).toEqual(["fn-end", "handler"]);
    expect(h.onBase).toEqual([true]);
    expect(h.found.map(sorted)).toStrictEqual([
      { organizationId: STAFF_ORG_ID, userIds: ids(h.world, AGENT_ROLES) },
    ]);
    expect(h.errors).toEqual([]);
  });

  it("works queued after commit, from sweepAll's auto-close in a transaction", async () => {
    const h = await handlerSetup("support.ticket.status_changed");
    await insertTicket(h.auth, {
      status: "solved",
      solvedAt: new Date(Date.now() - 120_000),
    });
    const { adapter } = await getContext(h.auth);
    await runWithTransaction(adapter, async () => {
      await sweepAll(h.auth);
      h.log.push("fn-end");
    });
    expect(h.log).toEqual(["fn-end", "handler"]);
    expect(h.onBase).toEqual([true]);
    expect(h.found.map(sorted)).toStrictEqual([
      { organizationId: STAFF_ORG_ID, userIds: ids(h.world, AGENT_ROLES) },
    ]);
    expect(h.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Dynamic access control: roles stored per organization
// ---------------------------------------------------------------------------

describe("resolveSupportAgents with dynamic access control", () => {
  async function dynamicSetup(onEvent?: SupportOptions["onEvent"]) {
    let roleReads = 0;
    const s = await setup(onEvent ? { onEvent } : {}, {
      organization: false,
      plugins: [
        organization({
          ac: testAc,
          roles: testRoles,
          dynamicAccessControl: { enabled: true },
        }),
      ],
      adapter: {
        before: (call) => {
          if (call.method === "findMany" && call.model === "organizationRole")
            roleReads++;
        },
      },
    });
    const context = await getContext(s.auth);
    const now = new Date();
    await context.adapter.create({
      model: "organizationRole",
      data: {
        organizationId: STAFF_ORG_ID,
        role: "triage",
        permission: JSON.stringify({ support: ["read"] }),
        createdAt: now,
      },
    });
    const { user: triager } = await signUpUser(s.auth, "triage@staff.test");
    await context.adapter.create({
      model: "member",
      data: {
        organizationId: STAFF_ORG_ID,
        userId: triager.id,
        role: "triage",
        createdAt: now,
      },
    });
    return {
      ...s,
      triagerId: triager.id,
      roleReads: () => roleReads,
    };
  }

  it("includes a member whose stored role grants support:read, reading stored roles once per call", async () => {
    const d = await dynamicSetup();
    const before = d.roleReads();
    const result = sorted(await resolveSupportAgents(d.auth));
    expect(result.userIds).toEqual(
      [...ids(d.world, AGENT_ROLES), d.triagerId].sort(),
    );
    // 12 staff members with 12 distinct roles: one read of stored roles
    expect(d.roleReads() - before).toBe(1);
    await resolveSupportAgents(d.auth);
    expect(d.roleReads() - before).toBe(2);
  });

  it("reads stored roles once when called from an after-commit hook", async () => {
    const ref: { auth?: TestAuth; reads?: () => number } = {};
    const seen: { userIds: string[]; reads: number }[] = [];
    const d = await dynamicSetup(async (event) => {
      if (event.type !== "support.ticket.created") return;
      const start = ref.reads?.() ?? 0;
      const { userIds } = await resolveSupportAgents(ref.auth as TestAuth);
      seen.push({
        userIds: [...userIds].sort(),
        reads: (ref.reads?.() ?? 0) - start,
      });
    });
    ref.auth = d.auth;
    ref.reads = d.roleReads;
    const { adapter } = await getContext(d.auth);
    await runWithTransaction(adapter, async () => {
      const rt = await authRuntime(d.auth, "agents.test");
      await createTicket(rt, {
        subject: "Hello",
        body: "World",
        channel: "web",
        userId: d.world.customer.user.id,
        verified: true,
        actorId: d.world.customer.user.id,
      });
    });
    expect(seen).toStrictEqual([
      {
        userIds: [...ids(d.world, AGENT_ROLES), d.triagerId].sort(),
        reads: 1,
      },
    ]);
    expect(d.errors).toEqual([]);
  });
});
