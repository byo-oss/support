// `@byo-oss/support/notifications`: support events as `@byo-oss/notifications`
// notices. It imports nothing from notifications: the catalog and `notify`
// are typed structurally, so support takes no dependency on it.

import type { ByoEvent } from "@byo-oss/core";
import { type AuthWithContext, authRuntime, findMember } from "../adapter";
import { resolveSupportAgents } from "./agents";

const PREFIX = "[@byo-oss/support]";

// ---------------------------------------------------------------------------
// Structural copies of the notifications types
// ---------------------------------------------------------------------------

type Duration = { seconds?: number; minutes?: number; hours?: number };

/** One delivery rule, as `@byo-oss/notifications` takes it in `routes` and `types`. */
type DeliveryRule<Channel extends string = string> = {
  channel: Channel;
  /** Send only if the notification is still unread and unseen after this long. */
  ifUnreadAfter?: Duration;
  /** With `ifUnreadAfter`, the send is due at once when the user is away. */
  sendNowIfAway?: boolean;
  /** Skip the send when the notification was read or seen first. */
  cancelIfRead?: boolean;
  /** Send at most one of this type per user per window. */
  throttle?: Duration;
};

/** One entry of the inbox's `types` catalog. No `rules` means in-app only. */
export type NotificationTypeEntry<C extends string = string> = {
  type: string;
  label: string;
  description?: string;
  category?: string;
  required?: boolean;
  requiredReason?: string;
  rules?: DeliveryRule<NoInfer<C> | "push">[];
};

/** The body `auth.api.notify` takes. */
export type NotifyBody = {
  userId?: string;
  organizationId?: string;
  roles?: string[];
  excludeUserIds?: string[];
  type: string;
  title: string;
  body?: string;
  href?: string;
  data?: Record<string, unknown>;
};

/** `auth.api.notify`'s call shape. Pass `(input) => auth.api.notify(input)`. */
export type NotifyFn = (input: { body: NotifyBody }) => Promise<unknown>;

// ---------------------------------------------------------------------------
// The catalog
// ---------------------------------------------------------------------------

const CATEGORY = "Support";

/**
 * Catalog entries for every support event that sends a notice, for the
 * inbox's `types`. New tickets, customer replies, replies from support,
 * solved and merged tickets are in-app only. When `emailChannel` names your
 * mail channel, a ticket assigned to you and a mention are emailed after 15
 * minutes unread, or at once when the person is away (no inbox poll within
 * notifications' `presenceWindow`). An email due at once goes out inside
 * `notify` only when better-auth has `advanced.backgroundTasks.handler`;
 * otherwise it, like a delayed one, waits for the notifications sweep
 * (`processDeliveries`, or `sweepAll` from `@byo-oss/core`). Without
 * `emailChannel`, every entry is in-app only.
 */
export function supportNotificationTypes<C extends string = never>(
  opts: { emailChannel?: C } = {},
): NotificationTypeEntry<C>[] {
  const { emailChannel } = opts;
  if (
    emailChannel !== undefined &&
    (typeof emailChannel !== "string" || emailChannel === "")
  )
    throw new Error(
      `${PREFIX} supportNotificationTypes: emailChannel must be the name of your mail channel, a non-empty string.`,
    );
  const emailIfUnread: DeliveryRule<C>[] | undefined =
    emailChannel === undefined
      ? undefined
      : [{ channel: emailChannel, ifUnreadAfter: { minutes: 15 } }];
  const entry = (
    type: string,
    label: string,
    description: string,
    rules?: DeliveryRule<C>[],
  ): NotificationTypeEntry<C> => ({
    type,
    label,
    description,
    category: CATEGORY,
    ...(rules ? { rules } : {}),
  });
  return [
    entry(
      "support.ticket.created",
      "New tickets",
      "When a customer opens a support ticket.",
    ),
    entry(
      "support.customer.replied",
      "Customer replies",
      "When a customer replies on a support ticket.",
    ),
    entry(
      "support.ticket.assigned",
      "Tickets assigned to you",
      "When a support ticket is assigned to you.",
      emailIfUnread,
    ),
    entry(
      "support.agent.mentioned",
      "Mentions",
      "When someone on the support team mentions you on a ticket.",
      emailIfUnread,
    ),
    entry(
      "support.agent.replied",
      "Replies from support",
      "When support replies to your ticket.",
    ),
    entry(
      "support.ticket.status_changed",
      "Solved tickets",
      "When your support ticket is solved.",
    ),
    entry(
      "support.ticket.merged",
      "Merged tickets",
      "When your support ticket is merged into another.",
    ),
  ];
}

// ---------------------------------------------------------------------------
// The default render
// ---------------------------------------------------------------------------

/** What a notice says. `render` returns it, or `null` to send none. */
export type SupportNotificationContent = {
  title: string;
  body?: string;
  href?: string;
  data?: Record<string, unknown>;
};

export type SupportNotificationRender = (
  event: ByoEvent,
) => Promise<SupportNotificationContent | null>;

/**
 * The default copy. It reads only the event, never the ticket, sets no
 * `href` (ticket paths are your app's) and sets `data: { ticketId }`.
 * Wrap it to add an `href`:
 * `render: async (e) => { const c = await renderSupportNotification(e); return c && { ...c, href: ... } }`.
 */
export async function renderSupportNotification(
  event: ByoEvent,
): Promise<SupportNotificationContent | null> {
  const title = titleFor(event);
  return title === null
    ? null
    : { title, data: { ticketId: event.subject.id } };
}

function titleFor(event: ByoEvent): string | null {
  switch (event.type) {
    case "support.ticket.created":
      return typeof event.data.number === "number"
        ? `New support ticket #${event.data.number}`
        : "New support ticket";
    case "support.customer.replied":
      return "New customer reply on a support ticket";
    case "support.ticket.assigned":
      return "A support ticket was assigned to you";
    case "support.agent.mentioned":
      return "You were mentioned on a support ticket";
    case "support.agent.replied":
      return event.data.status === "solved"
        ? "Support replied and marked your ticket solved"
        : "Support replied to your ticket";
    case "support.ticket.status_changed":
      return event.data.to === "solved"
        ? "Your support ticket was solved"
        : null;
    case "support.ticket.merged":
      return "Your support ticket was merged into another";
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------

export type SupportNotificationHandlerOptions = {
  /**
   * Your `auth`, read lazily: the handler is built inside
   * `betterAuth({ plugins })`, before `auth` exists. Annotate the closure:
   * `auth: (): AuthWithContext => auth`.
   */
  auth: () => AuthWithContext;
  /** `(input) => auth.api.notify(input)`: a closure, never `auth.api.notify` itself. */
  notify: NotifyFn;
  /**
   * The user ids for new-ticket and customer-reply notices, instead of the
   * staff organization's agents. Required when your `authorize` is stricter
   * than support's agent rule, or your `isAgent` accepts users outside the
   * staff organization. These are sent personally (no `organizationId`).
   */
  recipients?: (event: ByoEvent) => Promise<string[]>;
  /** @default renderSupportNotification */
  render?: SupportNotificationRender;
  /**
   * Called for each failure: a recipient's `notify` (with its `userId`), or
   * the event's render or recipient lookup (`userId` undefined). An entry
   * from `recipients()` that isn't a non-empty string is skipped and reported
   * here too (`userId` undefined, the value in the message). Other
   * recipients are still notified. A `recipients()` result that isn't an
   * array sends nothing and is reported once. It may be async: it is awaited. If it
   * throws or rejects, both errors go to `console.error`. @default console.error
   */
  onError?: (
    error: unknown,
    context: { event: ByoEvent; userId: string | undefined },
  ) => void | Promise<void>;
};

/** Who gets each event's notice; events not listed get none. */
const AUDIENCE: Record<string, "staff" | "assignee" | "requester"> = {
  // support's agents, or `recipients()`
  "support.ticket.created": "staff",
  "support.customer.replied": "staff",
  // `event.userId`, stamped with the staff org when they're a member of it
  "support.ticket.assigned": "assignee",
  "support.agent.mentioned": "assignee",
  // `event.userId`, personally
  "support.agent.replied": "requester",
  "support.ticket.status_changed": "requester",
  "support.ticket.merged": "requester",
};

type Recipient = { userId: string; organizationId?: string };

// a value as an error message shows it: `""` stays visible
const shown = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

/**
 * An `onEvent` handler that turns support events into notices: new tickets
 * and customer replies to support's agents (or `recipients()`), assignments
 * and mentions to that user, and replies from support, solved and merged
 * tickets to the requester. The actor never gets a notice about their own
 * action. A status change notifies only `to: "solved"`, and not when an
 * agent reply caused it: that reply's `support.agent.replied` already says
 * so. Never rejects: failures go to `onError`.
 */
export function supportNotificationHandler(
  options: SupportNotificationHandlerOptions,
): (event: ByoEvent) => Promise<void> {
  for (const name of ["auth", "notify"] as const)
    if (typeof options?.[name] !== "function")
      throw new Error(
        `${PREFIX} supportNotificationHandler: ${name} must be a function.`,
      );
  for (const name of ["recipients", "render", "onError"] as const)
    if (options[name] !== undefined && typeof options[name] !== "function")
      throw new Error(
        `${PREFIX} supportNotificationHandler: ${name} must be a function when given.`,
      );
  const { auth, notify, recipients } = options;
  const render = options.render ?? renderSupportNotification;
  const fallback = (error: unknown, event: ByoEvent, userId?: string) =>
    console.error(
      `${PREFIX} notification for ${event.type}${userId ? ` to ${userId}` : ""} failed`,
      error,
    );
  // never throws: a broken `onError` must not skip the remaining recipients
  const report = async (error: unknown, event: ByoEvent, userId?: string) => {
    if (!options.onError) return fallback(error, event, userId);
    try {
      await options.onError(error, { event, userId });
    } catch (onErrorFailure) {
      fallback(onErrorFailure, event, userId);
      fallback(error, event, userId);
    }
  };
  let unsetLogged = false;

  const staff = async (event: ByoEvent): Promise<Recipient[]> => {
    if (recipients) {
      const ids = new Set<string>();
      const result: unknown = await recipients(event);
      if (!Array.isArray(result)) {
        await report(
          new Error(
            `${PREFIX} supportNotificationHandler: recipients returned ${shown(result)}, not an array of user ids; nothing was sent.`,
          ),
          event,
        );
        return [];
      }
      for (const id of result) {
        if (typeof id === "string" && id !== "") ids.add(id);
        else
          await report(
            new Error(
              `${PREFIX} supportNotificationHandler: recipients returned ${shown(id)}, not a user id; skipped it.`,
            ),
            event,
          );
      }
      if (event.actorId) ids.delete(event.actorId);
      return [...ids].map((userId) => ({ userId }));
    }
    const agents = await resolveSupportAgents(auth(), {
      excludeUserIds: event.actorId ? [event.actorId] : [],
    });
    if (agents.unset) {
      if (!unsetLogged) {
        unsetLogged = true;
        const rt = await authRuntime(auth(), "supportNotificationHandler");
        rt.context.logger.error(
          `${PREFIX} supportNotificationHandler: staffOrganizationId is not set, so new-ticket and customer-reply notices go to nobody. Set it, pass null for no staff on purpose, or pass recipients.`,
        );
      }
      return [];
    }
    const organizationId = agents.organizationId;
    if (!organizationId) return [];
    return agents.userIds.map((userId) => ({ userId, organizationId }));
  };

  const assignee = async (userId: string): Promise<Recipient> => {
    const rt = await authRuntime(auth(), "supportNotificationHandler");
    const organizationId = rt.opts.staffOrganizationId();
    // a staff-org member is stamped with it, so member cleanup removes the
    // notice when they leave; anyone else gets it personally
    return organizationId &&
      (await findMember(rt.adapter, { userId, organizationId }))
      ? { userId, organizationId }
      : { userId };
  };

  const recipientsFor = async (
    audience: "staff" | "assignee" | "requester",
    event: ByoEvent,
  ): Promise<Recipient[]> => {
    if (audience === "staff") return staff(event);
    const userId = event.userId;
    if (!userId || userId === event.actorId) return [];
    return audience === "assignee" ? [await assignee(userId)] : [{ userId }];
  };

  return async (event) => {
    const audience = AUDIENCE[event.type];
    if (!audience) return;
    if (
      event.type === "support.ticket.status_changed" &&
      (event.data.to !== "solved" || event.data.messageId !== undefined)
    )
      return;
    let content: SupportNotificationContent | null;
    let to: Recipient[];
    try {
      content = await render(event);
      if (!content) return;
      to = await recipientsFor(audience, event);
    } catch (error) {
      await report(error, event);
      return;
    }
    const { title, body, href, data } = content;
    for (const recipient of to) {
      try {
        await notify({
          body: {
            ...recipient,
            type: event.type,
            title,
            ...(body === undefined ? {} : { body }),
            ...(href === undefined ? {} : { href }),
            ...(data === undefined ? {} : { data }),
          },
        });
      } catch (error) {
        await report(error, event, recipient.userId);
      }
    }
  };
}
