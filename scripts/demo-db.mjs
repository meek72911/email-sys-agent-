// Disposable local demo only. Auth and PostgREST are simulated; queries run
// under the authenticated role against Relay's migrations and RLS policies.
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFile, readdir } from 'node:fs/promises';

const draft = 'Hi Mira, we’ll check both charges before confirming any refund. Please share the two transaction dates.';

// The existing RPC changes the case status. Materialize a separate ticket
// in that same transaction. Replaying a succeeded RPC skips the update,
// so neither a second ticket nor another audit event can be produced.
const demoSchema = `
  -- Two tabs must not leave a second approved action stranded after execution.
  create unique index demo_one_pending_change on crm_actions(case_id)
    where state in ('needs_approval','approved');

  create table demo_tickets (
    id uuid primary key default gen_random_uuid(),
    case_id uuid unique not null references cases(id) on delete cascade,
    action_id uuid not null references crm_actions(id) on delete cascade,
    status text not null
  );
  alter table demo_tickets enable row level security;
  grant select on demo_tickets to authenticated;
  create policy visible_case on demo_tickets for select to authenticated using (
    exists (select 1 from cases where cases.id = demo_tickets.case_id)
  );

  create function demo_record_ticket() returns trigger language plpgsql set search_path = '' as $$
  begin
    if not exists (
      select 1 from public.cases c where c.id = new.case_id
      and public.relay_get_approved_draft(c.id,c.draft) is not null
    ) then raise exception 'Approve the current draft before executing'; end if;

    insert into public.demo_tickets(case_id,action_id,status)
      values (new.case_id,new.id,new.to_status) on conflict (case_id) do nothing;
    if found then
      insert into public.audit_events(org_id,case_id,actor_id,event_type,action_id)
        values (new.org_id,new.case_id,auth.uid(),'sandbox_ticket_created',new.id);
    else
      update public.demo_tickets set status = new.to_status, action_id = new.id
        where case_id = new.case_id;
    end if;
    return new;
  end $$;
  create trigger demo_record_ticket after update of state on crm_actions
    for each row when (new.state = 'succeeded' and old.state <> 'succeeded')
    execute function demo_record_ticket();
`;

// Only expose the queries used by the local UI. No SQL fragments come
// from the request, including table names, columns or RPC arguments.
const reads = {
  cases: `select c.id,c.customer,c.subject,c.message,c.created_at,c.ticket_status,
           c.draft,c.draft_review_state,c.draft_review_revision,c.source_kind,c.expires_at,
           json_build_object('knowledge_revision',o.knowledge_revision) organizations,
           to_json(t) demo_ticket, to_json(k) demo_source
         from cases c join organizations o on c.org_id=o.id
         left join demo_tickets t on t.case_id=c.id
         left join (select id,org_id,document_id,title,section,content,version from knowledge_documents) k
           on k.id=$1 and c.id=$2 and c.draft=$3 and k.org_id=c.org_id`,
  memberships: 'select org_id,user_id,role from memberships',
  demo_tickets: 'select * from demo_tickets',
  crm_actions: 'select id,case_id,from_status,to_status,state,created_at from crm_actions',
  audit_events: 'select id,case_id,actor_id,event_type,action_id,created_at from audit_events',
  knowledge_audit_events: 'select id,document_id,actor_id,event_type,version,created_at from knowledge_audit_events',
  workspace_audit_events: 'select id,actor_id,event_type,source_kind,created_at from workspace_audit_events',
  action_jobs: 'select id,case_id,action_id,state,created_at,finished_at,failure_code from action_jobs',
  external_dispatches: 'select id,case_id,state,sync_state,created_at,updated_at from external_dispatches',
  knowledge_documents: 'select id,document_id,title,section,content,version from knowledge_documents',
};

const procedures = {
  create_relay_workspace: [],
  relay_save_draft: ['p_case', 'p_draft'],
  relay_review_draft: ['p_case', 'p_draft', 'p_decision'],
  relay_get_approved_draft: ['p_case', 'p_expected'],
  relay_propose_status: ['p_case', 'p_status'],
  relay_approve_status: ['p_action', 'p_from', 'p_to'],
  relay_reject_status: ['p_action', 'p_from', 'p_to'],
  relay_execute_status: ['p_action'],
  relay_search_knowledge: ['p_query'],
  relay_search_cases: ['p_query', 'p_offset'],
  relay_create_manual_case: ['p_customer', 'p_subject', 'p_message'],
};

export async function createDemoDb(userId) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
    $$;
    grant usage on schema auth to anon,authenticated;
    grant execute on function auth.uid() to anon,authenticated;
  `);
  const dir = new URL('../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file, dir), 'utf8'));
  }
  await db.exec(demoSchema);
  await db.query('insert into auth.users values ($1)', [userId]);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [userId]);
  await db.exec('set role authenticated; select create_relay_workspace()');
  await db.query('select relay_add_knowledge($1,$2)', ['Duplicate charges', JSON.stringify([{
    section: 'Billing', content: 'Check both charges before confirming a refund. Ask for the two transaction dates.'
  }])]);

  // Match the shared synthetic demo: only an operator session reaches the UI.
  await db.exec('reset role');
  await db.query("update memberships set role='operator' where user_id=$1", [userId]);
  const { rows: [seed] } = await db.query(`
    update cases set customer='Mira Chen', subject='Duplicate charge',
      message='My subscription was charged twice. Can you check it?', created_at=clock_timestamp()
    where source_key='fixture-001' returning id
  `);
  await db.exec('set role authenticated');
  const { rows: [source] } = await db.query("select id from knowledge_documents where title='Duplicate charges'");
  await rpc('relay_save_draft', { p_case: seed.id, p_draft: draft });

  async function get(table, params = new URLSearchParams()) {
    if (!Object.hasOwn(reads, table)) throw Error('Unsupported demo table');
    const values = table === 'cases' ? [source.id, seed.id, draft] : [];
    let sql = `select * from (${reads[table]}) items where true`;
    for (const key of ['id', 'case_id', 'user_id', 'org_id']) {
      const filter = params.get(key);
      if (!filter) continue;
      if (!filter.startsWith('eq.')) throw Error('Unsupported demo filter');
      values.push(filter.slice(3));
      sql += ` and ${key}=$${values.length}`;
    }
    if (table === 'cases' || params.get('order') === 'created_at.desc') sql += ' order by created_at desc,id desc';
    if (table === 'knowledge_documents' && params.get('order') === 'title.asc') sql += ' order by title';
    values.push(Math.min(Number(params.get('limit') ?? 500), 500));
    return (await db.query(sql + ` limit $${values.length}`, values)).rows;
  }

  async function rpc(name, input = {}) {
    if (!Object.hasOwn(procedures, name)) throw Error('Unsupported demo procedure');
    const values = procedures[name].map(key => input[key]);
    const args = values.map((_, i) => '$' + (i + 1)).join(',');
    const query = `${name}(${args})`;
    if (name.startsWith('relay_search_')) return (await db.query('select * from ' + query, values)).rows;
    return (await db.query('select ' + query + ' as result', values)).rows[0].result;
  }

  return { db, get, rpc };
}
