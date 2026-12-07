// The catalog support hands the inbox, and the default copy.

import type { ByoEvent } from "@byo-oss/core";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type DeliveryRule,
  type NotificationTypeEntry,
  renderSupportNotification,
  supportNotificationTypes,
} from "./index";

const TYPES = [
  "support.ticket.created",
  "support.customer.replied",
  "support.ticket.assigned",
  "support.agent.mentioned",
  "support.agent.replied",
  "support.ticket.status_changed",
  "support.ticket.merged",
];

describe("supportNotificationTypes", () => {
  it("lists every event that sends a notice, and not support.note.added", () => {
    const entries = supportNotificationTypes();
    expect(entries.map((e) => e.type)).toEqual(TYPES);
    for (const entry of entries) {
      expect(entry.label.length, entry.type).toBeGreaterThan(0);
      expect(entry.category, entry.type).toBe("Support");
    }
  });

  it("is in-app only without an emailChannel", () => {
    for (const entry of supportNotificationTypes()) {
      expect(entry.rules, entry.type).toBeUndefined();
    }
  });

  it("emails assignments and mentions after 15 minutes unread, on the channel named, and nothing else", () => {
    const rules = Object.fromEntries(
      supportNotificationTypes({ emailChannel: "mail" }).map((e) => [
        e.type,
        e.rules,
      ]),
    );
    const email = [{ channel: "mail", ifUnreadAfter: { minutes: 15 } }];
    expect(rules).toStrictEqual({
      "support.ticket.created": undefined,
      "support.customer.replied": undefined,
      "support.ticket.assigned": email,
      "support.agent.mentioned": email,
      "support.agent.replied": undefined,
      "support.ticket.status_changed": undefined,
      "support.ticket.merged": undefined,
    });
  });

  it("is typed by the app's channel names", () => {
    expectTypeOf(supportNotificationTypes()).toEqualTypeOf<
      NotificationTypeEntry<never>[]
    >();
    expectTypeOf(
      supportNotificationTypes({ emailChannel: "mail" }),
    ).toEqualTypeOf<NotificationTypeEntry<"mail">[]>();
    expectTypeOf<
      NonNullable<NotificationTypeEntry<"mail">["rules"]>[number]
    >().toEqualTypeOf<DeliveryRule<"mail" | "push">>();
  });
});

const event = (type: string, data: Record<string, unknown> = {}): ByoEvent =>
  ({
    type,
    occurredAt: new Date(),
    actorId: "user-1",
    userId: "user-2",
    subject: { type: "supportTicket", id: "ticket-1" },
    data: { ticketId: "ticket-1", visibility: "private", ...data },
  }) as ByoEvent;

describe("renderSupportNotification", () => {
  it("titles each type from the event alone, with data { ticketId } and no href", async () => {
    const titles: Record<string, string> = {};
    for (const [type, data] of [
      ["support.ticket.created", { number: 42 }],
      ["support.customer.replied", {}],
      ["support.ticket.assigned", {}],
      ["support.agent.mentioned", { kind: "note" }],
      ["support.agent.replied", { status: "pending" }],
      ["support.ticket.status_changed", { from: "open", to: "solved" }],
      ["support.ticket.merged", {}],
    ] as const) {
      const content = await renderSupportNotification(event(type, data));
      expect(content, type).not.toBeNull();
      expect(content?.data, type).toStrictEqual({ ticketId: "ticket-1" });
      expect(content, type).not.toHaveProperty("href");
      titles[type] = content?.title ?? "";
    }
    expect(titles["support.ticket.created"]).toBe("New support ticket #42");
    expect(new Set(Object.values(titles)).size).toBe(7);
    // the default copy never says "agent" or "inbox" (README: Wording)
    expect(Object.values(titles).join(" ")).not.toMatch(/agent|inbox/i);
  });

  it('says "solved" when the reply solved the ticket, and not otherwise', async () => {
    const solved = await renderSupportNotification(
      event("support.agent.replied", { status: "solved" }),
    );
    const pending = await renderSupportNotification(
      event("support.agent.replied", { status: "pending" }),
    );
    expect(solved?.title).toMatch(/solved/);
    expect(pending?.title).not.toMatch(/solved/);
  });

  it("titles a status change as solved only when it went to solved", async () => {
    const solved = await renderSupportNotification(
      event("support.ticket.status_changed", { from: "open", to: "solved" }),
    );
    expect(solved?.title).toMatch(/solved/);
    for (const to of ["open", "pending", "closed"]) {
      expect(
        await renderSupportNotification(
          event("support.ticket.status_changed", { from: "solved", to }),
        ),
        to,
      ).toBeNull();
    }
  });

  it("renders nothing for a note or another package's event", async () => {
    expect(
      await renderSupportNotification(event("support.note.added")),
    ).toBeNull();
    expect(
      await renderSupportNotification(event("feedback.post.created")),
    ).toBeNull();
  });
});

describe("supportNotificationTypes options", () => {
  it.each([
    ["an empty string", ""],
    ["a number", 5],
    ["null", null],
  ])("throws when emailChannel is %s", (_label, emailChannel) => {
    expect(() =>
      supportNotificationTypes({ emailChannel: emailChannel as never }),
    ).toThrow(
      /^\[@byo-oss\/support\] supportNotificationTypes: .*emailChannel/,
    );
  });
});
