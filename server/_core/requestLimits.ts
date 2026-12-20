import type { RequestHandler } from "express";

export const MAX_API_BODY_BYTES = 256 * 1024;

// Vercel can provide a pre-parsed body, bypassing stream-size limits in
// adapters. Reject oversized declared bodies before the procedure executes.
export const enforceApiBodyLimit: RequestHandler = (req, res, next) => {
  const length = Number(req.headers["content-length"] || 0);
  if (length > MAX_API_BODY_BYTES) {
    res.status(413).json({ error: "Request body too large." });
    return;
  }
  next();
};
