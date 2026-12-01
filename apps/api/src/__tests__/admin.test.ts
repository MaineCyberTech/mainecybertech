import { jest } from "@jest/globals";
import request from "supertest";
import adminRouter from "../routes/admin";
import { createTestApp, createMockBuilder } from "./helpers";
import { errorHandler } from "../middleware/error";
import { invalidateCache } from "../middleware/cache";

jest.mock("../config/env", () => ({
  getEnv: jest.fn().mockReturnValue({
    NODE_ENV: "test",
    SUPABASE_URL: "https://test.supabase.co",
    SUPABASE_ANON_KEY: "test-anon-key",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
    CORS_ORIGIN: "*",
    LOG_LEVEL: "silent",
    API_PORT: 4000,
  }),
}));

jest.mock("../services/supabase", () => ({
  getSupabaseAdmin: jest.fn(),
    getScopedClient: jest.fn((_req, _moduleKey, _kind) => require("../services/supabase").getSupabaseAdmin()),
}));

jest.mock("../services/audit", () => ({
  logAuditEvent: jest.fn(),
}));

jest.mock("../middleware/admin", () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

jest.mock("../lib/email", () => ({ sendEmail: jest.fn() }));

jest.mock("../lib/task-producer", () => ({ enqueueTask: jest.fn() }));

import { getSupabaseAdmin } from "../services/supabase";
import { sendEmail } from "../lib/email";

function mockAuth() {
  const supabase = { from: jest.fn(), auth: { getUser: jest.fn() } };
  (getSupabaseAdmin as jest.Mock).mockReturnValue(supabase);
  supabase.auth.getUser.mockResolvedValue({
    data: { user: { id: "user-1", email: "test@example.com" } },
    error: null,
  });
  return supabase;
}

const app = createTestApp();
app.use("/api/v1/admin", adminRouter);
app.use(errorHandler);

describe("admin routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateCache();
  });

  describe("POST /test-email", () => {
    it("returns 200 and sends test email", async () => {
      mockAuth();
      (sendEmail as jest.Mock).mockResolvedValue(true);

      const res = await request(app)
        .post("/api/v1/admin/test-email")
        .set("Authorization", "Bearer token-123")
        .send({ to: "test@example.com" });

      expect(res.status).toBe(200);
      expect(res.body.data.sent).toBe(true);
      expect(res.body.data.to).toBe("test@example.com");
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it("returns 502 when SMTP is not configured", async () => {
      mockAuth();
      (sendEmail as jest.Mock).mockResolvedValue(false);

      const res = await request(app)
        .post("/api/v1/admin/test-email")
        .set("Authorization", "Bearer token-123")
        .send({ to: "test@example.com" });

      expect(res.status).toBe(502);
    });
  });

  describe("GET /organizations", () => {
    it("lists all organizations for super admins", async () => {
      const supabase = mockAuth();
      supabase.from.mockReturnValueOnce(
        createMockBuilder({ data: { id: "u1", is_super_admin: true }, error: null }),
      );
      supabase.from.mockReturnValueOnce(
        createMockBuilder({
          data: [
            { id: "o1", name: "Acme Corp", slug: "acme", status: "active" },
            { id: "o2", name: "Beta LLC", slug: "beta", status: "active" },
          ],
          error: null,
          count: 2,
        }),
      );

      const res = await request(app)
        .get("/api/v1/admin/organizations")
        .set("Authorization", "Bearer token-123");

      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(2);
      expect(res.body.data.items[0].name).toBe("Acme Corp");
      expect(res.body.data.total).toBe(2);
      expect(res.body.data.page).toBe(1);
      expect(res.body.data.limit).toBe(25);
    });

    it("returns 403 for admins that are not super admins", async () => {
      const supabase = mockAuth();
      supabase.from.mockReturnValueOnce(
        createMockBuilder({ data: { id: "u1", is_super_admin: false }, error: null }),
      );

      const res = await request(app)
        .get("/api/v1/admin/organizations")
        .set("Authorization", "Bearer token-123");

      expect(res.status).toBe(403);
      expect(supabase.from).toHaveBeenCalledTimes(1);
    });
  });

  describe("POST /integration-syncs [API-P3-005]", () => {
    const ORG = "00000000-0000-0000-0000-000000000001";
    const PROJECT = "11111111-1111-4111-8111-111111111111";

    it("enqueues a per-tenant jira-sync for a super admin", async () => {
      const supabase = mockAuth();
      supabase.from.mockReturnValueOnce(
        createMockBuilder({ data: { id: "u1", is_super_admin: true }, error: null }),
      );
      const { enqueueTask } = await import("../lib/task-producer");
      (enqueueTask as jest.Mock).mockResolvedValue(true);

      const res = await request(app)
        .post("/api/v1/admin/integration-syncs")
        .set("Authorization", "Bearer token-123")
        .send({ task: "jira-sync", organizationId: ORG, projectId: PROJECT });

      expect(res.status).toBe(200);
      expect(enqueueTask).toHaveBeenCalledWith("jira-sync", {
        organizationId: ORG,
        projectId: PROJECT,
      });
    });

    it("rejects a non-super-admin", async () => {
      const supabase = mockAuth();
      supabase.from.mockReturnValueOnce(
        createMockBuilder({ data: { id: "u1", is_super_admin: false }, error: null }),
      );
      const { enqueueTask } = await import("../lib/task-producer");
      (enqueueTask as jest.Mock).mockClear();

      const res = await request(app)
        .post("/api/v1/admin/integration-syncs")
        .set("Authorization", "Bearer token-123")
        .send({ task: "jira-sync", organizationId: ORG });

      expect(res.status).toBe(403);
      expect(enqueueTask).not.toHaveBeenCalled();
    });

    it("requires projectId and userPrincipalName for the M365 sync", async () => {
      const supabase = mockAuth();
      supabase.from.mockReturnValueOnce(
        createMockBuilder({ data: { id: "u1", is_super_admin: true }, error: null }),
      );
      const { enqueueTask } = await import("../lib/task-producer");
      (enqueueTask as jest.Mock).mockClear();

      const res = await request(app)
        .post("/api/v1/admin/integration-syncs")
        .set("Authorization", "Bearer token-123")
        .send({ task: "m365-calendar-sync", organizationId: ORG });

      expect(res.status).toBe(400);
      expect(enqueueTask).not.toHaveBeenCalled();
    });

    it("returns 503 when the queue is unavailable", async () => {
      const supabase = mockAuth();
      supabase.from.mockReturnValueOnce(
        createMockBuilder({ data: { id: "u1", is_super_admin: true }, error: null }),
      );
      const { enqueueTask } = await import("../lib/task-producer");
      (enqueueTask as jest.Mock).mockResolvedValue(false);

      const res = await request(app)
        .post("/api/v1/admin/integration-syncs")
        .set("Authorization", "Bearer token-123")
        .send({ task: "jira-sync", organizationId: ORG });

      expect(res.status).toBe(503);
    });
  });
});
