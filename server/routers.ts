import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { COOKIE_NAME } from "@shared/const";
import * as jobs from "./auditJobs";
import { runWebsiteAudit } from "./audit";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";

// This caps costly concurrent audits in each warm function instance; it
// complements (but does not replace) distributed production rate limiting.
let activeAudits = 0;
const MAX_CONCURRENT_AUDITS = 2;

// Do not expose driver errors (which can contain query parameter values).
const auditProcedure = publicProcedure.use(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.code === "INTERNAL_SERVER_ERROR") {
    console.error(JSON.stringify({ event: "audit_api_failed" }));
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Audit service unavailable. Please try again." });
  }
  return result;
});
const workspace = z.string().regex(/^[a-f0-9]{64}$/);
const jobInput = z.object({ token: workspace, id: z.string().uuid() });
function clientKey(req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }) {
  const forwarded = process.env.VERCEL === "1" ? req.headers["x-vercel-forwarded-for"] : undefined;
  return jobs.clientRateKey(typeof forwarded === "string" ? forwarded.split(",")[0].trim() : req.socket.remoteAddress ?? "unknown");
}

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
    capabilities: auditProcedure.query(() => jobs.jobCapabilities()),
    start: auditProcedure.input(z.object({ token: workspace, url: z.string().trim().min(3).max(2048) }))
      .mutation(({ input, ctx }) => jobs.startJob(input.token, input.url, clientKey(ctx.req))),
    advance: auditProcedure.input(jobInput).mutation(({ input }) => jobs.advanceJob(input.token, input.id)),
    status: auditProcedure.input(jobInput).mutation(({ input }) => jobs.getJob(input.token, input.id)),
    history: auditProcedure.input(z.object({ token: workspace })).mutation(({ input }) => jobs.getHistory(input.token)),
    cancel: auditProcedure.input(jobInput).mutation(({ input }) => jobs.cancelJob(input.token, input.id)),
    delete: auditProcedure.input(jobInput).mutation(({ input }) => jobs.deleteJob(input.token, input.id)),
    reportHeader: auditProcedure.input(jobInput).mutation(({ input }) => jobs.reportHeader(input.token, input.id)),
    reportPart: auditProcedure.input(jobInput.extend({ kind: z.enum(["pages", "checks"]), offset: z.number().int().min(0).max(1000) }))
      .mutation(({ input }) => jobs.reportPart(input.token, input.id, input.kind, input.offset)),
    schedules: auditProcedure.input(z.object({ token: workspace })).mutation(({ input }) => jobs.getSchedules(input.token)),
    createSchedule: auditProcedure.input(z.object({ token: workspace, url: z.string().min(3).max(2048), cadence: z.enum(["daily", "weekly"]), authorized: z.literal(true) }))
      .mutation(({ input, ctx }) => jobs.createSchedule(input.token, input.url, input.cadence, clientKey(ctx.req))),
    deleteSchedule: auditProcedure.input(jobInput).mutation(({ input }) => jobs.deleteSchedule(input.token, input.id)),
    run: auditProcedure
      .input(z.object({ url: z.string().trim().min(3).max(2048) }))
      .mutation(async ({ input, ctx }) => {
        await jobs.limitQuickAudit(clientKey(ctx.req));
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
