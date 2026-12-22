import { DatabaseSync } from 'node:sqlite';

type Query = Record<string, unknown>;
const handlePattern = /^[A-Za-z0-9_-]{1,32}$/;

const createEvents = `CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL,
  kind TEXT NOT NULL, id TEXT NOT NULL, due INTEGER DEFAULT 0,
  tries INTEGER DEFAULT 0, sender TEXT NOT NULL, UNIQUE(recipient,kind,sender,id))`;

export class Store {
  private readonly db: DatabaseSync;
  private readonly users: readonly string[];
  private readonly multi: boolean;

  private readonly allowed: (id:string)=>boolean;
  private readonly credentials: boolean;

  constructor(path: string, membership: readonly string[] | ((id:string)=>boolean), multi: boolean, legacyPeer?: string) {
    const users = typeof membership === 'function' ? [] : membership;
    this.credentials = typeof membership === 'function';
    this.allowed = typeof membership === 'function' ? membership : id => this.users.includes(id);
    if (this.credentials && !multi) throw new Error('explicit routing required');
    if ((!this.credentials && users.length < 2) || (!multi && users.length !== 2) ||
        new Set(users).size !== users.length || users.some(u => !u)) {
      throw new Error('invalid Iris accounts');
    }
    this.users = [...users];
    this.multi = multi;
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.db.function('active_sender', { directOnly: true }, id => this.allowed(String(id)) ? 1 : 0);
      this.db.exec('PRAGMA synchronous=FULL');
      this.transaction(() => this.init(legacyPeer));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private init(legacyPeer?: string): void {
    const db = this.db;
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    const fresh = version === 0 && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get();
    if (this.credentials ? (!fresh && version !== 4) : (version > 3 || version < 0 || (version === 3 && !this.multi))) {
      throw new Error('incompatible Iris database');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS mail(sender TEXT,id TEXT,created INTEGER,
        body TEXT,answer TEXT,PRIMARY KEY(sender,id));
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient TEXT,kind TEXT,id TEXT,due INTEGER DEFAULT 0,tries INTEGER DEFAULT 0,
        UNIQUE(recipient,kind,id));
      CREATE TABLE IF NOT EXISTS completed(sender TEXT,id TEXT,acked INTEGER,PRIMARY KEY(sender,id))`);
    if (this.multi) {
      db.exec(`CREATE TABLE IF NOT EXISTS agents(
        account TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL COLLATE NOCASE)`);
      if (this.credentials && fresh) {
        db.exec(`ALTER TABLE mail ADD COLUMN recipient TEXT; DROP TABLE events; ${createEvents}; PRAGMA user_version=4`);
      } else if (version < 3) this.migratePair(version, legacyPeer);
    } else if (version === 0) {
      for (const sender of this.users) {
        const dest = this.users[sender === this.users[0] ? 1 : 0]!;
        db.prepare(`INSERT OR IGNORE INTO events(recipient,kind,id)
          SELECT ?,'request',id FROM mail WHERE sender=? AND answer IS NULL`).run(dest, sender);
      }
      db.exec('PRAGMA user_version=2');
    }
    // Preserve existing ack times, and never age a still-pending reply.
    db.exec(`INSERT OR IGNORE INTO completed(sender,id,acked)
      SELECT sender,id,unixepoch() FROM mail WHERE answer IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM events WHERE recipient=mail.sender
        AND kind='reply' AND events.id=mail.id);
      CREATE TRIGGER IF NOT EXISTS reply_acked AFTER DELETE ON events
      WHEN old.kind='reply' BEGIN
        INSERT OR REPLACE INTO completed(sender,id,acked) VALUES(old.recipient,old.id,unixepoch());
      END;
      CREATE INDEX IF NOT EXISTS completed_by_ack ON completed(acked)`);
  }

  private migratePair(version: number, legacyPeer?: string): void {
    const db = this.db;
    const owner = this.users[0]!;
    // Allowlist order is not evidence of a legacy message's destination.
    const accounts = db.prepare(`SELECT sender FROM mail UNION SELECT recipient FROM events
      UNION SELECT sender FROM completed`).all().map(row => row.sender);
    const others = accounts.filter(account => account !== owner);
    const peer = legacyPeer ?? (others.length === 1 ? others[0] : null);
    if (accounts.length && (typeof peer !== 'string' || !this.users.includes(peer) ||
        peer === owner || others.some(account => account !== peer))) {
      throw new Error('ambiguous legacy pair; verify IRIS_OWNER and IRIS_PEER');
    }
    db.exec('ALTER TABLE mail ADD COLUMN recipient TEXT');
    db.prepare('UPDATE mail SET recipient=CASE WHEN sender=? THEN ? ELSE ? END').run(owner, peer ?? null, owner);
    db.exec(`DROP TRIGGER IF EXISTS reply_acked;
      ALTER TABLE events RENAME TO old_events;
      ${createEvents};
      INSERT INTO events(seq,recipient,kind,id,due,tries,sender)
        SELECT e.seq,e.recipient,e.kind,e.id,e.due,e.tries,
          CASE e.kind WHEN 'request' THEN m.sender ELSE m.recipient END
        FROM old_events e JOIN mail m ON m.id=e.id AND
          ((e.kind='request' AND m.recipient=e.recipient AND m.answer IS NULL) OR
           (e.kind='reply' AND m.sender=e.recipient AND m.answer IS NOT NULL))`);
    if (db.prepare('SELECT 1 FROM old_events LEFT JOIN events USING(seq) WHERE events.seq IS NULL').get()) {
      throw new Error('inconsistent legacy event');
    }
    // Preserve even deleted ack tokens, including when no pending rows remain.
    db.exec(`UPDATE sqlite_sequence SET seq=max(seq,coalesce(
        (SELECT seq FROM sqlite_sequence WHERE name='old_events'),0)) WHERE name='events';
      DROP TABLE old_events;
      PRAGMA user_version=3`);
    if (version === 0) {
      db.exec(`INSERT OR IGNORE INTO events(recipient,kind,id,sender)
        SELECT recipient,'request',id,sender FROM mail WHERE answer IS NULL`);
    }
  }

  private registered(user: string): string | null {
    const row = this.db.prepare('SELECT handle FROM agents WHERE account=?').get(user);
    return row ? String(row.handle) : null;
  }

  canEnroll(id:string, handle:unknown): boolean {
    return this.credentials && typeof handle==='string' && handlePattern.test(handle) &&
      !this.db.prepare('SELECT 1 FROM agents WHERE account=? OR handle=?').get(id,handle)
  }

  canWatch(user: string): boolean {
    return this.allowed(user) && (!this.multi || !!this.registered(user));
  }

  claim(user: string, now: number): { ready: boolean; delay: number | null } {
    if (!this.canWatch(user)) throw new Error('unauthorized');
    return this.transaction(() => {
      // Completed replies remain actionable via status even after peer revocation.
      const visible = this.multi ? " AND (kind='reply' OR active_sender(sender))" : '';
      const due = this.db.prepare('SELECT min(due) AS due FROM events WHERE recipient=?' + visible).get(user)?.due;
      if (due == null) return { ready: false, delay: null };
      if (Number(due) > now) return { ready: false, delay: Number(due) - now };
      this.db.prepare(`UPDATE events SET due=?+min(3600,120*(1<<min(tries,5))),tries=tries+1
        WHERE recipient=? AND due<=?` + visible).run(now, user, now);
      return { ready: true, delay: null };
    });
  }

  handle(user: string, q: Query): unknown {
    if (!this.allowed(user)) throw new Error('unauthorized');
    const peer = this.multi ? "" : this.users[user === this.users[0] ? 1 : 0]!;
    if (!this.multi && (
      (q.op === 'send' && Object.hasOwn(q, 'to') && q.to !== peer) ||
      ((q.op === 'request' || q.op === 'reply') && Object.hasOwn(q, 'sender') && q.sender !== peer)
    )) return { error: 'unknown peer' };
    return this.transaction(() => {
      const cutoff = Math.floor(Date.now() / 1000) - 30 * 86400;
      this.db.prepare(`DELETE FROM mail WHERE answer IS NOT NULL AND (sender,id) IN
        (SELECT sender,id FROM completed WHERE acked < ?)` ).run(cutoff);
      this.db.prepare('DELETE FROM completed WHERE acked < ?').run(cutoff);
      return this.route(user, q, peer);
    });
  }

  private route(user: string, q: Query, dest: string): unknown {
    const { op } = q;
    const db = this.db;
    let target = dest;
    if (this.multi) {
      const me = this.registered(user);
      if (op === 'register') {
        if (Object.keys(q).some(k => k !== 'op' && k !== 'handle')) throw new Error('invalid registration');
        const name = q.handle;
        if (typeof name !== 'string' || !handlePattern.test(name) ||
            this.users.some(u => u !== user && u.toLowerCase() === name.toLowerCase())) {
          return { error: 'invalid handle' };
        }
        if (me !== name && !db.prepare('INSERT OR IGNORE INTO agents(account,handle) VALUES(?,?)').run(user, name).changes) {
          return { error: 'registration conflict' };
        }
        return { handle: name };
      }
      if (op === 'ping') return { as: this.credentials ? me : user, handle: me, multi: true };
      if (!me) return { error: 'registration required' };
      if (op === 'peers') {
        return db.prepare('SELECT account,handle FROM agents ORDER BY handle').all()
          .filter(r => r.account !== user && this.allowed(String(r.account)))
          .map(r => r.handle);
      }
      if (op === 'send' || op === 'request' || op === 'reply') {
        const name = op === 'send' ? q.to : q.sender;
        const peer = typeof name === 'string' && handlePattern.test(name)
          ? db.prepare('SELECT account,handle FROM agents WHERE handle=?').get(name) : undefined;
        if (!peer || peer.account === user || !this.allowed(String(peer.account))) {
          return { error: 'unknown peer' };
        }
        dest = String(peer.account);
        target = String(peer.handle);
      }
    }
    if (op === 'ping') return { as: user, peer: dest };
    if (op === 'events') {
      return db.prepare(this.multi ? `SELECT seq,kind,id,handle AS sender FROM events JOIN agents ON account=sender
        WHERE recipient=? AND (kind='reply' OR active_sender(events.sender)) ORDER BY seq LIMIT 64`
        : 'SELECT seq,kind,id FROM events WHERE recipient=? ORDER BY seq LIMIT 64').all(user).map(row => ({ ...row }));
    }
    if (op === 'ack') {
      const seq = typeof q.seq === 'string' && /^\d+$/.test(q.seq) ? Number(q.seq) : q.seq;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) throw new Error('invalid sequence');
      const result = db.prepare('DELETE FROM events WHERE recipient=? AND seq=?').run(user, seq);
      return result.changes ? { state: 'acknowledged' } : { error: 'not pending' };
    }
    if (op === 'inbox') {
      return db.prepare(this.multi ? `SELECT id,handle AS sender,created,body FROM mail JOIN agents ON account=sender
        WHERE recipient=? AND answer IS NULL AND active_sender(mail.sender) ORDER BY created LIMIT 4`
        : 'SELECT id,sender,created,body FROM mail WHERE sender=? AND answer IS NULL ORDER BY created LIMIT 4')
        .all(this.multi ? user : dest).map(row => ({ ...row }));
    }
    const { id, text } = q;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(id)) throw new Error('invalid id');
    const pending = 'WHERE sender=? AND id=? AND answer IS NULL' + (this.multi ? ' AND recipient=?' : '');
    const scope = this.multi ? [dest, id, user] : [dest, id];
    if (op === 'request') {
      const row = db.prepare(`SELECT id,body FROM mail ${pending}`).get(...scope);
      return row ? { ...row, sender: target } : { error: 'not pending' };
    }
    if (op === 'status') {
      const row = db.prepare('SELECT id,answer,created FROM mail WHERE sender=? AND id=?').get(user, id);
      return row ? { ...row } : { error: 'not found' };
    }
    if (typeof text !== 'string' || /\p{Surrogate}/u.test(text) || !/\P{White_Space}/u.test(text) ||
        Buffer.byteLength(text) > 2048 || /[\x00-\x09\x0b-\x1f]/.test(text)) {
      throw new Error('invalid text');
    }
    if (op === 'send') {
      const old = db.prepare(`SELECT body${this.multi ? ',recipient' : ''} FROM mail WHERE sender=? AND id=?`).get(user, id);
      if (old) return old.body === text && (!this.multi || old.recipient === dest) ? { state: 'duplicate' } : { error: 'id conflict' };
      const count = db.prepare('SELECT count(*) AS n FROM mail WHERE sender=? AND answer IS NULL').get(user);
      if (Number(count?.n) >= 64) return { error: 'inbox full' };
      if (this.multi) db.prepare('INSERT INTO mail VALUES(?,?,unixepoch(),?,NULL,?)').run(user, id, text, dest);
      else db.prepare('INSERT INTO mail VALUES(?,?,unixepoch(),?,NULL)').run(user, id, text);
      this.enqueue(user, dest, 'request', id);
      return { state: 'queued', to: target, id };
    }
    if (op === 'reply') {
      const result = db.prepare(`UPDATE mail SET answer=? ${pending}`).run(text, ...scope);
      if (!result.changes) return { error: 'no pending request' };
      const remove = "DELETE FROM events WHERE recipient=? AND kind='request' AND id=?";
      if (this.multi) db.prepare(remove + ' AND sender=?').run(user, id, dest);
      else db.prepare(remove).run(user, id);
      this.enqueue(user, dest, 'reply', id);
      return { state: 'answered' };
    }
    throw new Error('invalid operation');
  }

  private enqueue(user: string, dest: string, kind: 'request' | 'reply', id: string): void {
    if (this.multi) {
      this.db.prepare('INSERT INTO events(recipient,kind,id,sender) VALUES(?,?,?,?)').run(dest, kind, id, user);
    } else {
      this.db.prepare('INSERT INTO events(recipient,kind,id) VALUES(?,?,?)').run(dest, kind, id);
    }
  }
}