import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDemoDb } from './demo-db.mjs';

const { db, get, rpc } = await createDemoDb(randomUUID());
try {
  const [membership] = await get('memberships');
  assert.equal(membership.role, 'operator');
  assert.equal(await rpc('create_relay_workspace'), membership.org_id);
  const cases = await get('cases');
  assert.equal(cases.length, 50);
  const [sample] = cases;
  assert.equal(sample.subject, 'Duplicate charge');
  assert.equal(sample.demo_ticket, null);
  const sources = await rpc('relay_search_knowledge', { p_query: 'charges' });
  assert.ok(sources.some(row => row.id === sample.demo_source.id && row.version === 1));
  assert.match(sample.draft, /we’ll check both charges/);

  const byId = new URLSearchParams({ id: 'eq.' + sample.id });
  const byCase = new URLSearchParams({ case_id: 'eq.' + sample.id });
  const related = new URLSearchParams({ case_id: 'eq.' + sample.id, order: 'created_at.desc', limit: '10' });
  for (const table of ['external_dispatches', 'action_jobs', 'crm_actions']) {
    assert.deepEqual(await get(table, related), []);
  }
  const p_action = await rpc('relay_propose_status', { p_case: sample.id, p_status: 'pending' });
  const duplicate = () => rpc('relay_propose_status', { p_case: sample.id, p_status: 'resolved' });
  await assert.rejects(duplicate, /demo_one_pending_change/);
  const execute = () => rpc('relay_execute_status', { p_action });
  await assert.rejects(execute, /Approval required/);
  await rpc('relay_approve_status', { p_action, p_from: 'open', p_to: 'pending' });
  await assert.rejects(duplicate, /demo_one_pending_change/);
  await assert.rejects(execute, /Approve the current draft/);
  assert.equal((await get('demo_tickets')).length, 0);
  assert.equal((await get('crm_actions', byCase))[0].state, 'approved');
  assert.equal((await get('cases', byId))[0].ticket_status, 'open');

  await rpc('relay_review_draft', { p_case: sample.id, p_draft: sample.draft, p_decision: 'approved' });
  assert.deepEqual(await Promise.all([execute(), execute()]), ['succeeded', 'succeeded']);
  const tickets = await get('demo_tickets');
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].status, 'pending');
  assert.equal(tickets[0].action_id, p_action);
  assert.deepEqual((await get('cases', byId))[0].demo_ticket, tickets[0]);
  const events = await get('audit_events', byCase);
  for (const type of ['draft_approved', 'action_approved', 'sandbox_ticket_created', 'sandbox_ticket_updated']) {
    assert.equal(events.filter(event => event.event_type === type).length, 1, type);
  }

  const edit = '₹499 — जाँच करें 🔎';
  await rpc('relay_save_draft', { p_case: sample.id, p_draft: edit });
  const [edited] = await get('cases', byId);
  assert.equal(edited.draft, edit);
  assert.equal(edited.draft_review_state, 'unreviewed');
  assert.equal(edited.demo_source, null);
  assert.equal(await execute(), 'succeeded');
  assert.deepEqual(await get('demo_tickets'), tickets);

  // A later, separately approved change updates the same ticket. Even an
  // old retry must not undo that change or produce another creation event.
  await rpc('relay_review_draft', { p_case: sample.id, p_draft: edit, p_decision: 'approved' });
  const next = await duplicate();
  await rpc('relay_approve_status', { p_action: next, p_from: 'pending', p_to: 'resolved' });
  assert.equal(await rpc('relay_execute_status', { p_action: next }), 'succeeded');
  assert.equal(await execute(), 'succeeded');
  assert.deepEqual(await get('demo_tickets'), [{ ...tickets[0], action_id: next, status: 'resolved' }]);
  assert.equal((await get('audit_events', byCase)).filter(e => e.event_type === 'sandbox_ticket_created').length, 1);

  // Switch the simulated auth.uid on this disposable connection. The actual
  // migrated RLS policies and permission checks still run in PostgreSQL.
  const other = randomUUID();
  await db.exec('reset role');
  await db.query('insert into auth.users values ($1)', [other]);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [other]);
  await db.exec('set role authenticated');
  assert.notEqual(await rpc('create_relay_workspace'), membership.org_id);
  assert.equal((await get('cases')).length, 50);
  assert.deepEqual(await get('cases', byId), []);
  assert.deepEqual(await get('demo_tickets'), []);
  assert.deepEqual(await get('audit_events', byCase), []);
  assert.deepEqual(await get('crm_actions', byCase), []);
  assert.deepEqual(await get('knowledge_documents', new URLSearchParams({ id: 'eq.' + sample.demo_source.id })), []);
  await assert.rejects(execute, /Action unavailable/);
  await assert.rejects(() => rpc('relay_save_draft', { p_case: sample.id, p_draft: edit }), /Case unavailable/);
  console.log('Passed local PGlite demo checks for approvals, retries, audit, Unicode and isolation with simulated identities.');
} finally {
  await db.close();
}
