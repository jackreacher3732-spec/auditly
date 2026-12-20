import { afterEach, describe, expect, it, vi } from "vitest";
import { jobCapabilities, ownerHash, workerAuthorized } from "./auditJobs";

afterEach(() => vi.unstubAllEnvs());

describe("persistent workspace security", () => {
  it("hashes workspace capabilities and rejects malformed tokens", () => {
    const token = "a".repeat(64);
    expect(ownerHash(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(ownerHash(token)).not.toBe(token);
    expect(ownerHash(token)).not.toBe(ownerHash("b".repeat(64)));
    expect(ownerHash(token)).toBe(ownerHash(token));
    expect(() => ownerHash("short")).toThrow("Invalid workspace token");
  });
  it("always rejects missing, incorrect or short worker credentials", () => {
    const secret = "test-only-secret-with-at-least-32-characters";
    expect(workerAuthorized(undefined, secret)).toBe(false);
    expect(workerAuthorized("Bearer wrong", secret)).toBe(false);
    expect(workerAuthorized("Basic " + secret, secret)).toBe(false);
    expect(workerAuthorized("Bearer " + secret.slice(0, -1) + "X", secret)).toBe(false);
    expect(workerAuthorized("Bearer short", "short")).toBe(false);
    expect(workerAuthorized("Bearer " + secret, secret)).toBe(true);
  });
  it("keeps the schedule capability disabled until both database and a strong worker secret are configured", () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("TIDB_HOST", "");
    vi.stubEnv("TIDB_PORT", "");
    vi.stubEnv("TIDB_USER", "");
    vi.stubEnv("TIDB_PASSWORD", "");
    vi.stubEnv("TIDB_DATABASE", "");
    vi.stubEnv("AUDIT_WORKER_SECRET", "");
    expect(jobCapabilities()).toEqual({ deepAudit: false, scheduled: false, deepLimit: 100 });
    vi.stubEnv("TIDB_HOST", "db.example.tidbcloud.com");
    vi.stubEnv("TIDB_PORT", "4000");
    vi.stubEnv("TIDB_USER", "auditly");
    vi.stubEnv("TIDB_PASSWORD", "dummy");
    vi.stubEnv("TIDB_DATABASE", "auditly");
    vi.stubEnv("AUDIT_WORKER_SECRET", "short");
    expect(jobCapabilities()).toEqual({ deepAudit: true, scheduled: false, deepLimit: 100 });
    vi.stubEnv("AUDIT_WORKER_SECRET", "a".repeat(32));
    expect(jobCapabilities().scheduled).toBe(true);
  });
});
