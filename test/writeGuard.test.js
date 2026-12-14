import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Exercises the built guard, which `npm install` produces via `prepare`.
const built = join(process.cwd(), 'dist', 'utils', 'writeGuard.js');
const skip = existsSync(built) ? false : 'dist not built; run `npm run build` first';

const ENV_KEYS = ['SFDC_ALLOWED_WRITES', 'SFDC_ALLOW_ADMIN_WRITES', 'SFDC_EXPECTED_ORG_ID', 'SFDC_ACCOUNT_SCOPE'];

// Runs fn with exactly the given guard env vars set, then restores the originals.
async function withEnv(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    const guard = await import('../dist/utils/writeGuard.js');
    guard.resetOrgVerification();
    return await fn(guard);
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function fakeConn(orgId) {
  const conn = {
    calls: 0,
    identity: async () => {
      conn.calls += 1;
      if (orgId instanceof Error) throw orgId;
      return { organization_id: orgId };
    }
  };
  return conn;
}

// --- DML allowlist ---------------------------------------------------------

test('DML is refused when SFDC_ALLOWED_WRITES is unset', { skip }, () =>
  withEnv({}, ({ assertDmlAllowed }) => {
    assert.throws(() => assertDmlAllowed('Task', 'insert'), /SFDC_ALLOWED_WRITES is not set/);
  }));

test('DML is refused when SFDC_ALLOWED_WRITES is empty', { skip }, () =>
  withEnv({ SFDC_ALLOWED_WRITES: ' ' }, ({ assertDmlAllowed }) => {
    assert.throws(() => assertDmlAllowed('Task', 'insert'), /SFDC_ALLOWED_WRITES is not set/);
  }));

test('Task:insert permits Task insert only', { skip }, () =>
  withEnv({ SFDC_ALLOWED_WRITES: 'Task:insert' }, ({ assertDmlAllowed }) => {
    assert.doesNotThrow(() => assertDmlAllowed('Task', 'insert'));
    assert.throws(() => assertDmlAllowed('Task', 'update'), /update on Task is not permitted/);
    assert.throws(() => assertDmlAllowed('Task', 'delete'), /not permitted/);
    assert.throws(() => assertDmlAllowed('Task', 'upsert'), /not permitted/);
    assert.throws(() => assertDmlAllowed('Account', 'insert'), /insert on Account is not permitted/);
    assert.throws(() => assertDmlAllowed('Opportunity', 'insert'), /not permitted/);
  }));

test('object and operation matching is case-insensitive', { skip }, () =>
  withEnv({ SFDC_ALLOWED_WRITES: 'MOM__c:Insert' }, ({ assertDmlAllowed }) => {
    assert.doesNotThrow(() => assertDmlAllowed('mom__c', 'insert'));
    assert.doesNotThrow(() => assertDmlAllowed('MOM__C', 'INSERT'));
  }));

test('several entries combine', { skip }, () =>
  withEnv({ SFDC_ALLOWED_WRITES: 'Task:insert, Task:upsert ,Event:insert' }, ({ assertDmlAllowed }) => {
    assert.doesNotThrow(() => assertDmlAllowed('Task', 'insert'));
    assert.doesNotThrow(() => assertDmlAllowed('Task', 'upsert'));
    assert.doesNotThrow(() => assertDmlAllowed('Event', 'insert'));
    assert.throws(() => assertDmlAllowed('Event', 'update'), /not permitted/);
  }));

test('malformed SFDC_ALLOWED_WRITES entries refuse every write', { skip }, async () => {
  for (const bad of ['Task', 'Task:merge', ':insert', 'Task:insert:extra']) {
    await withEnv({ SFDC_ALLOWED_WRITES: bad }, ({ assertDmlAllowed }) => {
      assert.throws(() => assertDmlAllowed('Task', 'insert'), /Invalid SFDC_ALLOWED_WRITES entry/, bad);
    });
  }
});

// --- Admin tools -----------------------------------------------------------

test('admin write tools are refused unless SFDC_ALLOW_ADMIN_WRITES is true', { skip }, async () => {
  for (const value of [undefined, '', 'false', '1', 'yes']) {
    const env = value === undefined ? {} : { SFDC_ALLOW_ADMIN_WRITES: value };
    await withEnv(env, ({ assertAdminWriteAllowed, adminWritesEnabled }) => {
      assert.equal(adminWritesEnabled(), false, String(value));
      assert.throws(() => assertAdminWriteAllowed('salesforce_execute_anonymous'), /is disabled/, String(value));
    });
  }
});

test('SFDC_ALLOW_ADMIN_WRITES=true enables admin write tools', { skip }, async () => {
  for (const value of ['true', 'TRUE', ' true ']) {
    await withEnv({ SFDC_ALLOW_ADMIN_WRITES: value }, ({ assertAdminWriteAllowed, adminWritesEnabled }) => {
      assert.equal(adminWritesEnabled(), true, value);
      assert.doesNotThrow(() => assertAdminWriteAllowed('salesforce_execute_anonymous'));
    });
  }
});

test('every tool that can bypass the allowlist is classed as an admin write tool', { skip }, () =>
  withEnv({}, ({ ADMIN_WRITE_TOOLS }) => {
    for (const tool of [
      'salesforce_execute_anonymous',
      'salesforce_write_apex',
      'salesforce_write_apex_trigger',
      'salesforce_manage_object',
      'salesforce_manage_field',
      'salesforce_manage_field_permissions'
    ]) {
      assert.ok(ADMIN_WRITE_TOOLS.includes(tool), tool);
    }
    assert.ok(!ADMIN_WRITE_TOOLS.includes('salesforce_dml_records'));
  }));

// --- Org pin ---------------------------------------------------------------

test('org pin is skipped when SFDC_EXPECTED_ORG_ID is unset', { skip }, () =>
  withEnv({}, async ({ assertExpectedOrg }) => {
    const conn = fakeConn('00DOTHER000000000');
    await assertExpectedOrg(conn);
    assert.equal(conn.calls, 0);
  }));

test('org pin passes when the 15-char prefix matches an 18-char id', { skip }, () =>
  withEnv({ SFDC_EXPECTED_ORG_ID: '00D5i00000DQioa' }, async ({ assertExpectedOrg }) => {
    await assertExpectedOrg(fakeConn('00D5i00000DQioaEAD'));
  }));

test('org pin refuses a different org', { skip }, () =>
  withEnv({ SFDC_EXPECTED_ORG_ID: '00D5i00000DQioaEAD' }, async ({ assertExpectedOrg }) => {
    await assert.rejects(assertExpectedOrg(fakeConn('00De10000013wq5EAA')), /connected to org 00De10000013wq5EAA/);
  }));

test('org pin refuses when identity fails or returns no org id', { skip }, async () => {
  await withEnv({ SFDC_EXPECTED_ORG_ID: '00D5i00000DQioaEAD' }, async ({ assertExpectedOrg }) => {
    await assert.rejects(assertExpectedOrg(fakeConn(new Error('session expired'))), /could not confirm/);
  });
  await withEnv({ SFDC_EXPECTED_ORG_ID: '00D5i00000DQioaEAD' }, async ({ assertExpectedOrg }) => {
    await assert.rejects(assertExpectedOrg(fakeConn('')), /no organization_id/);
  });
});

test('org pin caches a match but does not reuse it for a different expected org', { skip }, () =>
  withEnv({ SFDC_EXPECTED_ORG_ID: '00D5i00000DQioaEAD' }, async ({ assertExpectedOrg }) => {
    const conn = fakeConn('00D5i00000DQioaEAD');
    await assertExpectedOrg(conn);
    await assertExpectedOrg(conn);
    assert.equal(conn.calls, 1, 'second check should use the cache');

    process.env.SFDC_EXPECTED_ORG_ID = '00De10000013wq5EAA';
    await assert.rejects(assertExpectedOrg(conn), /connected to org 00D5i00000DQioaEAD/);
  }));

// --- Account scope ---------------------------------------------------------

const IN_A = '0015i00000vzkILAAY';   // in scope (18-char)
const IN_B = '0015i00000w091j';      // in scope (15-char form of 0015i00000w091jAAA)
const OUT = '0015i00000vzpwIAAQ';    // outside scope
const SCOPE = { SFDC_ACCOUNT_SCOPE: `${IN_A}, 0015i00000w091jAAA` };
const OPP_1 = '006fw00000f9CwnAAE';
const OPP_2 = '006J30000035g2yIAA';

// Fake connection. rows maps record Id -> AccountId; each query returns only
// the rows whose ids it asks for, as Salesforce would.
function scopeConn(rows = {}) {
  const conn = {
    queries: [],
    query: async (soql) => {
      conn.queries.push(soql);
      const asked = [...soql.matchAll(/'([^']+)'/g)].map(m => m[1]);
      return {
        records: Object.entries(rows)
          .filter(([Id]) => asked.includes(Id))
          .map(([Id, AccountId]) => ({ Id, AccountId }))
      };
    }
  };
  return conn;
}

test('account scope is skipped when SFDC_ACCOUNT_SCOPE is unset', { skip }, () =>
  withEnv({}, async ({ assertRecordScope }) => {
    const conn = scopeConn();
    await assertRecordScope(conn, 'Opportunity', 'insert', [{ AccountId: OUT }]);
    assert.equal(conn.queries.length, 0);
  }));

test('account scope ignores objects that are not account-scoped', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn();
    await assertRecordScope(conn, 'Event', 'update', [{ Id: '00U000000000001AAA', WhatId: OUT }]);
    assert.equal(conn.queries.length, 0);
  }));

test('invalid SFDC_ACCOUNT_SCOPE entries refuse every scoped write', { skip }, async () => {
  // An Opportunity id, a non-id, and an attempted SOQL injection.
  for (const bad of ['006fw00000f9CwnAAE', 'not-an-id', "001x' OR Id!='"]) {
    await withEnv({ SFDC_ACCOUNT_SCOPE: bad }, async ({ assertRecordScope }) => {
      await assert.rejects(
        assertRecordScope(scopeConn(), 'Opportunity', 'insert', [{ AccountId: IN_A }]),
        /Invalid SFDC_ACCOUNT_SCOPE entry/, bad
      );
    });
  }
});

test('insert is allowed into an in-scope account, by 15- or 18-char id', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assertRecordScope(scopeConn(), 'Opportunity', 'insert', [{ Name: 'a', AccountId: IN_A }]);
    await assertRecordScope(scopeConn(), 'opportunity', 'INSERT', [{ Name: 'b', AccountId: IN_B }]);
  }));

test('insert is refused outside scope, without an account, or by relationship', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const ins = (rec) => assertRecordScope(scopeConn(), 'Opportunity', 'insert', [rec]);
    await assert.rejects(ins({ AccountId: OUT }), /outside SFDC_ACCOUNT_SCOPE/);
    await assert.rejects(ins({ Name: 'no account' }), /account \(none\)/);
    await assert.rejects(ins({ AccountId: null }), /outside SFDC_ACCOUNT_SCOPE/);
    await assert.rejects(ins({ accountid: OUT }), /outside SFDC_ACCOUNT_SCOPE/);
    await assert.rejects(ins({ AccountId: IN_A, accountid: OUT }), /more than once/);
    await assert.rejects(ins({ AccountId: IN_A, Account: { Ext__c: 'x' } }), /sets Opportunity.Account/);
  }));

test('one bad record refuses the whole insert', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(
      assertRecordScope(scopeConn(), 'Opportunity', 'insert', [{ AccountId: IN_A }, { AccountId: OUT }]),
      /record 2 would create/
    );
  }));

test('update is allowed when every record is currently in scope', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [OPP_1]: IN_A, [OPP_2]: '0015i00000w091jAAA' });
    await assertRecordScope(conn, 'Opportunity', 'update', [{ Id: OPP_1, StageName: 'Engage' }, { Id: OPP_2 }]);
    assert.equal(conn.queries.length, 1);
    assert.equal(
      conn.queries[0],
      `SELECT Id, AccountId FROM Opportunity WHERE Id IN ('${OPP_1}','${OPP_2}')`
    );
  }));

test('update is refused for a record currently outside scope', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [OPP_1]: IN_A, [OPP_2]: OUT });
    await assert.rejects(
      assertRecordScope(conn, 'Opportunity', 'update', [{ Id: OPP_1 }, { Id: OPP_2 }]),
      new RegExp(`${OPP_2} belongs to account ${OUT}`)
    );
  }));

test('update is refused when it would move a record out of scope', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [OPP_1]: IN_A });
    await assert.rejects(
      assertRecordScope(conn, 'Opportunity', 'update', [{ Id: OPP_1, AccountId: OUT }]),
      /would move/
    );
    assert.equal(conn.queries.length, 0, 'payload check runs before the query');
  }));

test('update is refused for missing, invisible or malformed ids', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(
      assertRecordScope(scopeConn({}), 'Opportunity', 'update', [{ Id: OPP_1 }]),
      /not found or is not visible/
    );
    await assert.rejects(
      assertRecordScope(scopeConn({}), 'Opportunity', 'update', [{ Id: "x') OR Id != ('" }]),
      /no valid Id/
    );
    await assert.rejects(
      assertRecordScope(scopeConn({}), 'Opportunity', 'update', [{ StageName: 'Engage' }]),
      /no valid Id/
    );
  }));

test('update is refused when the current account cannot be read', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = { query: async () => { throw new Error('INVALID_SESSION_ID'); } };
    await assert.rejects(
      assertRecordScope(conn, 'Opportunity', 'update', [{ Id: OPP_1 }]),
      /could not read the account behind the Opportunity records/
    );
  }));

test('delete checks the current account like update', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assertRecordScope(scopeConn({ [OPP_1]: IN_A }), 'Opportunity', 'delete', [{ Id: OPP_1 }]);
    await assert.rejects(
      assertRecordScope(scopeConn({ [OPP_1]: OUT }), 'Opportunity', 'delete', [{ Id: OPP_1 }]),
      /outside SFDC_ACCOUNT_SCOPE/
    );
  }));

test('upsert on a scoped object is refused while scope is set', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(
      assertRecordScope(scopeConn(), 'Opportunity', 'upsert', [{ AccountId: IN_A }]),
      /upsert on Opportunity is refused/
    );
  }));

test('an empty record list is refused', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(assertRecordScope(scopeConn(), 'Opportunity', 'update', []), /at least one record/);
  }));

// --- Task scope ------------------------------------------------------------

const TASK_1 = '00Tfw000018T3YbEAK';
const CONTACT_IN = '0035i0000FD9360AQB';
const CONTACT_OUT = '0035i0000FD9999AQB';
const CONTACT_NO_ACCOUNT = '0035i0000FD9000AQB';
const LEAD = '00Q5i000001abcdEAA';
const CASE = '5005i000001abcdAAA';

test('Task insert linked straight to an in-scope account needs no query', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn();
    await assertRecordScope(conn, 'Task', 'insert', [{ Subject: 'a', WhatId: IN_A }]);
    await assertRecordScope(conn, 'task', 'INSERT', [{ Subject: 'b', whatid: IN_B }]);
    assert.equal(conn.queries.length, 0);
  }));

test('Task insert to an out-of-scope account is refused before any query', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn();
    await assert.rejects(
      assertRecordScope(conn, 'Task', 'insert', [{ Subject: 'a', WhatId: OUT }]),
      /would link a Task to account 0015i00000vzpwIAAQ, which is outside/
    );
    assert.equal(conn.queries.length, 0);
  }));

test('Task insert with no WhatId or WhoId is refused', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(
      assertRecordScope(scopeConn(), 'Task', 'insert', [{ Subject: 'a' }]),
      /no WhatId or WhoId/
    );
    await assert.rejects(
      assertRecordScope(scopeConn(), 'Task', 'insert', [{ Subject: 'a', WhatId: null, WhoId: '' }]),
      /no WhatId or WhoId/
    );
  }));

test('Task insert linked to an Opportunity is checked through its account', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [OPP_1]: IN_A, [OPP_2]: OUT });
    await assertRecordScope(conn, 'Task', 'insert', [{ WhatId: OPP_1 }]);
    assert.equal(conn.queries[0], `SELECT Id, AccountId FROM Opportunity WHERE Id IN ('${OPP_1}')`);
    await assert.rejects(
      assertRecordScope(conn, 'Task', 'insert', [{ WhatId: OPP_2 }]),
      /links Task.WhatId to Opportunity .* which belongs to account 0015i00000vzpwIAAQ/
    );
    await assert.rejects(
      assertRecordScope(scopeConn({}), 'Task', 'insert', [{ WhatId: OPP_1 }]),
      /not found or is not visible/
    );
  }));

test('Task insert linked to a Contact is checked through its account', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [CONTACT_IN]: IN_A, [CONTACT_OUT]: OUT, [CONTACT_NO_ACCOUNT]: null });
    await assertRecordScope(conn, 'Task', 'insert', [{ WhoId: CONTACT_IN }]);
    assert.equal(conn.queries[0], `SELECT Id, AccountId FROM Contact WHERE Id IN ('${CONTACT_IN}')`);
    await assert.rejects(assertRecordScope(conn, 'Task', 'insert', [{ WhoId: CONTACT_OUT }]), /outside/);
    await assert.rejects(
      assertRecordScope(conn, 'Task', 'insert', [{ WhoId: CONTACT_NO_ACCOUNT }]),
      /belongs to account \(none\)/
    );
  }));

test('Task insert is refused if either link is out of scope', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [CONTACT_OUT]: OUT });
    await assert.rejects(
      assertRecordScope(conn, 'Task', 'insert', [{ WhatId: IN_A, WhoId: CONTACT_OUT }]),
      /Task.WhoId to Contact/
    );
  }));

test('Task links to Leads, Cases and other types are refused', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(assertRecordScope(scopeConn(), 'Task', 'insert', [{ WhoId: LEAD }]), /cannot check/);
    await assert.rejects(assertRecordScope(scopeConn(), 'Task', 'insert', [{ WhatId: CASE }]), /cannot check/);
    await assert.rejects(assertRecordScope(scopeConn(), 'Task', 'insert', [{ WhoId: IN_A }]), /cannot check/);
    await assert.rejects(assertRecordScope(scopeConn(), 'Task', 'insert', [{ WhatId: CONTACT_IN }]), /cannot check/);
    await assert.rejects(assertRecordScope(scopeConn(), 'Task', 'insert', [{ WhatId: "x' OR Id!='" }]), /invalid Task.WhatId/);
  }));

test('Task insert refuses AccountId, relationship keys and duplicate keys', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const ins = (rec) => assertRecordScope(scopeConn(), 'Task', 'insert', [rec]);
    await assert.rejects(ins({ WhatId: IN_A, AccountId: IN_A }), /Salesforce derives it/);
    await assert.rejects(ins({ WhatId: IN_A, What: { Name: 'x' } }), /Set WhatId or WhoId directly/);
    await assert.rejects(ins({ WhatId: IN_A, Who: { Email: 'x' } }), /Set WhatId or WhoId directly/);
    await assert.rejects(ins({ WhatId: IN_A, whatid: OUT }), /more than once/);
  }));

test('Task update is allowed when the Task is currently in scope', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [TASK_1]: IN_A });
    await assertRecordScope(conn, 'Task', 'update', [{ Id: TASK_1, Status: 'To-do' }]);
    assert.deepEqual(conn.queries, [`SELECT Id, AccountId FROM Task WHERE Id IN ('${TASK_1}')`]);
  }));

test('Task update is refused when the Task is outside scope, unlinked or missing', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(
      assertRecordScope(scopeConn({ [TASK_1]: OUT }), 'Task', 'update', [{ Id: TASK_1, Status: 'To-do' }]),
      /Task 00Tfw000018T3YbEAK belongs to account 0015i00000vzpwIAAQ/
    );
    await assert.rejects(
      assertRecordScope(scopeConn({ [TASK_1]: null }), 'Task', 'update', [{ Id: TASK_1, Status: 'To-do' }]),
      /belongs to account \(none\)/
    );
    await assert.rejects(
      assertRecordScope(scopeConn({}), 'Task', 'update', [{ Id: TASK_1, Status: 'To-do' }]),
      /not found or is not visible/
    );
  }));

test('Task update cannot clear or move its links out of scope', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    const conn = scopeConn({ [TASK_1]: IN_A });
    await assert.rejects(
      assertRecordScope(conn, 'Task', 'update', [{ Id: TASK_1, WhatId: null }]),
      /would clear Task.WhatId/
    );
    await assert.rejects(
      assertRecordScope(conn, 'Task', 'update', [{ Id: TASK_1, WhatId: OUT }]),
      /would link a Task to account/
    );
    assert.equal(conn.queries.length, 0, 'payload checks run before any query');
  }));

test('Task delete checks the current account', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assertRecordScope(scopeConn({ [TASK_1]: IN_A }), 'Task', 'delete', [{ Id: TASK_1 }]);
    await assert.rejects(
      assertRecordScope(scopeConn({ [TASK_1]: OUT }), 'Task', 'delete', [{ Id: TASK_1 }]),
      /outside SFDC_ACCOUNT_SCOPE/
    );
  }));

test('Task upsert is refused while scope is set', { skip }, () =>
  withEnv(SCOPE, async ({ assertRecordScope }) => {
    await assert.rejects(
      assertRecordScope(scopeConn(), 'Task', 'upsert', [{ WhatId: IN_A }]),
      /upsert on Task is refused/
    );
  }));
