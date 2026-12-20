import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { COOKIE_NAME } from "@shared/const";
import { runWebsiteAudit } from "./audit";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";

// This caps costly concurrent audits in each warm function instance; it
// complements (but does not replace) distributed production rate limiting.
let activeAudits = 0;
const MAX_CONCURRENT_AUDITS = 2;

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),
  audit: router({
    run: publicProcedure
      .input(z.object({ url: z.string().trim().min(3).max(2048) }))
      .mutation(async ({ input }) => {
        if (activeAudits >= MAX_CONCURRENT_AUDITS) {
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Auditly is busy. Please try again shortly." });
        }
        activeAudits += 1;
        try { return await runWebsiteAudit(input.url); }
        finally { activeAudits -= 1; }
      }),
  }),
});

export type AppRouter = typeof appRouter;
