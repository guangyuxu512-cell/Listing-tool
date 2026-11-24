"""Transactional remote worker and task storage."""
from __future__ import annotations
import hmac
import json
import re
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from carrier_registry import create_tables
from relay_contract import (ApiError, HEX_ID, GUID, PRODUCT_ID, LEASE_SECONDS, PAIR_SECONDS,
    token, digest, encoded, clean_string, redact, clean_progress, validate_job, clean_catalog, clean_results)


class Store:
    def __init__(self, filename, now=time.time):
        self.filename, self.now = str(filename), now
        Path(self.filename).parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript('''
                CREATE TABLE IF NOT EXISTS workers(
                  id TEXT PRIMARY KEY, name TEXT NOT NULL, ai_hash TEXT NOT NULL UNIQUE,
                  pair_hash TEXT, pair_until INTEGER, worker_hash TEXT UNIQUE, profile_id TEXT,
                  created_at INTEGER NOT NULL, last_seen INTEGER, catalog TEXT NOT NULL DEFAULT '{}',
                  enabled INTEGER NOT NULL DEFAULT 1);
                CREATE TABLE IF NOT EXISTS tasks(
                  id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES workers(id),
                  request_id TEXT NOT NULL, payload_hash TEXT NOT NULL, payload TEXT NOT NULL,
                  status TEXT NOT NULL, progress TEXT NOT NULL DEFAULT '{}', results TEXT NOT NULL DEFAULT '[]',
                  message TEXT NOT NULL DEFAULT '', hold INTEGER NOT NULL DEFAULT 0,
                  lease_hash TEXT, lease_until INTEGER, sequence INTEGER NOT NULL DEFAULT 0,
                  update_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                  UNIQUE(worker_id,request_id));
            ''')
            create_tables(db)

    @contextmanager
    def connection(self):
        db=sqlite3.connect(self.filename,timeout=15)
        db.row_factory=sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        try:
            with db:
                yield db
        finally:
            db.close()

    def _expire(self, db, now):
        db.execute("""UPDATE tasks SET status='attention',hold=1,message=?,updated_at=?
                      WHERE status='running' AND lease_until IS NOT NULL AND lease_until<?""",
                   ('执行窗口失联，结果待核对',now,now))

    @staticmethod
    def task_view(row):
        payload=json.loads(row['payload'])
        return {'taskId':row['id'],'requestId':row['request_id'],'status':row['status'],
                'saleType':payload['saleType'],'targets':payload['targets'],'allowRepeat':payload['allowRepeat'],
                'progress':json.loads(row['progress']),'results':json.loads(row['results']),
                'message':row['message'],'requiresReview':bool(row['hold']),
                'createdAt':row['created_at'],'updatedAt':row['updated_at']}

    def create_worker(self, body):
        if not isinstance(body,dict) or set(body)!={'name'} or not clean_string(body.get('name'),80):
            raise ApiError(400,'请填写窗口名称')
        name=body['name'].strip()
        if not name: raise ApiError(400,'请填写窗口名称')
        worker_id=uuid.uuid4().hex; ai=token('ai'); pair=token('pair'); now=int(self.now())
        with self.connection() as db:
            db.execute('INSERT INTO workers(id,name,ai_hash,pair_hash,pair_until,created_at) VALUES (?,?,?,?,?,?)',
                       (worker_id,name,digest(ai),digest(pair),now+PAIR_SECONDS,now))
        return {'workerId':worker_id,'name':name,'aiToken':ai,'pairCode':pair,'pairExpiresAt':now+PAIR_SECONDS}

    def rotate(self, worker_id, kind):
        if not HEX_ID.fullmatch(worker_id): raise ApiError(404,'窗口不存在')
        now=int(self.now()); value=token('ai' if kind=='ai' else 'pair')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE'); self._expire(db,now)
            worker=db.execute('SELECT * FROM workers WHERE id=? AND enabled=1',(worker_id,)).fetchone()
            if not worker: raise ApiError(404,'窗口不存在')
            if kind=='pair':
                busy=db.execute("SELECT 1 FROM tasks WHERE worker_id=? AND (status IN ('queued','running') OR hold=1)",(worker_id,)).fetchone()
                if busy: raise ApiError(409,'窗口有等待、执行中或待核对任务')
                ai=token('ai')
                db.execute('UPDATE workers SET ai_hash=?,pair_hash=?,pair_until=?,worker_hash=NULL,profile_id=NULL,last_seen=NULL WHERE id=?',
                           (digest(ai),digest(value),now+PAIR_SECONDS,worker_id))
                return {'workerId':worker_id,'aiToken':ai,'pairCode':value,'pairExpiresAt':now+PAIR_SECONDS}
            db.execute('UPDATE workers SET ai_hash=? WHERE id=?',(digest(value),worker_id))
            return {'workerId':worker_id,'aiToken':value}

    def pair(self, body):
        if not isinstance(body,dict) or set(body)!={'pairCode','profileId'}:
            raise ApiError(400,'配对信息无效')
        code,profile=body['pairCode'],body['profileId']
        if not clean_string(code,128) or not isinstance(profile,str) or not HEX_ID.fullmatch(profile):
            raise ApiError(400,'配对信息无效')
        now=int(self.now()); worker_token=token('worker')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT * FROM workers WHERE pair_hash=? AND enabled=1',(digest(code),)).fetchone()
            if not row or row['pair_until'] is None or row['pair_until']<now:
                raise ApiError(401,'配对码无效或已过期')
            db.execute('UPDATE workers SET worker_hash=?,profile_id=?,pair_hash=NULL,pair_until=NULL,last_seen=? WHERE id=?',
                       (digest(worker_token),profile,now,row['id']))
        return {'workerId':row['id'],'workerToken':worker_token,'profileId':profile}

    def authenticate(self, raw, role):
        if not clean_string(raw,128): raise ApiError(401,'未授权')
        column='ai_hash' if role=='ai' else 'worker_hash'
        with self.connection() as db:
            row=db.execute(f'SELECT * FROM workers WHERE {column}=? AND enabled=1',(digest(raw),)).fetchone()
        if not row: raise ApiError(401,'未授权')
        return dict(row)

    def workers(self):
        now=int(self.now())
        with self.connection() as db:
            self._expire(db,now)
            rows=db.execute('SELECT * FROM workers WHERE enabled=1 ORDER BY created_at,id').fetchall()
            return [{'workerId':r['id'],'name':r['name'],'paired':bool(r['worker_hash']),
                     'online':bool(r['last_seen'] and now-r['last_seen']<90),'lastSeen':r['last_seen'],
                     'catalog':json.loads(r['catalog'])} for r in rows]

    def submit(self, worker, body):
        request_id,payload=validate_job(body); serial=encoded(payload); fingerprint=digest(serial); now=int(self.now())
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE'); self._expire(db,now)
            row=db.execute('SELECT * FROM tasks WHERE worker_id=? AND request_id=?',(worker['id'],request_id)).fetchone()
            if row:
                if row['payload_hash']!=fingerprint: raise ApiError(409,'requestId 已用于不同任务')
                return self.task_view(row),False
            task_id=uuid.uuid4().hex
            db.execute("INSERT INTO tasks(id,worker_id,request_id,payload_hash,payload,status,created_at,updated_at) VALUES (?,?,?,?,?,'queued',?,?)",
                       (task_id,worker['id'],request_id,fingerprint,serial,now,now))
            row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
        return self.task_view(row),True

    def get_task(self,worker_id,task_id):
        if not HEX_ID.fullmatch(task_id): raise ApiError(404,'任务不存在')
        with self.connection() as db:
            self._expire(db,int(self.now()))
            if worker_id is None:
                row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
            else:
                row=db.execute('SELECT * FROM tasks WHERE id=? AND worker_id=?',(task_id,worker_id)).fetchone()
            if not row: raise ApiError(404,'任务不存在')
            return self.task_view(row)

    def recent_tasks(self,worker_id=None):
        with self.connection() as db:
            self._expire(db,int(self.now()))
            if worker_id:
                rows=db.execute('SELECT * FROM tasks WHERE worker_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100',(worker_id,))
            else:
                rows=db.execute('SELECT * FROM tasks ORDER BY created_at DESC,rowid DESC LIMIT 100')
            recent=[]
            for row in rows:
                task=self.task_view(row);summary={}
                for result in task.pop('results'):
                    status=result['status'];summary[status]=summary.get(status,0)+1
                recent.append({**task,'workerId':row['worker_id'],'summary':summary})
            return recent

    @staticmethod
    def _check_worker(db,worker,profile):
        if not isinstance(profile,str) or not HEX_ID.fullmatch(profile): raise ApiError(400,'浏览器标识无效')
        row=db.execute('SELECT * FROM workers WHERE id=? AND enabled=1',(worker['id'],)).fetchone()
        if not row or not row['worker_hash'] or row['worker_hash']!=worker['worker_hash'] or row['profile_id']!=profile:
            raise ApiError(403,'接收凭证与浏览器不匹配')
        return row

    _catalog = staticmethod(clean_catalog)

    def heartbeat(self,worker,body):
        if not isinstance(body,dict) or set(body)-{'profileId','catalog','taskId','lease'}:
            raise ApiError(400,'心跳格式无效')
        profile=body.get('profileId'); now=int(self.now())
        catalog=self._catalog(body['catalog']) if 'catalog' in body else None
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._expire(db,now);self._check_worker(db,worker,profile)
            if catalog is None: db.execute('UPDATE workers SET last_seen=? WHERE id=?',(now,worker['id']))
            else: db.execute('UPDATE workers SET last_seen=?,catalog=? WHERE id=?',(now,encoded(catalog),worker['id']))
            if 'taskId' in body or 'lease' in body:
                task_id,lease=body.get('taskId'),body.get('lease')
                if not isinstance(task_id,str) or not HEX_ID.fullmatch(task_id) or not clean_string(lease,128):
                    raise ApiError(400,'任务凭证无效')
                row=db.execute('SELECT * FROM tasks WHERE id=? AND worker_id=?',(task_id,worker['id'])).fetchone()
                if not row or not row['lease_hash'] or not hmac.compare_digest(row['lease_hash'],digest(lease)):
                    raise ApiError(403,'任务凭证无效')
                if row['status']=='running' or (row['status']=='attention' and row['hold']):
                    db.execute('UPDATE tasks SET lease_until=? WHERE id=?',(now+LEASE_SECONDS,task_id))
                return {'task':self.task_view(row),'sequence':row['sequence']}
        return {'ok':True}

    def claim(self,worker,body):
        if not isinstance(body,dict) or set(body)!={'profileId'}: raise ApiError(400,'领取信息无效')
        now=int(self.now()); lease=token('lease')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._expire(db,now);self._check_worker(db,worker,body['profileId'])
            db.execute('UPDATE workers SET last_seen=? WHERE id=?',(now,worker['id']))
            busy=db.execute("SELECT * FROM tasks WHERE worker_id=? AND (status='running' OR hold=1) ORDER BY created_at LIMIT 1",(worker['id'],)).fetchone()
            if busy: return {'task':None,'blocked':self.task_view(busy)}
            row=db.execute("SELECT * FROM tasks WHERE worker_id=? AND status='queued' ORDER BY created_at,rowid LIMIT 1",(worker['id'],)).fetchone()
            if not row: return {'task':None}
            db.execute("UPDATE tasks SET status='running',lease_hash=?,lease_until=?,updated_at=? WHERE id=?",
                       (digest(lease),now+LEASE_SECONDS,now,row['id']))
            return {'task':{'taskId':row['id'],'payload':json.loads(row['payload']),'lease':lease,'sequence':0}}

    _results = staticmethod(clean_results)

    def update(self,worker,task_id,body):
        if not HEX_ID.fullmatch(task_id) or not isinstance(body,dict) or set(body)-{
            'profileId','lease','sequence','status','progress','results','message','requiresReview'}:
            raise ApiError(400,'任务状态格式无效')
        profile,lease,seq=body.get('profileId'),body.get('lease'),body.get('sequence')
        status=body.get('status');progress=body.get('progress',{});message=body.get('message','')
        review=body.get('requiresReview',False)
        if not clean_string(lease,128) or type(seq) is not int or not 1<=seq<=1_000_000_000 or \
           status not in ('running','completed','attention') or not isinstance(progress,dict) or \
           len(encoded(progress))>20000 or not isinstance(message,str) or len(message)>500 or type(review) is not bool:
            raise ApiError(400,'任务状态格式无效')
        progress=clean_progress(progress);message=redact(message)
        results=self._results(body.get('results',[]))
        if status=='completed' and (not results or any(row['status']!='success' for row in results)):
            raise ApiError(400,'完成任务必须包含全部成功结果')
        if any(row['status']=='uncertain' for row in results): review=True
        update_hash=digest(encoded({k:v for k,v in body.items() if k not in {'lease','profileId'}}))
        now=int(self.now())
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._expire(db,now);self._check_worker(db,worker,profile)
            row=db.execute('SELECT * FROM tasks WHERE id=? AND worker_id=?',(task_id,worker['id'])).fetchone()
            if not row or not row['lease_hash'] or not hmac.compare_digest(row['lease_hash'],digest(lease)):
                raise ApiError(403,'任务凭证无效')
            allowed={target['shopId'] for target in json.loads(row['payload'])['targets']}
            if any(item['shopId'] not in allowed for item in results):
                raise ApiError(400,'商品结果不属于任务店铺')
            if seq==row['sequence'] and row['update_hash']==update_hash: return self.task_view(row)
            if seq<=row['sequence']: raise ApiError(409,'任务状态已更新')
            if row['status'] not in ('running','attention') or (row['status']=='attention' and not row['hold']):
                raise ApiError(409,'任务已经结束')
            # A timed-out lease remains visibly uncertain until a terminal result arrives.
            effective='attention' if row['status']=='attention' and status=='running' else status
            hold=1 if (effective=='attention' and (review or row['hold'])) else 0
            reason=row['message'] if effective=='attention' and status=='running' else message
            db.execute('UPDATE tasks SET status=?,progress=?,results=?,message=?,hold=?,sequence=?,update_hash=?,lease_until=?,updated_at=? WHERE id=?',
                       (effective,encoded(progress),encoded(results),reason,hold,seq,update_hash,now+LEASE_SECONDS,now,task_id))
            return self.task_view(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone())

    def acknowledge(self,task_id):
        if not HEX_ID.fullmatch(task_id): raise ApiError(404,'任务不存在')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._expire(db,int(self.now()))
            row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
            if not row or row['status']!='attention' or not row['hold']: raise ApiError(409,'任务无需核对')
            db.execute('UPDATE tasks SET hold=0,updated_at=? WHERE id=?',(int(self.now()),task_id))
            return self.task_view(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone())

    def cancel(self,task_id,worker_id=None):
        if not HEX_ID.fullmatch(task_id): raise ApiError(404,'任务不存在')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
            if not row or (worker_id and row['worker_id']!=worker_id): raise ApiError(404,'任务不存在')
            if row['status']!='queued': raise ApiError(409,'任务已领取，不能取消排队')
            db.execute("UPDATE tasks SET status='cancelled',message='已取消',updated_at=? WHERE id=?",(int(self.now()),task_id))
            return self.task_view(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone())
