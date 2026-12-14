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
 *                           account-scoped object (see ACCOUNT_SCOPED_OBJECTS)
 *                           is refused unless every record belongs to one of
 *                           these accounts, before and after the write.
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
// The object allowlist cannot tell one Opportunity from another, so
// Opportunity:update would reach every opportunity the user can edit,
// including other people's. SFDC_ACCOUNT_SCOPE narrows writes on the objects
// below to records whose account is in an explicit list.
//
// Objects not listed here are not scoped by account. Add an entry to scope one.

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const ACCOUNT_KEY_PREFIX = '001';

interface AccountScopedObject {
  /** Canonical API name, used in the SOQL query so caller input never reaches it. */
  sobject: string;
  /** Lookup field holding the account id. */
  accountField: string;
  /** Relationship name that could set the account by external id instead. */
  accountRelationship: string;
}

export const ACCOUNT_SCOPED_OBJECTS: Readonly<Record<string, AccountScopedObject>> = {
  opportunity: { sobject: 'Opportunity', accountField: 'AccountId', accountRelationship: 'Account' },
};

function idKey(id: string): string {
  return id.slice(0, 15);
}

function parseAccountScope(raw: string | undefined): Set<string> | null {
  const entries = (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (entries.length === 0) return null;
  const scope = new Set<string>();
  for (const id of entries) {
    if (!SALESFORCE_ID.test(id) || !id.startsWith(ACCOUNT_KEY_PREFIX)) {
      throw new WriteBlockedError(
        `Invalid SFDC_ACCOUNT_SCOPE entry "${id}". Expected a 15- or 18-character Account id starting with ${ACCOUNT_KEY_PREFIX}.`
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

/**
 * Refuses DML on an account-scoped object unless every record stays within
 * SFDC_ACCOUNT_SCOPE. Checks the account in the payload (where the write would
 * put the record) and, for update and delete, the account the record is in now.
 * All records are checked before any is written, so a call is refused whole.
 */
export async function assertRecordScope(
  conn: any,
  objectName: string,
  operation: string,
  records: unknown
): Promise<void> {
  const scope = parseAccountScope(process.env.SFDC_ACCOUNT_SCOPE);
  if (!scope) return;

  const scoped = ACCOUNT_SCOPED_OBJECTS[(objectName ?? '').trim().toLowerCase()];
  if (!scoped) return;

  const op = (operation ?? '').trim().toLowerCase();
  const { sobject, accountField, accountRelationship } = scoped;
  const inScope = (id: unknown) => typeof id === 'string' && SALESFORCE_ID.test(id) && scope.has(idKey(id));
  const allowed = [...scope].join(', ');

  if (op === 'upsert') {
    throw new WriteBlockedError(
      `Write blocked: upsert on ${sobject} is refused while SFDC_ACCOUNT_SCOPE is set, because the record ` +
      'it would change cannot be checked before the write. Use insert or update.'
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new WriteBlockedError(`Write blocked: ${op} on ${sobject} needs at least one record.`);
  }

  // 1. Where the payload would put each record.
  records.forEach((raw, i) => {
    const n = i + 1;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new WriteBlockedError(`Write blocked: record ${n} for ${sobject} is not an object.`);
    }
    const record = raw as Record<string, unknown>;

    if (keysNamed(record, accountRelationship).length > 0) {
      throw new WriteBlockedError(
        `Write blocked: record ${n} sets ${sobject}.${accountRelationship} by relationship. ` +
        `Set ${accountField} directly so the account can be checked.`
      );
    }

    const accountKeys = keysNamed(record, accountField);
    if (accountKeys.length > 1) {
      throw new WriteBlockedError(
        `Write blocked: record ${n} names ${accountField} more than once (${accountKeys.join(', ')}).`
      );
    }

    if (op === 'insert') {
      if (accountKeys.length === 0 || !inScope(record[accountKeys[0]])) {
        throw new WriteBlockedError(
          `Write blocked: record ${n} would create a ${sobject} on account ` +
          `${accountKeys.length ? String(record[accountKeys[0]]) : '(none)'}, which is outside SFDC_ACCOUNT_SCOPE. ` +
          `Allowed accounts: ${allowed}.`
        );
      }
    } else if (accountKeys.length === 1 && !inScope(record[accountKeys[0]])) {
      throw new WriteBlockedError(
        `Write blocked: record ${n} would move a ${sobject} to account ${String(record[accountKeys[0]])}, ` +
        `which is outside SFDC_ACCOUNT_SCOPE. Allowed accounts: ${allowed}.`
      );
    }
  });

  if (op !== 'update' && op !== 'delete') return;

  // 2. Where each existing record is now.
  const ids = records.map((raw, i) => {
    const id = (raw as Record<string, unknown>).Id;
    if (typeof id !== 'string' || !SALESFORCE_ID.test(id)) {
      throw new WriteBlockedError(`Write blocked: record ${i + 1} for ${op} has no valid Id.`);
    }
    return id;
  });

  const soql =
    `SELECT Id, ${accountField} FROM ${sobject} WHERE Id IN (${ids.map(id => `'${id}'`).join(',')})`;

  let found: Map<string, unknown>;
  try {
    const result = await conn.query(soql);
    found = new Map(
      (result?.records ?? []).map((r: Record<string, unknown>) => [idKey(String(r.Id)), r[accountField]])
    );
  } catch (error) {
    throw new WriteBlockedError(
      `Write blocked: could not read the current account of the ${sobject} records, ` +
      `so SFDC_ACCOUNT_SCOPE cannot be checked. Cause: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  for (const id of ids) {
    if (!found.has(idKey(id))) {
      throw new WriteBlockedError(`Write blocked: ${sobject} ${id} was not found or is not visible.`);
    }
    const current = found.get(idKey(id));
    if (!inScope(current)) {
      throw new WriteBlockedError(
        `Write blocked: ${sobject} ${id} belongs to account ${String(current ?? '(none)')}, ` +
        `which is outside SFDC_ACCOUNT_SCOPE. Allowed accounts: ${allowed}.`
      );
    }
  }
}
