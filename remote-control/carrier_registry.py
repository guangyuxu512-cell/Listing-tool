"""Coordinate carrier usage across paired listing workers without storing credentials."""
import re
import uuid

HEX = re.compile(r'^[a-f0-9]{64}$')
ID = re.compile(r'^[a-f0-9]{32}$')
RESERVATION_SECONDS = 600


def create_tables(db):
    db.execute('''CREATE TABLE IF NOT EXISTS carrier_reservations(
      carrier_hash TEXT PRIMARY KEY, account_hash TEXT NOT NULL,
      worker_id TEXT NOT NULL REFERENCES workers(id), lease_id TEXT UNIQUE NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('reserved','writing')),
      expires_at INTEGER, updated_at INTEGER NOT NULL)''')


class CarrierRegistry:
    def __init__(self, store, error_type):
        self.store, self.error_type = store, error_type

    def invalid(self, status, message):
        raise self.error_type(status, message)

    def validate(self, body, keys):
        if not isinstance(body,dict) or set(body)!=keys:
            self.invalid(400,'资料占用参数无效')
        for name in ('accountHash','carrierHash'):
            if name in body and (not isinstance(body[name],str) or not HEX.fullmatch(body[name])):
                self.invalid(400,'资料标识无效')
        if 'leaseId' in body and (not isinstance(body['leaseId'],str) or not ID.fullmatch(body['leaseId'])):
            self.invalid(400,'资料占用编号无效')

    def claim(self,worker,body):
        self.validate(body,{'profileId','accountHash','carrierHash'})
        now=int(self.store.now());lease=uuid.uuid4().hex
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE');self.store._check_worker(db,worker,body['profileId'])
            # Only reservations known not to have started a write expire.
            db.execute("DELETE FROM carrier_reservations WHERE stage='reserved' AND expires_at<?",(now,))
            if db.execute('SELECT 1 FROM carrier_reservations WHERE carrier_hash=?',(body['carrierHash'],)).fetchone():
                return {'acquired':False}
            db.execute("""INSERT INTO carrier_reservations
              (carrier_hash,account_hash,worker_id,lease_id,stage,expires_at,updated_at)
              VALUES (?,?,?,?,'reserved',?,?)""",
              (body['carrierHash'],body['accountHash'],worker['id'],lease,now+RESERVATION_SECONDS,now))
        return {'acquired':True,'leaseId':lease}

    def _lease(self,db,worker,body,now):
        self.store._check_worker(db,worker,body['profileId'])
        row=db.execute('SELECT * FROM carrier_reservations WHERE lease_id=?',(body['leaseId'],)).fetchone()
        if not row or row['account_hash']!=body['accountHash'] or row['worker_id']!=worker['id']:
            self.invalid(409,'资料占用已失效')
        if row['stage']=='reserved' and row['expires_at']<now:
            self.invalid(409,'资料占用已过期')
        return row

    def touch(self,worker,body):
        self.validate(body,{'profileId','accountHash','leaseId'})
        now=int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE');row=self._lease(db,worker,body,now)
            if row['stage']=='reserved':
                db.execute('UPDATE carrier_reservations SET expires_at=?,updated_at=? WHERE lease_id=?',
                           (now+RESERVATION_SECONDS,now,body['leaseId']))
        return {'ok':True}

    def mark_writing(self,worker,body):
        self.validate(body,{'profileId','accountHash','leaseId'})
        now=int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._lease(db,worker,body,now)
            db.execute("UPDATE carrier_reservations SET stage='writing',expires_at=NULL,updated_at=? WHERE lease_id=?",
                       (now,body['leaseId']))
        return {'ok':True}

    def release(self,worker,body):
        self.validate(body,{'profileId','accountHash','leaseId','confirmed'})
        if type(body['confirmed']) is not bool:self.invalid(400,'资料结果状态无效')
        now=int(self.store.now())
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE');self.store._check_worker(db,worker,body['profileId'])
            row=db.execute('SELECT * FROM carrier_reservations WHERE lease_id=?',(body['leaseId'],)).fetchone()
            if not row:return {'released':True}
            if row['worker_id']!=worker['id'] or row['account_hash']!=body['accountHash']:
                self.invalid(403,'资料占用不属于当前窗口')
            if row['stage']=='writing' and not body['confirmed']:
                return {'released':False,'pending':True}
            db.execute('DELETE FROM carrier_reservations WHERE lease_id=?',(body['leaseId'],))
        return {'released':True}
