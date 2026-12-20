import "dotenv/config";
import express from "express";
import { auditWorkerHandler } from "../server/auditJobs";
import { enforceApiBodyLimit, MAX_API_BODY_BYTES } from "../server/_core/requestLimits";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "../server/_core/oauth";
import { publicPlatformScript } from "../server/_core/publicConfig";
import { appRouter } from "../server/routers";
import { createContext } from "../server/_core/context";

const app = express();

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.get("/api/platform/config.js", (_req, res) => {
  res.set("Cache-Control", "no-store")
    .type("application/javascript")
    .send(publicPlatformScript());
});

registerOAuthRoutes(app);
app.get("/api/audit-worker", auditWorkerHandler);

app.use(
  "/api/trpc",
  enforceApiBodyLimit,
  createExpressMiddleware({
    router: appRouter,
    createContext,
    maxBodySize: MAX_API_BODY_BYTES,
    maxBatchSize: 5,
  })
);

export default app;
