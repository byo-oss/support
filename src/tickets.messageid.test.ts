// `messageId` rides on `support.ticket.status_changed` only when an agent
// reply caused the change, so a note's id never reaches a customer-addressed
// event.

import type { ByoEvent } from "@byo-oss/core";
import { describe, expect, it } from "vitest";
import { createTestAuth, STAFF_ORG_ID, seedSupportWorld } from "./test-utils";

async function setup() {
  const events: ByoEvent[] = [];
  const auth = createTestAuth({
    staffOrganizationId: STAFF_ORG_ID,
    onEvent: (event) => void events.push(event),
  });
  const w = await seedSupportWorld(auth);
  const { ticket } = await auth.api.createSupportTicket({
    body: { subject: "Portal", body: "It shows an error" },
    headers: w.customer.headers,
  });
  events.length = 0;
  const statusChanged = () =>
    events.filter((e) => e.type === "support.ticket.status_changed");
  return { auth, w, ticket, statusChanged };
}

describe("status_changed messageId", () => {
  it("a reply that solves carries the reply's id", async () => {
    const { auth, w, ticket, statusChanged } = await setup();
    const { message } = await auth.api.replyAsSupportAgent({
      body: { ticketId: ticket.id, body: "Fixed", status: "solved" },
      headers: w.agents.member.headers,
    });
    const [event, ...rest] = statusChanged();
    expect(rest).toHaveLength(0);
    expect(event?.data).toMatchObject({ to: "solved", messageId: message.id });
  });

  it("a note that solves carries no messageId", async () => {
    const { auth, w, ticket, statusChanged } = await setup();
    await auth.api.replyAsSupportAgent({
      body: {
        ticketId: ticket.id,
        body: "internal",
        internal: true,
        status: "solved",
      },
      headers: w.agents.member.headers,
    });
    const [event, ...rest] = statusChanged();
    expect(rest).toHaveLength(0);
    expect(event?.data.to).toBe("solved");
    expect(event?.data).not.toHaveProperty("messageId");
  });

  it("a status change through the update endpoint carries no messageId", async () => {
    const { auth, w, ticket, statusChanged } = await setup();
    await auth.api.updateSupportTickets({
      body: { ids: [ticket.id], status: "solved" },
      headers: w.agents.member.headers,
    });
    const [event, ...rest] = statusChanged();
    expect(rest).toHaveLength(0);
    expect(event?.data.to).toBe("solved");
    expect(event?.data).not.toHaveProperty("messageId");
  });
});
