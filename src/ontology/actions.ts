/**
 * Governed Action Types: the only way agents (and people) change ontology objects.
 *
 * Every invocation goes through the same pipeline, in order:
 *   1. the action type must exist and have an executor;
 *   2. parameters are type-checked against the ActionType (unknown parameters refused, enums enforced);
 *   3. RBAC: the principal must hold a role the policy allows for that action;
 *   4. ABAC row policy: tenant-scoped actions only touch rows of the principal's own tenant (admin excepted);
 *   5. ABAC column policy: the principal may only set the parameters its roles are allowed to write;
 *   6. named preconditions declared on the ActionType are evaluated against the live store;
 *   7. the executor plans the change (object puts and links) from current state;
 *   8. dry-run returns the plan without writing; otherwise the plan is applied.
 * Every outcome (committed, dry_run, denied, invalid, precondition_failed) is appended to a hash-chained,
 * append-only audit log. UPDATE and DELETE on the log are refused by SQLite triggers, and verify()
 * recomputes the chain so any tampering with stored rows is detected.
 */
import type { Sql } from "../sql.ts";
import type { OntologyRegistry, ActionType } from "./registry.ts";
import { OntologyError, type OntologyStore, type StoredObject } from "./store.ts";
import { sha256 } from "../store.ts";

export const AUDIT_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS ontology_audit (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL,
    action_id TEXT NOT NULL, target TEXT, params TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT NOT NULL,
    prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE)`,
  `CREATE TRIGGER IF NOT EXISTS ontology_audit_no_update BEFORE UPDATE ON ontology_audit
    BEGIN SELECT RAISE(ABORT, 'ontology_audit is append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS ontology_audit_no_delete BEFORE DELETE ON ontology_audit
    BEGIN SELECT RAISE(ABORT, 'ontology_audit is append-only'); END`,
];

export const GENESIS_HASH = "0".repeat(64);

export interface Principal {
  id: string;
  roles: string[];
  /** ABAC attributes. tenant_id scopes row access for tenant-scoped actions. */
  attrs?: { tenant_id?: string; [k: string]: unknown };
}

export interface ActionPolicy {
  /** Roles allowed to invoke the action at all (RBAC). */
  roles: string[];
  /** When true, the target row's tenant must equal principal.attrs.tenant_id unless the principal is admin. */
  tenantScoped?: boolean;
  /** Column policy: parameter name -> roles allowed to set it. Parameters not listed are open to any allowed role. */
  columns?: Record<string, string[]>;
}

export const ADMIN_ROLE = "admin";

export type PlannedOp =
  | { op: "put"; typeId: string; pk: string; before: Record<string, unknown> | null; after: Record<string, unknown> }
  | { op: "link"; linkTypeId: string; sourcePk: string; targetPk: string };

export interface ActionContext {
  store: OntologyStore;
  now: () => number;
  params: Record<string, unknown>;
}

export interface ActionExecutor {
  /** Which object the action targets (for row policy and the audit `target` column). */
  target(params: Record<string, unknown>): { typeId: string; pk: string };
  /** Tenant of the target row, resolved from current state (or params for creates). */
  tenantOf(ctx: ActionContext): Promise<string | undefined>;
  /** Pure planning from current state. Must not write. */
  plan(ctx: ActionContext): Promise<PlannedOp[]>;
}

export type Precondition = (ctx: ActionContext) => Promise<string | null>;

export type ActionOutcome = "committed" | "dry_run" | "denied" | "invalid" | "precondition_failed";

export interface AuditEntry {
  seq: number;
  at: number;
  actor: string;
  actionId: string;
  target: string | null;
  params: Record<string, unknown>;
  outcome: ActionOutcome;
  detail: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface ActionResult {
  ok: boolean;
  outcome: ActionOutcome;
  actionId: string;
  target?: { typeId: string; pk: string };
  plan?: PlannedOp[];
  errors?: string[];
  audit: { seq: number; hash: string };
}

type AuditRow = { seq: number; at: number; actor: string; action_id: string; target: string | null; params: string;
  outcome: string; detail: string; prev_hash: string; hash: string };

/** Deterministic JSON (sorted keys) so the hash does not depend on property insertion order. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

const entryHash = (e: Omit<AuditEntry, "hash">) =>
  sha256(canonical({ seq: e.seq, at: e.at, actor: e.actor, actionId: e.actionId, target: e.target, params: e.params,
    outcome: e.outcome, detail: e.detail, prevHash: e.prevHash }));

const fromAuditRow = (r: AuditRow): AuditEntry => ({
  seq: r.seq, at: r.at, actor: r.actor, actionId: r.action_id, target: r.target, params: JSON.parse(r.params),
  outcome: r.outcome as ActionOutcome, detail: JSON.parse(r.detail), prevHash: r.prev_hash, hash: r.hash,
});

/** Append-only, hash-chained audit log on the Sql surface. */
export class AuditLog {
  readonly sql: Sql;
  readonly now: () => number;
  constructor(sql: Sql, now: () => number = Date.now) {
    this.sql = sql;
    this.now = now;
  }

  async init(): Promise<void> {
    await this.sql.batch(AUDIT_SCHEMA);
  }

  async head(): Promise<{ seq: number; hash: string }> {
    const r = await this.sql.get<{ seq: number; hash: string }>(`SELECT seq, hash FROM ontology_audit ORDER BY seq DESC LIMIT 1`);
    return r ?? { seq: 0, hash: GENESIS_HASH };
  }

  /**
   * Append one entry. seq is explicit (head + 1) and the PRIMARY KEY, so two concurrent writers cannot fork
   * the chain: the loser's insert fails and is retried against the new head.
   */
  async append(e: { actor: string; actionId: string; target: string | null; params: Record<string, unknown>;
    outcome: ActionOutcome; detail: Record<string, unknown> }): Promise<AuditEntry> {
    for (let attempt = 0; ; attempt++) {
      const h = await this.head();
      const base = { seq: h.seq + 1, at: this.now(), actor: e.actor, actionId: e.actionId, target: e.target,
        params: e.params, outcome: e.outcome, detail: e.detail, prevHash: h.hash };
      const hash = await entryHash(base);
      try {
        await this.sql.run(
          `INSERT INTO ontology_audit (seq, at, actor, action_id, target, params, outcome, detail, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          base.seq, base.at, base.actor, base.actionId, base.target, canonical(base.params), base.outcome,
          canonical(base.detail), base.prevHash, hash);
        return { ...base, hash };
      } catch (err) {
        if (attempt >= 3) throw err;
      }
    }
  }

  async list(opts: { actionId?: string; actor?: string; limit?: number; afterSeq?: number } = {}): Promise<AuditEntry[]> {
    const where: string[] = ["seq > ?"];
    const args: unknown[] = [opts.afterSeq ?? 0];
    if (opts.actionId) { where.push("action_id = ?"); args.push(opts.actionId); }
    if (opts.actor) { where.push("actor = ?"); args.push(opts.actor); }
    const limit = Math.min(Math.max(1, opts.limit ?? 100), 1000);
    const rows = await this.sql.all<AuditRow>(
      `SELECT * FROM ontology_audit WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ${limit}`, ...args);
    return rows.map(fromAuditRow);
  }

  /** Recompute the whole chain. Returns the first broken seq, if any. */
  async verify(): Promise<{ ok: boolean; count: number; brokenAt?: number; reason?: string }> {
    const rows = await this.sql.all<AuditRow>(`SELECT * FROM ontology_audit ORDER BY seq ASC`);
    let prev = GENESIS_HASH;
    let expectSeq = 1;
    for (const r of rows) {
      const e = fromAuditRow(r);
      if (e.seq !== expectSeq) return { ok: false, count: rows.length, brokenAt: e.seq, reason: "sequence gap" };
      if (e.prevHash !== prev) return { ok: false, count: rows.length, brokenAt: e.seq, reason: "prev_hash mismatch" };
      const { hash, ...rest } = e;
      if ((await entryHash(rest)) !== hash) return { ok: false, count: rows.length, brokenAt: e.seq, reason: "hash mismatch" };
      prev = hash;
      expectSeq++;
    }
    return { ok: true, count: rows.length };
  }
}

function checkParams(action: ActionType, params: Record<string, unknown>, enums: Record<string, string[]>): string[] {
  const errors: string[] = [];
  if (params === null || typeof params !== "object" || Array.isArray(params)) return ["params must be an object"];
  for (const k of Object.keys(params)) if (!(k in action.parameters)) errors.push(`Unknown parameter: ${k}`);
  for (const [name, def] of Object.entries(action.parameters)) {
    const v = params[name];
    if (v === undefined || v === null) {
      if (def.required) errors.push(`Missing required parameter: ${name}`);
      continue;
    }
    const ok = def.type === "array" ? Array.isArray(v)
      : def.type === "object" ? typeof v === "object" && !Array.isArray(v)
      : typeof v === def.type;
    if (!ok) { errors.push(`Parameter ${name} expected ${def.type}`); continue; }
    if (typeof v === "string" && (v.length === 0 || v.length > 200)) errors.push(`Parameter ${name} must be 1-200 characters`);
    if (typeof v === "number" && !Number.isFinite(v)) errors.push(`Parameter ${name} must be finite`);
    const allowed = enums[name];
    if (allowed && !allowed.includes(v as string)) errors.push(`Parameter ${name} must be one of ${allowed.join(", ")}`);
  }
  return errors;
}

export interface ActionDefinition {
  executor: ActionExecutor;
  policy: ActionPolicy;
  /** Allowed values for string parameters. */
  enums?: Record<string, string[]>;
}

export class ActionEngine {
  readonly registry: OntologyRegistry;
  readonly store: OntologyStore;
  readonly audit: AuditLog;
  private defs = new Map<string, ActionDefinition>();
  private preconditions = new Map<string, Precondition>();

  constructor(store: OntologyStore, audit: AuditLog) {
    this.store = store;
    this.registry = store.registry;
    this.audit = audit;
  }

  definePrecondition(name: string, check: Precondition): void {
    if (this.preconditions.has(name)) throw new OntologyError("duplicate_precondition", `Precondition ${name} already defined`);
    this.preconditions.set(name, check);
  }

  /** Bind an executor and policy to a registered ActionType. All declared preconditions must already exist. */
  bind(actionId: string, def: ActionDefinition): void {
    const action = this.registry.getActionType(actionId);
    if (!action) throw new OntologyError("unknown_action", `Unknown action type: ${actionId}`);
    if (this.defs.has(actionId)) throw new OntologyError("duplicate_action", `Action ${actionId} already bound`);
    for (const p of action.preconditions ?? []) {
      if (!this.preconditions.has(p)) throw new OntologyError("unknown_precondition", `Action ${actionId} needs undefined precondition ${p}`);
    }
    for (const col of Object.keys(def.policy.columns ?? {})) {
      if (!(col in action.parameters)) throw new OntologyError("unknown_property", `Column policy names unknown parameter ${col}`);
    }
    if (!def.policy.roles.length) throw new OntologyError("invalid_policy", `Action ${actionId} policy allows no roles`);
    this.defs.set(actionId, def);
  }

  /** Agent-facing descriptors: what each action does, its parameters, preconditions and who may call it. */
  describe(principal?: Principal) {
    return [...this.defs.entries()].map(([id, d]) => {
      const a = this.registry.getActionType(id)!;
      return {
        id, name: a.name, description: a.description ?? "", targetTypeId: a.targetTypeId,
        parameters: Object.fromEntries(Object.entries(a.parameters).map(([k, p]) =>
          [k, { ...p, ...(d.enums?.[k] ? { enum: d.enums[k] } : {}) }])),
        preconditions: a.preconditions ?? [], roles: d.policy.roles, tenantScoped: !!d.policy.tenantScoped,
        supportsDryRun: true,
        ...(principal ? { allowed: principal.roles.includes(ADMIN_ROLE) || principal.roles.some((r) => d.policy.roles.includes(r)) } : {}),
      };
    });
  }

  private async finish(principal: Principal, actionId: string, target: { typeId: string; pk: string } | undefined,
    params: Record<string, unknown>, outcome: ActionOutcome, extra: { plan?: PlannedOp[]; errors?: string[] }): Promise<ActionResult> {
    const entry = await this.audit.append({
      actor: principal.id, actionId, target: target ? `${target.typeId}:${target.pk}` : null,
      params: params && typeof params === "object" && !Array.isArray(params) ? params : {},
      outcome, detail: { ...(extra.errors ? { errors: extra.errors } : {}), ...(extra.plan ? { plan: extra.plan } : {}) },
    });
    const ok = outcome === "committed" || outcome === "dry_run";
    return { ok, outcome, actionId, ...(target ? { target } : {}), ...extra, audit: { seq: entry.seq, hash: entry.hash } };
  }

  async invoke(principal: Principal, actionId: string, params: Record<string, unknown>, opts: { dryRun?: boolean } = {}): Promise<ActionResult> {
    if (!principal || typeof principal.id !== "string" || !principal.id || !Array.isArray(principal.roles)) {
      throw new OntologyError("invalid_principal", "A principal with id and roles is required");
    }
    const action = this.registry.getActionType(actionId);
    const def = this.defs.get(actionId);
    if (!action || !def) return this.finish(principal, actionId, undefined, params, "invalid", { errors: [`Unknown action: ${actionId}`] });

    const errors = checkParams(action, params, def.enums ?? {});
    if (errors.length) return this.finish(principal, actionId, undefined, params, "invalid", { errors });

    const target = def.executor.target(params);
    const isAdmin = principal.roles.includes(ADMIN_ROLE);
    if (!isAdmin && !principal.roles.some((r) => def.policy.roles.includes(r))) {
      return this.finish(principal, actionId, target, params, "denied", { errors: [`Role not permitted for ${actionId}`] });
    }
    for (const [col, roles] of Object.entries(def.policy.columns ?? {})) {
      if (params[col] !== undefined && !isAdmin && !principal.roles.some((r) => roles.includes(r))) {
        return this.finish(principal, actionId, target, params, "denied", { errors: [`Not permitted to set ${col}`] });
      }
    }
    const ctx: ActionContext = { store: this.store, now: this.store.now, params };
    if (def.policy.tenantScoped && !isAdmin) {
      const rowTenant = await def.executor.tenantOf(ctx);
      const mine = principal.attrs?.tenant_id;
      // An unknown row tenant (e.g. missing target) is not a licence: the precondition step reports it,
      // but only to principals that could have acted on it, so deny unless the row resolves to their tenant.
      if (rowTenant !== undefined && (typeof mine !== "string" || rowTenant !== mine)) {
        return this.finish(principal, actionId, target, params, "denied", { errors: [`Row belongs to another tenant`] });
      }
      if (rowTenant === undefined && typeof mine !== "string") {
        return this.finish(principal, actionId, target, params, "denied", { errors: [`Principal has no tenant`] });
      }
    }
    const failed: string[] = [];
    for (const name of action.preconditions ?? []) {
      const why = await this.preconditions.get(name)!(ctx);
      if (why) failed.push(`${name}: ${why}`);
    }
    if (failed.length) return this.finish(principal, actionId, target, params, "precondition_failed", { errors: failed });

    const plan = await def.executor.plan(ctx);
    if (opts.dryRun) return this.finish(principal, actionId, target, params, "dry_run", { plan });

    for (const op of plan) {
      if (op.op === "put") await this.store.putObject(op.typeId, op.after);
      else await this.store.link(op.linkTypeId, op.sourcePk, op.targetPk);
    }
    return this.finish(principal, actionId, target, params, "committed", { plan });
  }
}

/** Shallow merge used by executors to build `after` from the stored row. */
export const mergeData = (o: StoredObject | undefined, patch: Record<string, unknown>) => ({ ...(o?.data ?? {}), ...patch });
