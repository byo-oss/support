import { betterAuth } from "better-auth";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { authOptions, bindAuth } from "./auth-options.ts";

export const auth = betterAuth({
  ...authOptions,
  // tanstackStartCookies goes last so it sees cookies the others set
  plugins: [...authOptions.plugins, tanstackStartCookies()],
});

bindAuth(auth);
