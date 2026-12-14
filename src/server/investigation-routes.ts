import crypto from "node:crypto";
import type { IRouter, RequestHandler, Response } from "express";
import type pg from "pg";
import type { AuthenticatedRequest } from "./auth.ts";
import type { WorldRole } from "./collaboration-security.ts";

export function poolAddressValid(value: string): boolean {
  return /^([A-Za-z0-9]{32,64})$/.test(value);
}

/**
 * Publication policy (A1.0).
 *
 * Drafting and publishing are separate capabilities. `agent`, `viewer` and
 * non-members can never publish, whatever the document ACL says. `owner` and
 * `editor` may publish. `experimenter` may publish only with an explicit
 * `publish` row in `document_permissions` for that investigation. That table is
 * the single place explicit grants live; there is no second grant mechanism.
 */
export type PublishDenial = "agent_cannot_publish" | "publish_permission_required" | "world_membership_required";

export function publishDecision(
  role: WorldRole | null,
  hasExplicitGrant: boolean
): { allowed: true } | { allowed: false; reason: PublishDenial } {
  if (role === null) return { allowed: false, reason: "world_membership_required" };
  if (role === "agent") return { allowed: false, reason: "agent_cannot_publish" };
  if (role === "owner" || role === "editor") return { allowed: true };
  if (role === "experimenter" && hasExplicitGrant) return { allowed: true };
  return { allowed: false, reason: "publish_permission_required" };
}

export function investigationDocumentId(worldId: string, investigationId: string): string {
  return `world/${worldId}/investigation/${investigationId}`;
}

const KNOWN_ROLES: readonly WorldRole[] = ["owner", "editor", "experimenter", "viewer", "agent"];

export type InvestigationRouteDeps = {
  pool: pg.Pool;
  requireAuthenticated: RequestHandler;
  ensureWorldWriteAccess: (req: AuthenticatedRequest, res: Response, worldId: string) => Promise<boolean>;
};

export function registerInvestigationRoutes(
  app: IRouter,
  { pool, requireAuthenticated, ensureWorldWriteAccess }: InvestigationRouteDeps
): void {
  app.post("/api/worlds/:worldId/investigations", requireAuthenticated, async (req, res) => {
    const worldId = String(req.params.worldId);
    if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
    const poolAddress = String(req.body.poolAddress ?? "");
    const question = String(req.body.question ?? "").trim();
    if (!poolAddressValid(poolAddress) || question.length < 3) {
      res.status(400).json({ error: "invalid_investigation" });
      return;
    }
    const id = crypto.randomUUID();
    await pool.query(
      "INSERT INTO investigations (id,world_id,pool_address,question) VALUES ($1,$2,$3,$4)",
      [id, worldId, poolAddress, question]
    );
    res.json({ id, worldId, poolAddress, question, status: "draft" });
  });

  app.post("/api/investigations/:id/hypotheses", requireAuthenticated, async (req, res) => {
    const investigation = await pool.query(
      "SELECT world_id FROM investigations WHERE id=$1",
      [String(req.params.id)]
    );
    if (investigation.rowCount !== 1) {
      res.status(404).json({ error: "investigation_not_found" });
      return;
    }
    if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, investigation.rows[0].world_id))) return;
    const statement = String(req.body.statement ?? "").trim();
    const confidenceBasis = String(req.body.confidenceBasis ?? "").trim();
    if (statement.length < 3 || confidenceBasis.length < 3) {
      res.status(400).json({ error: "invalid_hypothesis" });
      return;
    }
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO hypotheses
       (id,investigation_id,statement,evidence_for,evidence_against,confidence_basis)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6)`,
      [id, req.params.id, statement,
        JSON.stringify(req.body.evidenceFor ?? []),
        JSON.stringify(req.body.evidenceAgainst ?? []), confidenceBasis]
    );
    res.json({ id, statement, confidenceBasis, status: "proposed" });
  });

  app.post("/api/investigations/:id/evidence", requireAuthenticated, async (req, res) => {
    const investigation = await pool.query(
      "SELECT world_id FROM investigations WHERE id=$1",
      [String(req.params.id)]
    );
    if (investigation.rowCount !== 1) {
      res.status(404).json({ error: "investigation_not_found" });
      return;
    }
    if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, investigation.rows[0].world_id))) return;
    const summary = String(req.body.summary ?? "").trim();
    const source = String(req.body.source ?? "").trim();
    if (summary.length < 3 || source.length < 3) {
      res.status(400).json({ error: "invalid_evidence" });
      return;
    }
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO evidence
       (id,investigation_id,kind,source,observation_refs,summary,quality)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)`,
      [id, req.params.id, String(req.body.kind ?? "observation"), source,
        JSON.stringify(req.body.observationRefs ?? []), summary,
        String(req.body.quality ?? "partial")]
    );
    res.json({ id, summary, source });
  });

  app.post("/api/investigations/:id/publish", requireAuthenticated, async (req, res) => {
    const principal = (req as AuthenticatedRequest).principal;
    const investigationId = String(req.params.id);
    const found = await pool.query("SELECT world_id FROM investigations WHERE id=$1", [investigationId]);
    if (found.rowCount !== 1) {
      res.status(404).json({ error: "investigation_not_found" });
      return;
    }
    const worldId: string = found.rows[0].world_id;
    // First check: authentication, membership and draft-write access.
    if (!(await ensureWorldWriteAccess(req as AuthenticatedRequest, res, worldId))) return;
    const subject = principal?.subject;
    if (!subject) {
      res.status(401).json({ error: "authentication_required" });
      return;
    }
    const conclusion = String(req.body.conclusion ?? "").trim();
    if (conclusion.length < 3) {
      res.status(400).json({ error: "invalid_conclusion" });
      return;
    }
    // Second check, inside the transaction that publishes. The investigation row,
    // the caller's membership row and the matching publish grant are locked, so a
    // revocation or role change that commits after the first check either lands
    // before this read (and denies) or waits until this transaction finishes.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        "SELECT status FROM investigations WHERE id=$1 AND world_id=$2 FOR UPDATE",
        [investigationId, worldId]
      );
      if (locked.rowCount !== 1) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "investigation_not_found" });
        return;
      }
      const membership = await client.query(
        "SELECT role FROM world_members WHERE world_id=$1 AND user_id=$2 FOR SHARE",
        [worldId, subject]
      );
      const storedRole = membership.rows[0]?.role;
      const role = KNOWN_ROLES.find((known) => known === storedRole) ?? null;
      const grant = await client.query(
        `SELECT 1 FROM document_permissions
         WHERE world_id=$1 AND document_id=$2 AND user_id=$3 AND permission='publish'
         FOR SHARE`,
        [worldId, investigationDocumentId(worldId, investigationId), subject]
      );
      const decision = publishDecision(role, (grant.rowCount ?? 0) > 0);
      if (!decision.allowed) {
        await client.query("ROLLBACK");
        res.status(403).json({ error: decision.reason });
        return;
      }
      if (locked.rows[0].status === "published") {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "already_published" });
        return;
      }
      const counts = await client.query(
        `SELECT
           (SELECT count(*) FROM hypotheses
             WHERE investigation_id=$1 AND length(btrim(statement))>=3
               AND length(btrim(confidence_basis))>=3)::int AS hypotheses,
           (SELECT count(*) FROM evidence
             WHERE investigation_id=$1 AND length(btrim(summary))>=3
               AND length(btrim(source))>=3)::int AS evidence`,
        [investigationId]
      );
      const missing: string[] = [];
      if (counts.rows[0].hypotheses < 1) missing.push("hypothesis");
      if (counts.rows[0].evidence < 1) missing.push("evidence");
      if (missing.length > 0) {
        await client.query("ROLLBACK");
        res.status(422).json({ error: "publication_requirements_unmet", missing });
        return;
      }
      const result = await client.query(
        `UPDATE investigations SET status='published',conclusion=$1,published_at=now(),
         version=version+1 WHERE id=$2 AND status<>'published' RETURNING *`,
        [conclusion, investigationId]
      );
      await client.query("COMMIT");
      res.json({ investigation: result.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
}
