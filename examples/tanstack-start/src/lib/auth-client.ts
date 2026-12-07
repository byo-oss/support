import { createAuthClient } from "better-auth/react";
import { inboxClient } from "@byo-oss/notifications/client";
import { supportClient } from "@byo-oss/support/client";

export const authClient = createAuthClient({
  plugins: [supportClient(), inboxClient()],
});
