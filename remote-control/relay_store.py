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
from cryptography.fernet import Fernet, InvalidToken
from carrier_registry import create_tables
from scoped_access import create_tables as create_scoped_access_tables
from installation_access import create_tables as create_installation_access_tables
from relay_contract import (ApiError, HEX_ID, GUID, PRODUCT_ID, LEASE_SECONDS, PAIR_SECONDS, worker_online,
    token, digest, encoded, clean_string, redact, clean_progress, validate_job, clean_catalog, clean_results)


VAULT_CHECK=b'listing-relay-vault-v1'

def item_review(payload, results):
    """A final item report can leave products pending without occupying the shop."""
    if not any(item['status']=='uncertain' for item in results):
        return False
    targets=payload['targets']
    if 'closure' in payload:
        expected={(t['shopId'],p['productId']) for t in targets for p in t['products']}
        return expected=={(r['shopId'],r['productId']) for r in results}
    return {t['shopId'] for t in targets}=={r['shopId'] for r in results}

class Store:
    def __init__(self, filename, *, token_key, now=time.time):
        self.filename, self.now = str(filename), now
        self.closure = None
        self.packages = None
        try:self.vault=Fernet(token_key.encode('ascii') if isinstance(token_key,str) else token_key)
        except (ValueError,TypeError,UnicodeError):raise ValueError('令牌加密密钥无效') from None
        Path(self.filename).parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.execute('PRAGMA journal_mode=WAL')
            had_outcomes=bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='listing_outcomes'").fetchone())
            db.executescript('''
                CREATE TABLE IF NOT EXISTS workers(
                  id TEXT PRIMARY KEY, name TEXT NOT NULL, ai_hash TEXT NOT NULL UNIQUE, ai_cipher TEXT,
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
                CREATE INDEX IF NOT EXISTS tasks_running_lease ON tasks(lease_until) WHERE status='running';
                CREATE TABLE IF NOT EXISTS service_meta(name TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS task_batches(
                  worker_id TEXT NOT NULL REFERENCES workers(id), request_id TEXT NOT NULL,
                  payload_hash TEXT NOT NULL, task_ids TEXT NOT NULL, created_at INTEGER NOT NULL,
                  PRIMARY KEY(worker_id,request_id));
                CREATE TABLE IF NOT EXISTS listing_outcomes(
                  shop_id TEXT NOT NULL, product_id TEXT NOT NULL, state TEXT NOT NULL,
                  task_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
                  PRIMARY KEY(shop_id,product_id));
            ''')
            db.execute('BEGIN IMMEDIATE')
            if 'ai_cipher' not in {row['name'] for row in db.execute('PRAGMA table_info(workers)')}:
                db.execute('ALTER TABLE workers ADD COLUMN ai_cipher TEXT')
            if 'stop_requested' not in {row['name'] for row in db.execute('PRAGMA table_info(tasks)')}:
                db.execute('ALTER TABLE tasks ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0')
            check=db.execute("SELECT value FROM service_meta WHERE name='vault_check'").fetchone()
            if check is None:
                db.execute("INSERT INTO service_meta(name,value) VALUES('vault_check',?)",(self.vault.encrypt(VAULT_CHECK).decode('ascii'),))
            else:
                try:valid=hmac.compare_digest(self.vault.decrypt(check['value'].encode('ascii')),VAULT_CHECK)
                except (InvalidToken,UnicodeError,TypeError):valid=False
                if not valid:raise ValueError('令牌加密密钥与数据库不匹配')
            create_tables(db)
            create_scoped_access_tables(db)
            create_installation_access_tables(db)
            if not had_outcomes:
                for row in db.execute("SELECT id,results,updated_at FROM tasks WHERE status IN ('completed','attention') ORDER BY updated_at,rowid"):
                    self._record_outcomes(db,row['id'],json.loads(row['results']),row['updated_at'])
            else:
                # Older releases held entire shops for item reviews. Only a final
                # report wrote the matching per-product history. A lease expiry did not.
                for row in db.execute("SELECT id,payload,results FROM tasks WHERE status='attention' AND hold=1 AND results<>'[]'").fetchall():
                    results=json.loads(row['results'])
                    if not item_review(json.loads(row['payload']),results):
                        continue
                    pending={(r['shopId'],r['productId']) for r in results if r['status']=='uncertain'}
                    saved=db.execute("SELECT shop_id,product_id FROM listing_outcomes WHERE task_id=? AND state='uncertain'",(row['id'],))
                    if pending.issubset(map(tuple,saved)):
                        db.execute("UPDATE tasks SET hold=0 WHERE id=?",(row['id'],))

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
        expire="""UPDATE tasks SET status='attention',hold=1,message=?,updated_at=?
                  WHERE status='running' AND lease_until<?"""
        params=('执行窗口失联，结果待核对',now,now)
        if self.closure:
            for row in db.execute(expire+" RETURNING id",params).fetchall():
                self.closure.finish_without_receipt(db,row['id'],now,pending_reason='lease_expired')
        else:
            db.execute(expire,params)

    def expire_due_tasks(self, db):
        now=int(self.now())
        if db.execute("SELECT 1 FROM tasks WHERE status='running' AND lease_until<? LIMIT 1",(now,)).fetchone():
            self._expire(db,now)

    @staticmethod
    def _review_results(db,row,payload,results):
        # On a worker error the closing report may be empty. Use only registered
        # attempts, never guess which products the worker picked from a group.
        scope=payload.get('closure')
        if scope and len(results)<sum(len(t['products']) for t in payload['targets']):
            seen={(r['shopId'],r['productId']) for r in results}
            for shop,product in db.execute("""SELECT shop_id,product_id FROM listing_closure_attempts
                    WHERE task_id=? AND worker_id=? AND library_base=? AND outcome NOT IN ('waiting','not_submitted')
                    ORDER BY rowid""",(row['id'],row['worker_id'],scope['libraryBase'])):
                if (shop,product) not in seen:
                    results.append({'shopId':shop,'productId':product,'status':'uncertain','message':'未收到明确结果'})
        if not any(r['status']=='uncertain' for r in results):
            return
        # A later receipt may confirm a product after the task has ended.
        base=scope['libraryBase'] if scope else payload.get('expectedLibraryBase')
        final={(r['shop_id'],r['product_id']):r['state'] for r in db.execute("""
            SELECT shop_id,product_id,json_extract(body,'$.status') AS state FROM listing_receipts
            WHERE remote_task_id=? AND worker_id=? AND revision=2 AND (? IS NULL OR library_base=?)""",
            (row['id'],row['worker_id'],base,base))}
        for item in results:
            state=final.get((item['shopId'],item['productId']))
            if item['status']=='uncertain' and state in ('vendor_success','failed'):
                item.update(status='success' if state=='vendor_success' else 'failed',message='已按后续回执确认')

    def task_view(self,row,db=None):
        payload=json.loads(row['payload'])
        results=json.loads(row['results'])
        if db is not None and self.closure and row['status']=='attention':
            self._review_results(db,row,payload,results)
        return {'taskId':row['id'],'requestId':row['request_id'],'status':row['status'],
                'saleType':payload['saleType'],'targets':payload['targets'],'allowRepeat':payload['allowRepeat'],
                'progress':json.loads(row['progress']),'results':results,
                'message':row['message'],'requiresReview':bool(row['hold']),'stopRequested':bool(row['stop_requested']),
                'createdAt':row['created_at'],'updatedAt':row['updated_at'],
                **({'closure':payload['closure']} if 'closure' in payload else {})}

    def create_worker(self, body):
        if not isinstance(body,dict) or set(body)!={'name'} or not clean_string(body.get('name'),80):
            raise ApiError(400,'请填写窗口名称')
        name=body['name'].strip()
        if not name: raise ApiError(400,'请填写窗口名称')
        worker_id=uuid.uuid4().hex; ai=token('ai'); pair=token('pair'); now=int(self.now())
        with self.connection() as db:
            cipher=self.vault.encrypt(ai.encode('ascii')).decode('ascii')
            db.execute('INSERT INTO workers(id,name,ai_hash,ai_cipher,pair_hash,pair_until,created_at) VALUES (?,?,?,?,?,?,?)',
                       (worker_id,name,digest(ai),cipher,digest(pair),now+PAIR_SECONDS,now))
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
                cipher=self.vault.encrypt(ai.encode('ascii')).decode('ascii')
                db.execute('UPDATE workers SET ai_hash=?,ai_cipher=?,pair_hash=?,pair_until=?,worker_hash=NULL,profile_id=NULL,last_seen=NULL WHERE id=?',
                           (digest(ai),cipher,digest(value),now+PAIR_SECONDS,worker_id))
                return {'workerId':worker_id,'aiToken':ai,'pairCode':value,'pairExpiresAt':now+PAIR_SECONDS}
            cipher=self.vault.encrypt(value.encode('ascii')).decode('ascii')
            db.execute('UPDATE workers SET ai_hash=?,ai_cipher=? WHERE id=?',(digest(value),cipher,worker_id))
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
            workers=[]
            for row in rows:
                ai=None
                if row['ai_cipher']:
                    try:ai=self.vault.decrypt(row['ai_cipher'].encode('ascii')).decode('ascii')
                    except (InvalidToken,UnicodeError,TypeError):raise ApiError(500,'Token 读取失败，请检查服务器密钥') from None
                    if not hmac.compare_digest(digest(ai),row['ai_hash']):raise ApiError(500,'Token 校验失败')
                workers.append({'workerId':row['id'],'name':row['name'],'paired':bool(row['worker_hash']),
                     'online':worker_online(row['last_seen'], now),'lastSeen':row['last_seen'],
                     'catalog':json.loads(row['catalog']),'aiToken':ai})
            return workers

    def submit(self, worker, body, *, expected_library_base=None):
        request_id,payload=validate_job(body)
        if expected_library_base is not None:payload['expectedLibraryBase']=expected_library_base
        serial=encoded(payload); fingerprint=digest(serial); now=int(self.now())
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE'); self._expire(db,now)
            if db.execute('SELECT 1 FROM task_batches WHERE worker_id=? AND request_id=?',(worker['id'],request_id)).fetchone():
                raise ApiError(409,'requestId 已用于批量任务')
            row=db.execute('SELECT * FROM tasks WHERE worker_id=? AND request_id=?',(worker['id'],request_id)).fetchone()
            if row:
                if row['payload_hash']!=fingerprint: raise ApiError(409,'requestId 已用于不同任务')
                return self.task_view(row,db),False
            current=db.execute('SELECT worker_hash,profile_id FROM workers WHERE id=? AND enabled=1',(worker['id'],)).fetchone()
            if not current or not current['worker_hash'] or not current['profile_id']:
                raise ApiError(409,'窗口尚未接入，无法派发新任务')
            task_id=uuid.uuid4().hex
            db.execute("INSERT INTO tasks(id,worker_id,request_id,payload_hash,payload,status,created_at,updated_at) VALUES (?,?,?,?,?,'queued',?,?)",
                       (task_id,worker['id'],request_id,fingerprint,serial,now,now))
            row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
        return self.task_view(row),True

    def submit_batch(self,worker,body,*,expected_library_base=None):
        closure=self.closure
        closed_loop = closure is not None and isinstance(body,dict) and 'closure' in body
        if closed_loop and self.packages is not None:
            with self.connection() as db:
                request_id,payload=closure.validate_batch(body,
                    package_for=lambda *scope:self.packages.for_dispatch(db,worker['id'],*scope))
        else:
            validator=closure.validate_batch if closed_loop else validate_job
            request_id,payload=validator(body)
        if expected_library_base is not None:payload['expectedLibraryBase']=expected_library_base
        fingerprint=digest(encoded(payload)); now=int(self.now())
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._expire(db,now)
            if db.execute('SELECT 1 FROM tasks WHERE worker_id=? AND request_id=?',(worker['id'],request_id)).fetchone():
                raise ApiError(409,'requestId 已用于单个任务')
            existing=db.execute('SELECT * FROM task_batches WHERE worker_id=? AND request_id=?',(worker['id'],request_id)).fetchone()
            if existing:
                if existing['payload_hash']!=fingerprint:raise ApiError(409,'requestId 已用于不同批量任务')
                rows=[db.execute('SELECT * FROM tasks WHERE id=? AND worker_id=?',(task_id,worker['id'])).fetchone()
                      for task_id in json.loads(existing['task_ids'])]
                if any(row is None for row in rows):raise ApiError(500,'批量任务记录不完整')
                return {'tasks':[self.task_view(row,db) for row in rows]},False
            current=db.execute('SELECT worker_hash,profile_id FROM workers WHERE id=? AND enabled=1',(worker['id'],)).fetchone()
            if not current or not current['worker_hash'] or not current['profile_id']:
                raise ApiError(409,'窗口尚未接入，无法派发新任务')
            rows=[];task_ids=[]
            for target in payload['targets']:
                group=target['groupId'];candidates=payload['candidates']
                child={'saleType':payload['saleType'],'targets':[target],'allowRepeat':payload['allowRepeat'],
                       'candidates':{group:candidates[group]} if group in candidates else {}}
                if expected_library_base is not None:child['expectedLibraryBase']=expected_library_base
                if closed_loop:
                    child['closure']=payload['closure']
                    child['candidates']={group:[item['productId'] for item in target['products']]}
                    if any('packageId' in item for item in target['products']):
                        child['listingPackageVersion']=1
                serial=encoded(child);child_request='batch.'+digest(request_id+'\0'+target['shopId']);task_id=uuid.uuid4().hex
                if db.execute('SELECT 1 FROM tasks WHERE worker_id=? AND request_id=?',(worker['id'],child_request)).fetchone():
                    raise ApiError(409,'批量任务编号已存在')
                db.execute("INSERT INTO tasks(id,worker_id,request_id,payload_hash,payload,status,created_at,updated_at) VALUES (?,?,?,?,?,'queued',?,?)",
                           (task_id,worker['id'],child_request,digest(serial),serial,now,now))
                if closed_loop:
                    closure.assign(db,worker['id'],payload['closure'],target,payload['saleType'],task_id)
                rows.append(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone());task_ids.append(task_id)
            db.execute('INSERT INTO task_batches(worker_id,request_id,payload_hash,task_ids,created_at) VALUES (?,?,?,?,?)',
                       (worker['id'],request_id,fingerprint,encoded(task_ids),now))
        return {'tasks':[self.task_view(row) for row in rows]},True

    def get_task(self,worker_id,task_id):
        if not HEX_ID.fullmatch(task_id): raise ApiError(404,'任务不存在')
        with self.connection() as db:
            self._expire(db,int(self.now()))
            if worker_id is None:
                row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
            else:
                row=db.execute('SELECT * FROM tasks WHERE id=? AND worker_id=?',(task_id,worker_id)).fetchone()
            if not row: raise ApiError(404,'任务不存在')
            return self.task_view(row,db)

    def recent_tasks(self,worker_id=None):
        with self.connection() as db:
            self._expire(db,int(self.now()))
            if worker_id:
                rows=db.execute('SELECT * FROM tasks WHERE worker_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100',(worker_id,))
            else:
                rows=db.execute('SELECT * FROM tasks ORDER BY created_at DESC,rowid DESC LIMIT 100')
            recent=[]
            for row in rows:
                task=self.task_view(row,db);summary={}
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
            else:
                db.execute('UPDATE workers SET last_seen=?,catalog=? WHERE id=?',(now,encoded(catalog),worker['id']))
                if self.closure:self.closure.policy.sync_catalog(db,worker['id'],catalog)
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
        if not isinstance(body,dict) or set(body)-{'profileId','parallel','busyShops','closureVersion','listingPackageVersion','scopedLibraryVersion'} or 'profileId' not in body:
            raise ApiError(400,'领取信息无效')
        closure_version=body.get('closureVersion',0)
        if type(closure_version) is not int or closure_version not in (0,1):
            raise ApiError(400,'闭环接收版本无效')
        package_version=body.get('listingPackageVersion',0)
        if type(package_version) is not int or package_version not in (0,1) or package_version>closure_version:
            raise ApiError(400,'资料包接收版本无效')
        scoped_version=body.get('scopedLibraryVersion',0)
        if type(scoped_version) is not int or scoped_version not in (0,1):
            raise ApiError(400,'领取信息无效')
        parallel=body.get('parallel',False)
        busy_shops=body.get('busyShops',[])
        if type(parallel) is not bool or not isinstance(busy_shops,list) or len(busy_shops)>100 or \
           any(not isinstance(shop,str) or not shop.isdigit() or len(shop)>32 for shop in busy_shops):
            raise ApiError(400,'领取信息无效')
        if not parallel and (busy_shops or closure_version): raise ApiError(400,'领取信息无效')
        now=int(self.now()); lease=token('lease')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._expire(db,now);self._check_worker(db,worker,body['profileId'])
            db.execute('UPDATE workers SET last_seen=? WHERE id=?',(now,worker['id']))
            running=db.execute("SELECT * FROM tasks WHERE worker_id=? AND (status='running' OR hold=1) ORDER BY created_at,rowid",(worker['id'],)).fetchall()
            if running and not parallel: return {'task':None,'blocked':self.task_view(running[0])}
            if parallel:
                occupied=set(busy_shops)
                for active in running:
                    occupied.update(str(target['shopId']) for target in json.loads(active['payload'])['targets'])
                global_occupied=set(occupied)
                for active in db.execute("SELECT payload FROM tasks WHERE worker_id<>? AND (status='running' OR hold=1)",(worker['id'],)):
                    global_occupied.update(str(target['shopId']) for target in json.loads(active['payload'])['targets'])
                queued=db.execute("""SELECT * FROM tasks WHERE worker_id=? AND status='queued'
                                     AND (?=1 OR json_type(payload,'$.closure') IS NULL)
                                     AND (?=1 OR json_type(payload,'$.listingPackageVersion') IS NULL)
                                     AND (?=1 OR json_type(payload,'$.expectedLibraryBase') IS NULL) ORDER BY created_at,rowid""",
                                  (worker['id'],closure_version,package_version if self.packages is not None else 0,scoped_version))
                row=None
                for candidate in queued:
                    shops={str(target['shopId']) for target in json.loads(candidate['payload'])['targets']}
                    # A larger legacy batch may still run by itself; its own
                    # worker already limits the number of stores in flight.
                    fits=len(occupied | shops)<=50 or (not occupied and len(shops)>50)
                    if shops.isdisjoint(global_occupied) and fits:
                        row=candidate;break
            else:
                row=db.execute("""SELECT * FROM tasks WHERE worker_id=? AND status='queued'
                                  AND json_type(payload,'$.closure') IS NULL
                                  AND (?=1 OR json_type(payload,'$.expectedLibraryBase') IS NULL) ORDER BY created_at,rowid LIMIT 1""",
                               (worker['id'],scoped_version)).fetchone()
            if not row: return {'task':None}
            payload=json.loads(row['payload'])
            if payload.get('listingPackageVersion')==1:
                try:self.packages.hydrate(db,worker['id'],payload)
                except ApiError as error:
                    db.execute("UPDATE tasks SET status='attention',message=?,updated_at=? WHERE id=?",
                               (error.message,now,row['id']))
                    self.closure.finish_without_receipt(db,row['id'],now,not_submitted='package_unavailable')
                    return {'task':None}
            db.execute("UPDATE tasks SET status='running',lease_hash=?,lease_until=?,updated_at=? WHERE id=?",
                       (digest(lease),now+LEASE_SECONDS,now,row['id']))
            return {'task':{'taskId':row['id'],'payload':payload,'lease':lease,'sequence':0}}

    _results = staticmethod(clean_results)

    @staticmethod
    def _record_outcomes(db,task_id,results,now):
        for item in results:
            shop,product,state=item['shopId'],item['productId'],item['status']
            if state in ('success','uncertain'):
                db.execute('''INSERT INTO listing_outcomes(shop_id,product_id,state,task_id,updated_at) VALUES (?,?,?,?,?)
                  ON CONFLICT(shop_id,product_id) DO UPDATE SET state=excluded.state,task_id=excluded.task_id,updated_at=excluded.updated_at''',
                  (shop,product,state,task_id,now))
            elif state=='failed':
                db.execute("DELETE FROM listing_outcomes WHERE shop_id=? AND product_id=? AND state='uncertain' AND task_id=?",(shop,product,task_id))

    def update(self,worker,task_id,body):
        if not HEX_ID.fullmatch(task_id) or not isinstance(body,dict) or set(body)-{
            'profileId','lease','sequence','status','progress','results','message','requiresReview','notSubmitted'}:
            raise ApiError(400,'任务状态格式无效')
        profile,lease,seq=body.get('profileId'),body.get('lease'),body.get('sequence')
        status=body.get('status');progress=body.get('progress',{});message=body.get('message','')
        review=body.get('requiresReview',False)
        not_submitted=body.get('notSubmitted',False)
        if not clean_string(lease,128) or type(seq) is not int or not 1<=seq<=1_000_000_000 or \
           status not in ('running','completed','attention') or not isinstance(progress,dict) or \
           len(encoded(progress))>20000 or not isinstance(message,str) or len(message)>500 or type(review) is not bool or \
           type(not_submitted) is not bool:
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
            payload=json.loads(row['payload'])
            if 'notSubmitted' in body and ('closure' not in payload or status!='attention' or review or results):
                raise ApiError(400,'仅能确认未启动的闭环任务未提交')
            allowed={target['shopId'] for target in payload['targets']}
            if any(item['shopId'] not in allowed for item in results):
                raise ApiError(400,'商品结果不属于任务店铺')
            if 'closure' in payload:
                targets={(target['shopId'],item['productId']) for target in payload['targets'] for item in target['products']}
                reported={(item['shopId'],item['productId']) for item in results}
                if len(reported)!=len(results) or reported-targets or (status=='completed' and reported!=targets):
                    raise ApiError(400,'商品结果与闭环派单范围不一致')
            if seq==row['sequence'] and row['update_hash']==update_hash: return self.task_view(row,db)
            if seq<=row['sequence']: raise ApiError(409,'任务状态已更新')
            if row['status'] not in ('running','attention') or (row['status']=='attention' and not row['hold']):
                raise ApiError(409,'任务已经结束')
            # A timed-out lease remains visibly uncertain until a terminal result arrives.
            effective='attention' if row['status']=='attention' and status=='running' else status
            # A terminal report ends the execution. For exact assignments missing
            # receipts become pending per product in the same transaction below.
            exact=self.closure is not None and 'closure' in payload
            accounted=status=='attention' and (exact or not_submitted or item_review(payload,results))
            hold=int(effective=='attention' and not accounted and (review or row['hold']))
            reason=row['message'] if effective=='attention' and status=='running' else message
            db.execute('UPDATE tasks SET status=?,progress=?,results=?,message=?,hold=?,sequence=?,update_hash=?,lease_until=?,updated_at=? WHERE id=?',
                       (effective,encoded(progress),encoded(results),reason,hold,seq,update_hash,now+LEASE_SECONDS,now,task_id))
            if status!='running' and exact:
                not_submitted_reason='stopped_before_submit' if row['stop_requested'] else 'preparation_not_started'
                self.closure.finish_without_receipt(db,task_id,now,results=results if row['stop_requested'] else (),
                    not_submitted=not_submitted_reason if not_submitted else False)
            view=self.task_view(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone(),db)
            if status!='running':
                self._record_outcomes(db,task_id,view['results'],now)
            return view

    def listing_history(self,worker,body,*,policy=None,for_ai=False,expected_base=None):
        """Unify local/remote, old/current windows and ordinary/exact assignments.
        Missing evidence never proves that the product was not sold on the platform.
        """
        required={'shopId','productIds'} if for_ai else {'profileId','shopId','productIds'}
        allowed=required if for_ai else required|{'libraryBase'}
        if not isinstance(body,dict) or not required<=set(body)<=allowed:
            raise ApiError(400,'上架记录查询格式无效')
        shop,products=body['shopId'],body['productIds']
        if not isinstance(shop,str) or not re.fullmatch(r'[0-9]{1,32}',shop) or not isinstance(products,list) or \
           not 1<=len(products)<=1000 or any(not isinstance(item,str) or not PRODUCT_ID.fullmatch(item) for item in products):
            raise ApiError(400,'上架记录查询格式无效')
        products=list(dict.fromkeys(products))
        with self.connection() as db:
            db.execute("BEGIN")
            current=self._check_worker(db,worker,worker['profile_id'] if for_ai else body['profileId'])
            catalog=json.loads(current['catalog'])
            base=catalog.get('libraryBase') if policy else None
            if for_ai:
                if not base or (expected_base and expected_base!=base) or not any(s['id']==shop and s['enabled'] for s in catalog.get('shops',[])) or \
                   not policy.allows_new(worker['id'],base,shop):
                    raise ApiError(403,'没有此窗口的商品库或店铺权限')
            else:
                if 'libraryBase' in body:
                    from receipt_contract import library_base
                    base=library_base(body['libraryBase'])
                if not base and policy:
                    scopes=[key for key,shops in policy.scopes(worker['id']).items() if shop in shops]
                    if len(scopes)>1:raise ApiError(409,'请指定当前商品库')
                    if scopes:base=scopes[0]
                if base and (not policy or not policy.allows(worker['id'],base,shop)):
                    raise ApiError(403,'没有该商品库或店铺的回执范围')
            states=self._listing_evidence(db,base,shop,products)
        if for_ai:
            return {'shopId':shop,'items':[{'productId':p,'state':states.get(p,'no_record')} for p in products]}
        return {'items':[{'productId':p,'state':'uncertain' if states[p]=='uncertain' else 'success'}
                         for p in products if states.get(p) not in (None,'failed')]}

    def begin_listing(self,db,worker,lease,listing):
        from receipt_contract import library_base
        if not isinstance(listing,dict) or set(listing)!={'libraryBase','shopId','productId','allowRepeat'}:
            raise ApiError(400,'上架核对信息无效')
        base=library_base(listing['libraryBase'])
        shop,product,repeat=listing['shopId'],listing['productId'],listing['allowRepeat']
        if not isinstance(shop,str) or not re.fullmatch(r'[0-9]{1,32}',shop) or type(repeat) is not bool or \
           not isinstance(product,str) or not PRODUCT_ID.fullmatch(product):
            raise ApiError(400,'上架核对信息无效')
        if not self.closure or not self.closure.policy.allows_new(worker['id'],base,shop):
            raise ApiError(403,'此窗口未授权该商品库或店铺')
        state=self._listing_evidence(db,base,shop,[product]).get(product)
        if state not in (None,'failed') and (not repeat or state=='uncertain'):
            return False
        db.execute("""INSERT INTO listing_writes_v1(library_base,shop_id,product_id,lease_id)
            VALUES(?,?,?,?) ON CONFLICT(library_base,shop_id,product_id)
            DO UPDATE SET lease_id=excluded.lease_id""",(base,shop,product,lease))
        return True

    @staticmethod
    def _listing_evidence(db,base,shop,products):
        slots=','.join('?' for _ in products)
        states={}
        priority={'failed':1,'success':2,'draft_saved':3,'warehouse_saved':4,'published':5,'uncertain':6}
        def add(product,state):
            if priority[state]>priority.get(states.get(product),0):states[product]=state

        # Only a receipt for the very same submission can supersede its provisional outcome.
        reconciled=set()
        if base:
            rows=db.execute(f"""SELECT product_id,remote_task_id,outcome,json_extract(body,'$.status'),
                                   json_extract(body,'$.reasonCode') FROM listing_receipts
                 WHERE library_base=? AND shop_id=? AND product_id IN ({slots})""",[base,shop,*products])
            for product,task,outcome,status,reason in rows:
                if status=='vendor_success':
                    add(product,'success' if outcome=='pending' else outcome)
                elif status=='failed':
                    add(product,'failed')
                elif reason not in ('carrier_waiting','existing_listing_pending'):
                    add(product,'uncertain')
                if task:reconciled.add((product,task))
            for product, in db.execute(f"""SELECT product_id FROM listing_closure_attempts
                    WHERE library_base=? AND shop_id=? AND product_id IN ({slots})
                    AND outcome='pending' AND revision=0""",[base,shop,*products]):
                add(product,'uncertain')
            for product,lease in db.execute(f"""SELECT product_id,lease_id FROM listing_writes_v1
                    WHERE library_base=? AND shop_id=? AND product_id IN ({slots})""",[base,shop,*products]):
                add(product,'uncertain' if lease else 'success')
            for product, in db.execute(f"""SELECT product_id FROM listing_trace_products
                    WHERE library_base=? AND platform_shop_id=(
                        SELECT platform_shop_id FROM listing_trace_shops WHERE shop_id=?)
                    AND product_id IN ({slots})""",[base,shop,*products]):
                add(product,'success')
        # Legacy records have no library field. Keep them by exact JST shop and
        # library product ID, never by name, group, seller offer or source Douyin ID.
        rows=db.execute(f"""SELECT o.product_id,o.state,o.task_id,
                       coalesce(json_extract(t.payload,'$.closure.libraryBase'),
                                json_extract(t.payload,'$.expectedLibraryBase'))
                       FROM listing_outcomes o LEFT JOIN tasks t ON t.id=o.task_id
                       WHERE o.shop_id=? AND o.product_id IN ({slots})""",[shop,*products])
        for product,state,task,source in rows:
            if base and source and source!=base:continue
            if state=='uncertain' and (product,task) in reconciled:continue
            add(product,state)
        return states

    def acknowledge(self,task_id):
        if not HEX_ID.fullmatch(task_id): raise ApiError(404,'任务不存在')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE');self._expire(db,int(self.now()))
            row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
            if not row or row['status']!='attention' or not row['hold']: raise ApiError(409,'任务无需核对')
            db.execute('UPDATE tasks SET hold=0,updated_at=? WHERE id=?',(int(self.now()),task_id))
            return self.task_view(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone())

    def _cancel_queued(self,db,task_id):
        now=int(self.now())
        db.execute("UPDATE tasks SET status='cancelled',message='已取消',updated_at=? WHERE id=?",(now,task_id))
        if self.closure:
            self.closure.finish_without_receipt(db,task_id,now,not_submitted='cancelled_before_claim')

    def cancel(self,task_id,worker_id=None):
        if not HEX_ID.fullmatch(task_id): raise ApiError(404,'任务不存在')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
            if not row or (worker_id and row['worker_id']!=worker_id): raise ApiError(404,'任务不存在')
            if row['status']!='queued': raise ApiError(409,'任务已领取，不能取消排队')
            self._cancel_queued(db,task_id)
            return self.task_view(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone())

    def request_stop(self,task_id,worker_id=None):
        if not HEX_ID.fullmatch(task_id): raise ApiError(404,'任务不存在')
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone()
            if not row or (worker_id and row['worker_id']!=worker_id): raise ApiError(404,'任务不存在')
            if row['status']=='queued':
                self._cancel_queued(db,task_id)
            elif row['status']=='running' or (row['status']=='attention' and row['hold']):
                db.execute('UPDATE tasks SET stop_requested=1,updated_at=? WHERE id=?',(int(self.now()),task_id))
            else: raise ApiError(409,'任务已经结束')
            return self.task_view(db.execute('SELECT * FROM tasks WHERE id=?',(task_id,)).fetchone())
