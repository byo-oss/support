import {
  hasRequestState,
  runWithRequestState,
} from "@better-auth/core/context";
import { hasPermission } from "better-auth/plugins/organization";
import { organizationOptions, type SupportEndpointContext } from "../access";
import {
  type AuthWithContext,
  authRuntime,
  type MemberRow,
  markSupportQuery,
  type SupportRuntime,
} from "../adapter";

/** Staff-org members read per query (SPEC §2.7: never the adapter's default 100). */
export const AGENT_PAGE = 1000;

export type SupportAgents = {
  /** The staff organization the agents belong to; null when there is none. */
  organizationId: string | null;
  userIds: string[];
  /**
   * True when `staffOrganizationId` was left unset (or `""`), as opposed to
   * `null` on purpose. Lets the caller log the misconfiguration once.
   */
  unset?: boolean;
};

/**
 * The users who count as support agents, by support's own rule rather than
 * `authorize` (which needs a request session): members of the staff
 * organization accepted by `options.isAgent`, or, without one, whose role
 * grants `support: ["read"]`. Works without a session, inline after a write
 * or from an after-commit hook. Throws when support isn't installed on `auth`.
 *
 * `pageSize` is for tests.
 */
export async function resolveSupportAgents(
  auth: AuthWithContext,
  opts: { excludeUserIds?: string[] } = {},
  pageSize = AGENT_PAGE,
): Promise<SupportAgents> {
  const rt = await authRuntime(auth, "resolveSupportAgents");
  const raw = rt.opts.raw.staffOrganizationId;
  if (raw === undefined || raw === "") {
    return { organizationId: null, userIds: [], unset: true };
  }
  // the resolved function: a throwing or non-string function is logged once there
  const organizationId = rt.opts.staffOrganizationId();
  if (!organizationId) return { organizationId: null, userIds: [] };

  const excluded = new Set(opts.excludeUserIds ?? []);
  const candidates = (await listMembers(rt, organizationId, pageSize)).filter(
    (member) => !excluded.has(member.userId),
  );
  const isAgent = rt.opts.isAgent;
  if (isAgent) {
    const userIds: string[] = [];
    for (const member of candidates) {
      if (await isAgent(member.userId)) userIds.push(member.userId);
    }
    return { organizationId, userIds };
  }
  const run = () => withSupportRead(rt, organizationId, candidates);
  // `hasPermission` caches dynamic roles in request state, which only
  // endpoints set up: give an after-commit call its own, so dynamic roles are
  // read once per call instead of once per role
  const userIds = (await hasRequestState())
    ? await run()
    : await runWithRequestState(new WeakMap(), run);
  return { organizationId, userIds };
}

async function listMembers(
  rt: SupportRuntime,
  organizationId: string,
  pageSize: number,
): Promise<MemberRow[]> {
  const members: MemberRow[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await rt.adapter.findMany<MemberRow>(
      markSupportQuery({
        model: "member",
        where: [{ field: "organizationId", value: organizationId }],
        limit: pageSize,
        offset,
        sortBy: { field: "id", direction: "asc" as const },
      }),
    );
    members.push(...page);
    if (page.length < pageSize) return members;
  }
}

// the default `isAgent` rule on rows already read: one `hasPermission` per
// distinct role string, no member lookup per user
async function withSupportRead(
  rt: SupportRuntime,
  organizationId: string,
  members: MemberRow[],
): Promise<string[]> {
  const ctx = {
    context: { ...rt.context, adapter: rt.adapter },
  } as unknown as SupportEndpointContext;
  const options = organizationOptions(ctx);
  // support refuses to boot without the organization plugin
  if (!options) return [];
  const byRole = new Map<string, Promise<boolean>>();
  const userIds: string[] = [];
  for (const member of members) {
    let allowed = byRole.get(member.role);
    if (!allowed) {
      allowed = hasPermission(
        {
          role: member.role,
          options,
          permissions: { support: ["read"] },
          organizationId,
          useMemoryCache: true,
        },
        ctx,
      );
      byRole.set(member.role, allowed);
    }
    if (await allowed) userIds.push(member.userId);
  }
  return userIds;
}
