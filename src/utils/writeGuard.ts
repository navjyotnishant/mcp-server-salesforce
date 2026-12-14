/**
 * Write guard.
 *
 * This server's write surface is one generic tool (salesforce_dml_records) plus
 * several admin tools. The generic tool takes objectName and operation as
 * arguments, so enabling it at the MCP layer enables every object and every
 * operation. The admin tools are worse: salesforce_execute_anonymous runs
 * arbitrary Apex, which can perform DML on any object and therefore routes
 * around any object-level allowlist.
 *
 * This module gates both, and pins the connection to an expected org so a
 * change of Salesforce CLI default org cannot silently retarget writes.
 *
 * Fails closed: with no configuration, no write is permitted.
 *
 * Environment:
 *   SFDC_ALLOWED_WRITES     e.g. "Task:insert" or "Task:insert,Task:upsert"
 *                           Unset or empty: all DML is refused.
 *   SFDC_ALLOW_ADMIN_WRITES "true" to permit schema/Apex/anonymous-Apex tools.
 *                           Unset: those tools are refused and unlisted.
 *   SFDC_EXPECTED_ORG_ID    15- or 18-character org id. When set, every write
 *                           is refused unless the live connection reports it.
 *   SFDC_ACCOUNT_SCOPE      Comma-separated Account ids. When set, DML on an
 *                           account-scoped object (Opportunity, Task; see
 *                           ACCOUNT_SCOPED_OBJECTS) is refused unless every
 *                           record is tied to one of these accounts, before
 *                           and after the write.
 *                           Unset: no record-level scoping.
 */

export type DmlOp = 'insert' | 'update' | 'delete' | 'upsert';

const DML_OPS: readonly DmlOp[] = ['insert', 'update', 'delete', 'upsert'];

/** Tools that change schema or run arbitrary code. Each can bypass an object allowlist. */
export const ADMIN_WRITE_TOOLS: readonly string[] = [
  'salesforce_manage_object',
  'salesforce_manage_field',
  'salesforce_manage_field_permissions',
  'salesforce_write_apex',
  'salesforce_write_apex_trigger',
  'salesforce_execute_anonymous',
];

export class WriteBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WriteBlockedError';
  }
}

function parseAllowlist(raw: string | undefined): Map<string, Set<DmlOp>> {
  const allow = new Map<string, Set<DmlOp>>();
  for (const entry of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const parts = entry.split(':');
    if (parts.length !== 2) {
      throw new WriteBlockedError(
        `Invalid SFDC_ALLOWED_WRITES entry "${entry}". Expected "Object:operation", e.g. "Task:insert".`
      );
    }
    const object = parts[0].trim();
    const op = parts[1].trim().toLowerCase();
    if (!object) {
      throw new WriteBlockedError(`Invalid SFDC_ALLOWED_WRITES entry "${entry}": empty object name.`);
    }
    if (!(DML_OPS as readonly string[]).includes(op)) {
      throw new WriteBlockedError(
        `Invalid SFDC_ALLOWED_WRITES entry "${entry}": unknown operation "${parts[1].trim()}". ` +
        `Expected one of ${DML_OPS.join(', ')}.`
      );
    }
    // Salesforce API names are case-insensitive; normalise so mom__c matches MOM__c.
    const key = object.toLowerCase();
    if (!allow.has(key)) allow.set(key, new Set<DmlOp>());
    allow.get(key)!.add(op as DmlOp);
  }
  return allow;
}

function describeAllowlist(allow: Map<string, Set<DmlOp>>): string {
  return [...allow.entries()]
    .map(([object, ops]) => `${object}:${[...ops].sort().join('|')}`)
    .sort()
    .join(', ');
}

export function adminWritesEnabled(): boolean {
  return (process.env.SFDC_ALLOW_ADMIN_WRITES ?? '').trim().toLowerCase() === 'true';
}

/**
 * Refuses an admin write tool unless SFDC_ALLOW_ADMIN_WRITES is exactly "true".
 */
export function assertAdminWriteAllowed(toolName: string): void {
  if (!adminWritesEnabled()) {
    throw new WriteBlockedError(
      `Write blocked: ${toolName} is disabled. It can change schema or run arbitrary Apex, ` +
      `which bypasses SFDC_ALLOWED_WRITES. Set SFDC_ALLOW_ADMIN_WRITES=true to enable it.`
    );
  }
}

/**
 * Refuses a DML operation unless SFDC_ALLOWED_WRITES names that exact object and operation.
 */
export function assertDmlAllowed(objectName: string, operation: string): void {
  const allow = parseAllowlist(process.env.SFDC_ALLOWED_WRITES);
  if (allow.size === 0) {
    throw new WriteBlockedError(
      'Write blocked: SFDC_ALLOWED_WRITES is not set, so all DML is refused. ' +
      'Set it to the objects and operations this server may write, e.g. "Task:insert".'
    );
  }
  const ops = allow.get((objectName ?? '').trim().toLowerCase());
  const op = (operation ?? '').trim().toLowerCase();
  if (!ops || !ops.has(op as DmlOp)) {
    throw new WriteBlockedError(
      `Write blocked: ${operation} on ${objectName} is not permitted. ` +
      `Allowed: ${describeAllowlist(allow)}.`
    );
  }
}

let verifiedOrgId: string | null = null;

/**
 * Pins writes to one org.
 *
 * The Salesforce_CLI connection type resolves whichever org the CLI currently
 * treats as default, so the org behind this server can change without any
 * change to its configuration. When SFDC_EXPECTED_ORG_ID is set, this refuses
 * every write against any other org. Compares on the 15-character prefix, since
 * Salesforce returns both 15- and 18-character forms of the same id.
 */
export async function assertExpectedOrg(conn: any): Promise<void> {
  const expected = (process.env.SFDC_EXPECTED_ORG_ID ?? '').trim();
  if (!expected) return;

  if (verifiedOrgId && verifiedOrgId.slice(0, 15) === expected.slice(0, 15)) return;

  let actual: string;
  try {
    const identity = await conn.identity();
    actual = identity?.organization_id ?? '';
  } catch (error) {
    throw new WriteBlockedError(
      'Write blocked: could not confirm which Salesforce org this connection is for, ' +
      `so the SFDC_EXPECTED_ORG_ID check cannot pass. Cause: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!actual) {
    throw new WriteBlockedError(
      'Write blocked: the Salesforce identity response carried no organization_id, ' +
      'so the SFDC_EXPECTED_ORG_ID check cannot pass.'
    );
  }

  if (actual.slice(0, 15) !== expected.slice(0, 15)) {
    throw new WriteBlockedError(
      `Write blocked: connected to org ${actual}, but SFDC_EXPECTED_ORG_ID is ${expected}. ` +
      'Writes are refused. If the Salesforce CLI default org changed, set it back before retrying.'
    );
  }

  verifiedOrgId = actual;
}

/** Test seam: forget the cached org check. */
export function resetOrgVerification(): void {
  verifiedOrgId = null;
}

// --- Record-level account scope --------------------------------------------
//
// The object allowlist cannot tell one record from another, so
// Opportunity:update or Task:update would reach every record the user can
// edit, including other people's. SFDC_ACCOUNT_SCOPE narrows writes on the
// objects in ACCOUNT_SCOPED_OBJECTS to records tied to an explicit account list.
//
// - Opportunity: its AccountId.
// - Task: the account behind WhatId (an Account, or an Opportunity's account)
//   and behind WhoId (a Contact's account). Salesforce's derived Task.AccountId
//   is used for the record's current account on update and delete.
//
// Every object name in a SOQL query comes from this file, never from caller
// input, and every id is validated before it reaches a query.

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const PREFIX = { account: '001', contact: '003', opportunity: '006' } as const;

/** Objects whose writes SFDC_ACCOUNT_SCOPE restricts. Others are not scoped. */
export const ACCOUNT_SCOPED_OBJECTS: readonly string[] = ['Opportunity', 'Task'];

type QueryObject = 'Opportunity' | 'Contact' | 'Task';

function idKey(id: string): string {
  return id.slice(0, 15);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && SALESFORCE_ID.test(value);
}

function parseAccountScope(raw: string | undefined): Set<string> | null {
  const entries = (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (entries.length === 0) return null;
  const scope = new Set<string>();
  for (const id of entries) {
    if (!isId(id) || !id.startsWith(PREFIX.account)) {
      throw new WriteBlockedError(
        `Invalid SFDC_ACCOUNT_SCOPE entry "${id}". Expected a 15- or 18-character Account id starting with ${PREFIX.account}.`
      );
    }
    scope.add(idKey(id));
  }
  return scope;
}

/** Keys in the record that name the given field, compared case-insensitively. */
function keysNamed(record: Record<string, unknown>, field: string): string[] {
  const want = field.toLowerCase();
  return Object.keys(record).filter(k => k.toLowerCase() === want);
}

/** The single key naming `field`, or undefined. Refuses when it is named twice. */
function singleKey(record: Record<string, unknown>, field: string, n: number, sobject: string): string | undefined {
  const keys = keysNamed(record, field);
  if (keys.length > 1) {
    throw new WriteBlockedError(
      `Write blocked: record ${n} for ${sobject} names ${field} more than once (${keys.join(', ')}).`
    );
  }
  return keys[0];
}

function refuseKeys(record: Record<string, unknown>, fields: string[], n: number, sobject: string, why: string): void {
  for (const field of fields) {
    if (keysNamed(record, field).length > 0) {
      throw new WriteBlockedError(`Write blocked: record ${n} sets ${sobject}.${field}. ${why}`);
    }
  }
}

/** Reads AccountId for the given ids of one object. Missing ids are absent from the map. */
async function accountsOf(conn: any, sobject: QueryObject, ids: string[]): Promise<Map<string, unknown>> {
  if (ids.length === 0) return new Map();
  for (const id of ids) {
    if (!isId(id)) throw new WriteBlockedError(`Write blocked: "${id}" is not a valid Salesforce id.`);
  }
  const unique = [...new Set(ids)];
  const soql = `SELECT Id, AccountId FROM ${sobject} WHERE Id IN (${unique.map(id => `'${id}'`).join(',')})`;
  try {
    const result = await conn.query(soql);
    return new Map(
      (result?.records ?? []).map((r: Record<string, unknown>) => [idKey(String(r.Id)), r.AccountId])
    );
  } catch (error) {
    throw new WriteBlockedError(
      `Write blocked: could not read the account behind the ${sobject} records, so SFDC_ACCOUNT_SCOPE ` +
      `cannot be checked. Cause: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

class Scope {
  constructor(readonly ids: Set<string>) {}

  has(id: unknown): boolean {
    return isId(id) && this.ids.has(idKey(id));
  }

  get allowed(): string {
    return [...this.ids].join(', ');
  }

  /** `what` ends with "account"; the account id follows it. */
  refuse(what: string, account: unknown): never {
    throw new WriteBlockedError(
      `Write blocked: ${what} ${String(account ?? '(none)')}, which is outside ` +
      `SFDC_ACCOUNT_SCOPE. Allowed accounts: ${this.allowed}.`
    );
  }
}

/**
 * Refuses DML on an account-scoped object unless every record stays within
 * SFDC_ACCOUNT_SCOPE: both where the payload would put it and, for update and
 * delete, where it is now. All records are checked before any is written, so a
 * call is refused whole.
 */
export async function assertRecordScope(
  conn: any,
  objectName: string,
  operation: string,
  records: unknown
): Promise<void> {
  const ids = parseAccountScope(process.env.SFDC_ACCOUNT_SCOPE);
  if (!ids) return;

  const sobject = ACCOUNT_SCOPED_OBJECTS.find(o => o.toLowerCase() === (objectName ?? '').trim().toLowerCase());
  if (!sobject) return;

  const op = (operation ?? '').trim().toLowerCase();
  const scope = new Scope(ids);

  if (op === 'upsert') {
    throw new WriteBlockedError(
      `Write blocked: upsert on ${sobject} is refused while SFDC_ACCOUNT_SCOPE is set, because the record ` +
      'it would change cannot be checked before the write. Use insert or update.'
    );
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new WriteBlockedError(`Write blocked: ${op} on ${sobject} needs at least one record.`);
  }
  const recs = records.map((raw, i) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new WriteBlockedError(`Write blocked: record ${i + 1} for ${sobject} is not an object.`);
    }
    return raw as Record<string, unknown>;
  });

  if (sobject === 'Opportunity') {
    await scopeOpportunity(conn, scope, op, recs);
  } else {
    await scopeTask(conn, scope, op, recs);
  }
}

/** Ids of existing records for update and delete. */
function existingIds(recs: Record<string, unknown>[], op: string): string[] {
  return recs.map((r, i) => {
    if (!isId(r.Id)) throw new WriteBlockedError(`Write blocked: record ${i + 1} for ${op} has no valid Id.`);
    return r.Id;
  });
}

/** Refuses any record whose current account is missing or outside scope. */
async function assertCurrentInScope(
  conn: any, scope: Scope, sobject: QueryObject, ids: string[]
): Promise<void> {
  const current = await accountsOf(conn, sobject, ids);
  for (const id of ids) {
    if (!current.has(idKey(id))) {
      throw new WriteBlockedError(`Write blocked: ${sobject} ${id} was not found or is not visible.`);
    }
    const account = current.get(idKey(id));
    if (!scope.has(account)) scope.refuse(`${sobject} ${id} belongs to account`, account);
  }
}

async function scopeOpportunity(conn: any, scope: Scope, op: string, recs: Record<string, unknown>[]): Promise<void> {
  recs.forEach((r, i) => {
    const n = i + 1;
    refuseKeys(r, ['Account'], n, 'Opportunity', 'Set AccountId directly so the account can be checked.');
    const key = singleKey(r, 'AccountId', n, 'Opportunity');
    if (op === 'insert') {
      if (!key || !scope.has(r[key])) {
        scope.refuse(`record ${n} would create an Opportunity on account`, key ? r[key] : undefined);
      }
    } else if (key && !scope.has(r[key])) {
      scope.refuse(`record ${n} would move an Opportunity to account`, r[key]);
    }
  });

  if (op === 'update' || op === 'delete') {
    await assertCurrentInScope(conn, scope, 'Opportunity', existingIds(recs, op));
  }
}

interface TaskLink { n: number; field: 'WhatId' | 'WhoId'; id: string; }

async function scopeTask(conn: any, scope: Scope, op: string, recs: Record<string, unknown>[]): Promise<void> {
  const accountLinks: TaskLink[] = [];
  const opportunityLinks: TaskLink[] = [];
  const contactLinks: TaskLink[] = [];

  // 1. Shape of each payload: which records it links to. No queries yet.
  recs.forEach((r, i) => {
    const n = i + 1;
    refuseKeys(r, ['What', 'Who', 'Account'], n, 'Task', 'Set WhatId or WhoId directly so the account can be checked.');
    refuseKeys(r, ['AccountId'], n, 'Task', 'Salesforce derives it from WhatId and WhoId; set those instead.');

    let linked = 0;
    for (const field of ['WhatId', 'WhoId'] as const) {
      const key = singleKey(r, field, n, 'Task');
      if (!key) continue;
      const value = r[key];
      if (value === null || value === undefined || value === '') {
        if (op === 'insert') continue;
        throw new WriteBlockedError(
          `Write blocked: record ${n} would clear Task.${field}, which could leave it outside SFDC_ACCOUNT_SCOPE.`
        );
      }
      if (!isId(value)) {
        throw new WriteBlockedError(`Write blocked: record ${n} has an invalid Task.${field} "${String(value)}".`);
      }
      const link: TaskLink = { n, field, id: value };
      if (field === 'WhatId' && value.startsWith(PREFIX.account)) {
        if (!scope.has(value)) scope.refuse(`record ${n} would link a Task to account`, value);
        accountLinks.push(link);
      } else if (field === 'WhatId' && value.startsWith(PREFIX.opportunity)) {
        opportunityLinks.push(link);
      } else if (field === 'WhoId' && value.startsWith(PREFIX.contact)) {
        contactLinks.push(link);
      } else {
        throw new WriteBlockedError(
          `Write blocked: record ${n} links Task.${field} to ${value}, a record type that SFDC_ACCOUNT_SCOPE ` +
          `cannot check. Allowed: WhatId to an Account or Opportunity, WhoId to a Contact.`
        );
      }
      linked++;
    }

    if (op === 'insert' && linked === 0) {
      throw new WriteBlockedError(
        `Write blocked: record ${n} would create a Task with no WhatId or WhoId, so it is tied to no account ` +
        'in SFDC_ACCOUNT_SCOPE.'
      );
    }
  });

  // 2. Resolve opportunity and contact links to their accounts.
  for (const [sobject, links] of [['Opportunity', opportunityLinks], ['Contact', contactLinks]] as const) {
    if (links.length === 0) continue;
    const accounts = await accountsOf(conn, sobject, links.map(l => l.id));
    for (const link of links) {
      if (!accounts.has(idKey(link.id))) {
        throw new WriteBlockedError(
          `Write blocked: record ${link.n} links Task.${link.field} to ${sobject} ${link.id}, which was not found or is not visible.`
        );
      }
      const account = accounts.get(idKey(link.id));
      if (!scope.has(account)) {
        scope.refuse(`record ${link.n} links Task.${link.field} to ${sobject} ${link.id}, which belongs to account`, account);
      }
    }
  }

  // 3. Where each existing Task is now.
  if (op === 'update' || op === 'delete') {
    await assertCurrentInScope(conn, scope, 'Task', existingIds(recs, op));
  }
}
