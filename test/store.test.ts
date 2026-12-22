import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Store } from '../src/store.ts';

const users = ['alpha', 'beta', 'gamma'] as const;
const [a, b, c] = users;
const pair = [a, b];

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'iris-store-'));
  const path = join(dir, 'mail.db');
  let current: Store | undefined;
  t.after(() => {
    current?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open(accounts: readonly string[] = users, multi = true, peer?: string) {
    current?.close();
    current = undefined;
    current = new Store(path, accounts, multi, peer);
    return current;
  }
  return { path, open };
}

test('registration binds a case-insensitive handle to an allowed account across restarts', t => {
  const { open } = fixture(t);
  let s = open();
  const register = (user: string, handle: string) => s.handle(user, { op: 'register', handle });
  assert.equal(s.canWatch(a), false);
  assert.equal(s.canWatch('outside'), false);
  assert.throws(() => register('outside', 'four'));
  assert.deepEqual(s.handle(a, { op: 'ping' }), { as: a, handle: null, multi: true });
  assert.deepEqual(s.handle(a, { op: 'events' }), { error: 'registration required' });
  assert.throws(() => s.handle(a, { op: 'register', account: b, handle: 'one' }));
  for (const bad of ['BETA', '', 'bad name', 'a'.repeat(33)]) {
    assert.deepEqual(register(a, bad), { error: 'invalid handle' });
  }
  assert.deepEqual(register(a, 'One'), { handle: 'One' });
  s = open();
  assert.equal(s.canWatch(a), true);
  assert.deepEqual(register(a, 'One'), { handle: 'One' });
  assert.deepEqual(register(a, 'new'), { error: 'registration conflict' });
  assert.deepEqual(register(b, 'one'), { error: 'registration conflict' });
  register(b, 'two');
  register(c, 'Three');
  assert.deepEqual(s.handle(a, { op: 'peers' }), ['Three', 'two']);
  s = open([a, c]);
  assert.deepEqual(s.handle(a, { op: 'peers' }), ['Three']);
  assert.equal(s.canWatch(b), false);
  assert.deepEqual(register(c, 'two'), { error: 'registration conflict' });
});

const msg = { id: 'same', text: 'hello' };
function registerAll(s: Store) {
  for (const [user, handle] of [[a, 'One'], [b, 'two'], [c, 'three']] as const) {
    assert.deepEqual(s.handle(user, { op: 'register', handle }), { handle });
  }
}

test('same ID from two senders stays isolated through reply, restart and ack', t => {
  const { open } = fixture(t);
  let s = open();
  registerAll(s);
  const send = { op: 'send', to: 'TWO', ...msg };
  for (const to of [undefined, 'one', 'unknown', 'two\0x']) {
    assert.deepEqual(s.handle(a, { ...send, to }), { error: 'unknown peer' });
  }
  for (const user of [a, c]) {
    assert.deepEqual(s.handle(user, send), { state: 'queued', to: 'two', id: 'same' });
  }
  assert.deepEqual(s.handle(a, send), { state: 'duplicate' });
  assert.deepEqual(s.handle(a, { ...send, to: 'three' }), { error: 'id conflict' });
  assert.deepEqual(s.handle(a, { ...send, text: 'changed' }), { error: 'id conflict' });
  assert.deepEqual(s.handle(c, { op: 'inbox' }), []);
  const status = { op: 'status', id: 'same' };
  assert.deepEqual(s.handle(b, status), { error: 'not found' });
  const request = { op: 'request', id: 'same', sender: 'one' };
  const reply = { ...request, op: 'reply', text: 'answer' };
  assert.deepEqual(s.handle(c, request), { error: 'not pending' });
  assert.deepEqual(s.handle(c, reply), { error: 'no pending request' });
  assert.deepEqual(s.handle(b, { op: 'reply', ...msg }), { error: 'unknown peer' });
  assert.deepEqual(s.handle(b, request), { sender: 'One', id: 'same', body: 'hello' });
  const inbox = s.handle(b, { op: 'inbox' }) as { sender: string }[];
  assert.deepEqual(inbox.map(m => m.sender).sort(), ['One', 'three']);
  const events = { op: 'events' };
  const first = { seq: 1, kind: 'request', sender: 'One', id: 'same' };
  const second = { ...first, seq: 2, sender: 'three' };
  assert.deepEqual(s.handle(b, events), [first, second]);
  assert.deepEqual(s.handle(a, { op: 'ack', seq: 1 }), { error: 'not pending' });
  assert.deepEqual(s.handle(b, reply), { state: 'answered' });
  s = open();
  assert.deepEqual(s.handle(b, events), [second]);
  assert.deepEqual(s.handle(b, reply), { error: 'no pending request' });
  assert.equal((s.handle(c, status) as { answer: unknown }).answer, null);
  assert.equal((s.handle(a, status) as { answer: unknown }).answer, 'answer');
  assert.deepEqual(s.handle(a, events), [{ seq: 3, kind: 'reply', sender: 'two', id: 'same' }]);
  assert.deepEqual(s.handle(a, { op: 'ack', seq: 3 }), { state: 'acknowledged' });
  assert.deepEqual(s.handle(a, events), []);
});

test('invalid input never creates mail or acknowledges an event', t => {
  const s = fixture(t).open();
  registerAll(s);
  const send = { ...msg, op: 'send', to: 'two' };
  for (const id of [42, 'bad', 'bad!', 'same\n', 'a'.repeat(65)]) {
    assert.throws(() => s.handle(a, { ...send, id }));
  }
  for (const text of [null, ' \n', 'a\tb', 'a\rb', '\ud800', 'é'.repeat(1025)]) {
    assert.throws(() => s.handle(a, { ...send, text }));
  }
  assert.throws(() => s.handle(a, { ...send, op: 'exec' }));
  assert.deepEqual(s.handle(b, { op: 'events' }), []);
  s.handle(a, { ...send, text: 'é'.repeat(1024) });
  for (const seq of [true, 1.5, '1.0', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => s.handle(b, { op: 'ack', seq }));
  }
  assert.deepEqual(s.handle(b, { op: 'ack', seq: '1' }), { state: 'acknowledged' });
});

test('pending quota counts across destinations; duplicates still succeed at capacity', t => {
  const s = fixture(t).open();
  registerAll(s);
  const send = { ...msg, op: 'send', to: 'two' };
  for (let i = 0; i < 64; i++) s.handle(a, { ...send, id: `mail-${i}` });
  assert.equal((s.handle(b, { op: 'inbox' }) as unknown[]).length, 4);
  assert.deepEqual(s.handle(a, { ...send, id: 'mail-0' }), { state: 'duplicate' });
  assert.deepEqual(s.handle(a, { ...send, to: 'three' }), { error: 'inbox full' });
  s.handle(b, { op: 'reply', sender: 'One', id: 'mail-0', text: 'ok' });
  s.handle(c, send);
  s.handle(a, send);
  assert.equal((s.handle(b, { op: 'events' }) as unknown[]).length, 64);
});

test('claim batches due notices and persists capped exponential retry deadlines', t => {
  const { open } = fixture(t);
  let s = open();
  registerAll(s);
  assert.deepEqual(s.claim(b, 100), { ready: false, delay: null });
  for (const user of [a, c]) s.handle(user, { op: 'send', to: 'two', ...msg });
  let now = 100;
  for (const delay of [120, 240, 480, 960, 1920, 3600, 3600]) {
    assert.deepEqual(s.claim(b, now), { ready: true, delay: null });
    s = open();
    assert.deepEqual(s.claim(b, now + 1), { ready: false, delay: delay - 1 });
    now += delay;
  }
});

function inspect<T>(path: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try { return work(db); } finally { db.close(); }
}

test('pair mode rejects a mismatched destination without enqueueing mail', t => {
  const s = fixture(t).open(pair, false);
  const send = { op: 'send', ...msg };
  for (const to of [c, a, 'BETA', '', null, undefined, [b]]) {
    assert.deepEqual(s.handle(a, { ...send, to }), { error: 'unknown peer' });
  }
  assert.deepEqual(s.handle(b, { op: 'events' }), []);
  assert.deepEqual(s.handle(b, { op: 'inbox' }), []);
  assert.deepEqual(s.handle(a, { ...send, to: b }), { state: 'queued', to: b, id: msg.id });
  assert.deepEqual(s.handle(a, { ...send, to: c }), { error: 'unknown peer' });
});

for (const op of ['request', 'reply']) {
  test(`pair mode rejects a mismatched ${op} sender before accessing mail`, t => {
    const s = fixture(t).open(pair, false);
    s.handle(a, { op: 'send', ...msg });
    const pending = s.handle(b, { op: 'events' });
    const query = op === 'request' ? { op, id: msg.id } : { op, ...msg };
    for (const sender of [c, b, 'ALPHA', '', null, undefined, [a]]) {
      assert.deepEqual(s.handle(b, { ...query, sender }), { error: 'unknown peer' });
    }
    assert.deepEqual(s.handle(b, { ...query, id: 'missing', sender: c }), { error: 'unknown peer' });
    assert.deepEqual(s.handle(b, { op: 'events' }), pending);
    assert.deepEqual(s.handle(a, { op: 'events' }), []);
    assert.deepEqual(s.handle(b, { ...query, sender: a }), op === 'request'
      ? { id: msg.id, sender: a, body: msg.text } : { state: 'answered' });
  });
}

test('pair mode keeps v2 format and recovers both directions without handles', t => {
  const { open, path } = fixture(t);
  let s = open(pair, false);
  assert.equal(s.canWatch(a), true);
  assert.deepEqual(s.handle(a, { op: 'ping' }), { as: a, peer: b });
  assert.equal(inspect(path, db => db.prepare('PRAGMA user_version').get()?.user_version), 2);
  for (const user of pair) s.handle(user, { op: 'send', ...msg });
  s = open(pair, false);
  assert.deepEqual(s.handle(a, { op: 'send', ...msg }), { state: 'duplicate' });
  assert.deepEqual(s.handle(b, { op: 'request', id: 'same' }), { id: 'same', sender: a, body: 'hello' });
  assert.equal((s.handle(b, { op: 'inbox' }) as { sender: string }[])[0]?.sender, a);
  assert.deepEqual(s.handle(b, { op: 'reply', ...msg }), { state: 'answered' });
  assert.deepEqual(s.handle(b, { op: 'events' }), []);
  assert.deepEqual(s.handle(a, { op: 'events' }), [
    { seq: 2, kind: 'request', id: 'same' }, { seq: 3, kind: 'reply', id: 'same' },
  ]);
});

test('v2 migration infers peer from data, preserves retry and never recycles ack tokens', t => {
  const { open, path } = fixture(t);
  let s = open(pair, false);
  for (const user of pair) s.handle(user, { op: 'send', ...msg });
  s.handle(a, { op: 'reply', ...msg });
  s.handle(a, { ...msg, op: 'send', id: 'last' });
  s.handle(b, { op: 'ack', seq: 4 });
  s.claim(b, 50);
  assert.throws(() => open(users, true, c), /ambiguous/);
  s = open([a, c, b]);
  registerAll(s);
  assert.equal(inspect(path, db => db.prepare('PRAGMA user_version').get()?.user_version), 3);
  assert.deepEqual(s.claim(b, 51), { ready: false, delay: 119 });
  assert.deepEqual(s.handle(b, { op: 'events' }), [
    { seq: 1, kind: 'request', id: 'same', sender: 'One' },
    { seq: 3, kind: 'reply', id: 'same', sender: 'One' },
  ]);
  assert.deepEqual(s.handle(c, { op: 'inbox' }), []);
  s.handle(c, { op: 'send', to: 'two', ...msg });
  assert.deepEqual(s.handle(b, { op: 'ack', seq: 4 }), { error: 'not pending' });
  assert.deepEqual(s.handle(b, { op: 'ack', seq: 5 }), { state: 'acknowledged' });
  assert.throws(() => open(pair, false), /incompatible/);
});

test('owner-only legacy mail requires explicit peer; rollback leaves original schema intact', t => {
  const { path, open } = fixture(t);
  inspect(path, db => db.exec(`CREATE TABLE mail(sender,id,created,body,answer,PRIMARY KEY(sender,id));
    INSERT INTO mail VALUES('alpha','test',1,'secret',NULL)`));
  assert.throws(() => open(), /ambiguous/);
  inspect(path, db => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 0);
    assert.deepEqual(Object.values(db.prepare('SELECT * FROM mail').get()!), [a, 'test', 1, 'secret', null]);
  });
  const s = open(users, true, b);
  registerAll(s);
  assert.deepEqual(s.handle(b, { op: 'events' }), [{ seq: 1, id: 'test', kind: 'request', sender: 'One' }]);
});

test('inconsistent legacy event aborts migration; future versions are rejected', t => {
  const { path, open } = fixture(t);
  open(pair, false);
  inspect(path, db => db.exec("INSERT INTO events(recipient,kind,id) VALUES('beta','request','missing')"));
  assert.throws(() => open(), /inconsistent/);
  inspect(path, db => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2);
    assert.equal(db.prepare('SELECT id FROM events').get()?.id, 'missing');
    db.exec('PRAGMA user_version=4');
  });
  assert.throws(() => open(), /incompatible/);
});

test('only acked replies expire after 30 days and malformed requests roll pruning back', t => {
  const { path, open } = fixture(t);
  let s = open();
  registerAll(s);
  for (const user of [a, c]) {
    s.handle(user, { op: 'send', to: 'two', ...msg });
    s.handle(b, { op: 'reply', sender: user === a ? 'One' : 'three', ...msg });
  }
  s.handle(a, { op: 'ack', seq: 2 });
  inspect(path, db => {
    assert.equal(db.prepare('SELECT sender FROM completed').get()?.sender, a);
    db.exec('UPDATE completed SET acked=unixepoch()-2592001');
  });
  s = open();
  assert.throws(() => s.handle(a, { op: 'status', id: 'bad' }));
  assert.equal(inspect(path, db => db.prepare('SELECT count(*) AS n FROM mail').get()?.n), 2);
  const status = { op: 'status', id: 'same' };
  assert.deepEqual(s.handle(a, status), { error: 'not found' });
  assert.equal((s.handle(c, status) as { answer: string }).answer, 'hello');
  assert.equal(inspect(path, db => db.prepare('SELECT count(*) AS n FROM completed').get()?.n), 0);
});

test('v0 pair recovery backfills completed answers and pending requests only once', t => {
  const { path, open } = fixture(t);
  inspect(path, db => db.exec(`CREATE TABLE mail(sender,id,created,body,answer,PRIMARY KEY(sender,id));
    INSERT INTO mail VALUES('alpha','test',1,'old','ok'),('beta','test',1,'question',NULL)`));
  const s = open(pair, false);
  assert.equal(inspect(path, db => db.prepare('SELECT sender FROM completed').get()?.sender), a);
  assert.deepEqual(s.handle(a, { op: 'events' }), [{ seq: 1, kind: 'request', id: 'test' }]);
  s.handle(a, { op: 'ack', seq: 1 });
  assert.deepEqual(open(pair, false).handle(a, { op: 'events' }), []);
});

test('revoked senders cannot crowd out active mail or notifications', t => {
  const grants = new Set<string>([a,b,c])
  const s = new Store(fixture(t).path, id => grants.has(id), true)
  t.after(() => s.close())
  for (const id of grants) s.handle(id,{op:'register',handle:id})
  for (let i=0;i<64;i++) s.handle(b,{op:'send',to:a,id:`prev${i}`,text:'old'})
  assert.equal((s.handle(a,{op:'inbox'}) as unknown[]).length,4)
  grants.delete(b)
  s.handle(c,{op:'send',to:a,id:'live',text:'new'})
  for (const op of ['inbox','events']) {
    assert.deepEqual((s.handle(a,{op}) as {id:string}[]).map(row=>row.id),['live'])
  }
  s.handle(a,{op:'reply',sender:c,id:'live',text:'ok'})
  assert.deepEqual(s.claim(a,2000000000),{ready:false,delay:null})
})

test('credential mode enrolls dynamically, refuses legacy ownership and hides internal IDs', t => {
  const {path,open}=fixture(t)
  const grants=new Set<string>([a])
  const allow=(id:string)=>grants.has(id)
  const store=new Store(path,allow,true)
  try {
    assert.deepEqual(store.handle(a,{op:'ping'}),{as:null,handle:null,multi:true})
    store.handle(a,{op:'register', handle:'north'})
    assert.throws(()=>store.handle(b,{op:'ping'}))
    grants.add(b)
    store.handle(b,{op:'register', handle:'south'})
    assert.deepEqual(store.handle(a,{op:'peers'}),['south'])
    grants.delete(b)
    assert.deepEqual(store.handle(a,{op:'peers'}),[])
    assert.equal(store.canWatch(b),false)
  } finally {store.close()}
  assert.throws(()=>open(), /incompatible/)
  const legacy=fixture(t)
  legacy.open()
  assert.throws(()=>new Store(legacy.path,allow,true),/incompatible/)
})
