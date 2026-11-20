"""Independent relay for listing jobs. It never receives vendor or product-library credentials."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from cryptography.fernet import Fernet, InvalidToken

API = '/listing-api/v1'
ADMIN = '/listing/admin'
HEX_ID = re.compile(r'^[a-f0-9]{32}$')
GUID = re.compile(r'^[a-f0-9-]{36}$', re.I)
REQUEST_ID = re.compile(r'^[A-Za-z0-9.-]{8,128}$')
PRODUCT_ID = re.compile(r'^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$', re.I)
MAX_BODY = 512_000
# A terminal batch may contain thousands of individual product errors. Keep
# other endpoints small; only an authenticated worker may send this body.
MAX_RESULT_BODY = 48 * 1024 * 1024
LEASE_SECONDS = 120
PAIR_SECONDS = 900
PUBLIC_DIR = Path(__file__).resolve().parent / 'web'
VAULT_CHECK = b'listing-relay-vault-v1'


class ApiError(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


def token(role):
    return 'lst_' + role + '_' + secrets.token_urlsafe(32)


def digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def clean_string(value, limit):
    return isinstance(value, str) and 0 < len(value) <= limit and not re.search(r'[\r\n\x00-\x1f]', value)


def redact(value):
    value=re.sub(r'pdc_[A-Za-z0-9_-]+', '[隐藏]', value)
    value=re.sub(r'Bearer\s+\S+', '[隐藏]', value, flags=re.I)
    value=re.sub(r'(?:set-)?cookie\s*[:=][^\r\n]*', '[隐藏]', value, flags=re.I)
    return re.sub(r'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '[隐藏]', value)


def clean_progress(value):
    if not isinstance(value,dict): raise ApiError(400,'任务进度格式无效')
    text_keys={'phase','shopId','shopName','current'}
    number_keys={'completed','total','success','failed','uncertain','deferred'}
    if set(value)-(text_keys|number_keys): raise ApiError(400,'任务进度字段无效')
    for key,item in value.items():
        if key in text_keys:
            if not isinstance(item,str) or len(item)>200: raise ApiError(400,'任务进度格式无效')
        elif type(item) is not int or not 0<=item<=100000: raise ApiError(400,'任务进度格式无效')
    return {key:redact(item) if isinstance(item,str) else item for key,item in value.items()}


def validate_job(body):
    if not isinstance(body, dict) or set(body) - {'requestId', 'saleType', 'targets', 'allowRepeat', 'candidates'}:
        raise ApiError(400, '任务格式无效')
    request_id = body.get('requestId')
    if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
        raise ApiError(400, 'requestId 格式无效')
    sale_type = body.get('saleType')
    if type(sale_type) is not int or sale_type not in (0, 1, 2):
        raise ApiError(400, '请选择有效的上架方式')
    repeat = body.get('allowRepeat', False)
    if type(repeat) is not bool:
        raise ApiError(400, 'allowRepeat 必须是布尔值')
    targets = body.get('targets')
    if not isinstance(targets, list) or not 1 <= len(targets) <= 100:
        raise ApiError(400, 'targets 必须包含 1 至 100 家店铺')
    normalized, shops, groups = [], set(), set()
    for target in targets:
        if not isinstance(target, dict) or set(target) - {'shopId', 'groupId', 'freightId', 'count'}:
            raise ApiError(400, '店铺参数无效')
        shop, group, freight = target.get('shopId'), target.get('groupId'), target.get('freightId')
        if not isinstance(shop, str) or not re.fullmatch(r'\d{1,32}', shop):
            raise ApiError(400, 'shopId 必须是字符串数字')
        if not isinstance(group, str) or not GUID.fullmatch(group):
            raise ApiError(400, 'groupId 格式无效')
        if not isinstance(freight, str) or not re.fullmatch(r'\d{1,32}', freight):
            raise ApiError(400, 'freightId 必须是字符串数字')
        count = target.get('count')
        if count is not None and (type(count) is not int or not 1 <= count <= 10000):
            raise ApiError(400, 'count 必须为正整数或空')
        if shop in shops:
            raise ApiError(400, '店铺重复')
        shops.add(shop); groups.add(group)
        normalized.append({'shopId': shop, 'groupId': group, 'freightId': freight, 'count': count})
    candidates = body.get('candidates', {})
    if not isinstance(candidates, dict) or any(key not in groups for key in candidates):
        raise ApiError(400, '候选商品分组无效')
    safe_candidates = {}
    for group, values in candidates.items():
        if not isinstance(values, list) or not 1 <= len(values) <= 1000 or any(
            not isinstance(value, str) or not PRODUCT_ID.fullmatch(value) for value in values
        ) or len(set(values)) != len(values):
            raise ApiError(400, '候选商品 ID 无效或重复')
        safe_candidates[group] = values
    return request_id, {'saleType': sale_type, 'targets': normalized,
                        'allowRepeat': repeat, 'candidates': safe_candidates}


class Store:
    def __init__(self, filename, *, token_key, now=time.time):
        self.filename, self.now = str(filename), now
        try:
            self.vault=Fernet(token_key.encode('ascii') if isinstance(token_key,str) else token_key)
        except (ValueError,TypeError,UnicodeError):
            raise ValueError('令牌加密密钥无效') from None
        Path(self.filename).parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.execute('PRAGMA journal_mode=WAL')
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
                CREATE TABLE IF NOT EXISTS service_meta(name TEXT PRIMARY KEY, value TEXT NOT NULL);
            ''')
            db.execute('BEGIN IMMEDIATE')
            columns={row['name'] for row in db.execute('PRAGMA table_info(workers)')}
            if 'ai_cipher' not in columns:db.execute('ALTER TABLE workers ADD COLUMN ai_cipher TEXT')
            check=db.execute("SELECT value FROM service_meta WHERE name='vault_check'").fetchone()
            if check is None:
                db.execute("INSERT INTO service_meta(name,value) VALUES('vault_check',?)",
                           (self.vault.encrypt(VAULT_CHECK).decode('ascii'),))
            else:
                try: valid=hmac.compare_digest(self.vault.decrypt(check['value'].encode('ascii')),VAULT_CHECK)
                except (InvalidToken,UnicodeError,TypeError): valid=False
                if not valid:raise ValueError('令牌加密密钥与数据库不匹配')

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
                     'online':bool(row['last_seen'] and now-row['last_seen']<90),'lastSeen':row['last_seen'],
                     'catalog':json.loads(row['catalog']),'aiToken':ai})
            return workers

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

    @staticmethod
    def _catalog(value):
        if not isinstance(value,dict) or set(value)-{'shops','groups','freights','selected'}:
            raise ApiError(400,'窗口资料格式无效')
        shops=value.get('shops',[]); groups=value.get('groups',[]); freights=value.get('freights',{})
        selected=value.get('selected',[])
        if not isinstance(shops,list) or len(shops)>500 or not isinstance(groups,list) or len(groups)>1000 or \
           not isinstance(freights,dict) or len(freights)>500 or not isinstance(selected,list) or len(selected)>100:
            raise ApiError(400,'窗口资料过多')
        safe_shops=[];safe_groups=[];safe_freights={};safe_selected=[]
        for row in shops:
            if not isinstance(row,dict) or set(row)-{'id','name','enabled'} or not re.fullmatch(r'\d{1,32}',str(row.get('id',''))) or \
               not clean_string(row.get('name'),100) or type(row.get('enabled',True)) is not bool:
                raise ApiError(400,'店铺资料无效')
            safe_shops.append({'id':str(row['id']),'name':row['name'],'enabled':row.get('enabled',True)})
        for row in groups:
            if not isinstance(row,dict) or set(row)-{'id','name','count'} or not isinstance(row.get('id'),str) or \
               not GUID.fullmatch(row['id']) or not clean_string(row.get('name'),100) or \
               type(row.get('count',0)) is not int or not 0<=row.get('count',0)<=10_000_000:
                raise ApiError(400,'分组资料无效')
            safe_groups.append({'id':row['id'],'name':row['name'],'count':row.get('count',0)})
        for shop,items in freights.items():
            if not re.fullmatch(r'\d{1,32}',str(shop)) or not isinstance(items,list) or len(items)>500:
                raise ApiError(400,'运费模板资料无效')
            safe=[]
            for row in items:
                if not isinstance(row,dict) or set(row)-{'id','name'} or not re.fullmatch(r'\d{1,32}',str(row.get('id',''))) or \
                   not clean_string(row.get('name'),100): raise ApiError(400,'运费模板资料无效')
                safe.append({'id':str(row['id']),'name':row['name']})
            safe_freights[str(shop)]=safe
        for row in selected:
            if not isinstance(row,dict) or set(row)-{'shopId','groupId','freightId'} or \
               not re.fullmatch(r'\d{1,32}',str(row.get('shopId',''))) or \
               not isinstance(row.get('groupId'),str) or not GUID.fullmatch(row['groupId']) or \
               not re.fullmatch(r'\d{1,32}',str(row.get('freightId',''))):
                raise ApiError(400,'已选配置无效')
            safe_selected.append({'shopId':str(row['shopId']),'groupId':row['groupId'],'freightId':str(row['freightId'])})
        return {'shops':safe_shops,'groups':safe_groups,'freights':safe_freights,'selected':safe_selected}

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

    @staticmethod
    def _results(rows):
        if not isinstance(rows,list) or len(rows)>10000: raise ApiError(400,'任务结果格式无效')
        safe=[];states={'success','failed','uncertain','deferred','queued'}
        for row in rows:
            if not isinstance(row,dict) or set(row)-{'shopId','shopName','productId','title','status','message','result'}:
                raise ApiError(400,'商品结果格式无效')
            shop=str(row.get('shopId',''));product=str(row.get('productId',''));status=row.get('status')
            if not re.fullmatch(r'\d{1,32}',shop) or not PRODUCT_ID.fullmatch(product) or status not in states:
                raise ApiError(400,'商品结果格式无效')
            title=row.get('title','');name=row.get('shopName','');message=row.get('message','');result=row.get('result')
            if not all(isinstance(x,str) and len(x)<=limit for x,limit in ((title,300),(name,100),(message,500))):
                raise ApiError(400,'商品结果字段过长')
            if result is not None:
                if not isinstance(result,dict) or set(result)-{'productId','verifiedByLog'}:
                    raise ApiError(400,'商品结果字段无效')
                if ('productId' in result and (not isinstance(result['productId'],str) or len(result['productId'])>128)) or \
                   ('verifiedByLog' in result and type(result['verifiedByLog']) is not bool):
                    raise ApiError(400,'商品结果字段无效')
                result={key:redact(value) if isinstance(value,str) else value for key,value in result.items()}
            safe.append({'shopId':shop,'shopName':redact(name),'productId':product,'title':redact(title),
                         'status':status,'message':redact(message),'result':result})
        return safe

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


def make_handler(store,admin_key,public_origin):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_):
            pass  # Never log bearer tokens, pairing codes or product payloads.

        def respond(self,code,body,content_type='application/json; charset=utf-8'):
            data=body if isinstance(body,bytes) else encoded(body).encode('utf-8')
            self.send_response(code)
            self.send_header('Content-Type',content_type)
            self.send_header('Cache-Control','no-store')
            self.send_header('X-Content-Type-Options','nosniff')
            self.send_header('X-Frame-Options','DENY')
            self.send_header('Referrer-Policy','no-referrer')
            self.send_header('Content-Security-Policy',"default-src 'self'; base-uri 'none'; frame-ancestors 'none'")
            self.send_header('Content-Length',str(len(data)))
            self.end_headers();self.wfile.write(data)

        def admin(self,write=False):
            supplied=self.headers.get('X-Listing-Admin-Key','')
            if not hmac.compare_digest(supplied.encode('utf-8'),admin_key.encode('utf-8')):
                raise ApiError(401,'管理页面未授权')
            if write and self.headers.get('Origin','')!=public_origin:
                raise ApiError(403,'请求来源无效')

        def auth(self,role):
            value=self.headers.get('Authorization','')
            if not value.startswith('Bearer '): raise ApiError(401,'未授权')
            return store.authenticate(value[7:],role)

        def body(self,limit=MAX_BODY):
            if self.headers.get_content_type()!='application/json': raise ApiError(415,'需要 application/json')
            try: length=int(self.headers.get('Content-Length','0'))
            except ValueError: raise ApiError(400,'请求长度无效') from None
            if not 0<length<=limit: raise ApiError(413,'请求长度无效')
            try: return json.loads(self.rfile.read(length))
            except (UnicodeDecodeError,ValueError): raise ApiError(400,'JSON 格式无效') from None

        def dispatch(self):
            path=urlsplit(self.path).path
            if path in ('/listing/','/listing/app.js','/listing/style.css') and self.command=='GET':
                self.admin()
                name={'/listing/':'index.html','/listing/app.js':'app.js','/listing/style.css':'style.css'}[path]
                typ={'index.html':'text/html; charset=utf-8','app.js':'text/javascript; charset=utf-8',
                     'style.css':'text/css; charset=utf-8'}[name]
                return 200,(PUBLIC_DIR/name).read_bytes(),typ
            if path.startswith(ADMIN+'/'):
                self.admin(write=self.command!='GET')
                if self.command=='GET' and path==ADMIN+'/config':
                    return 200,{'base':public_origin+API,'page':public_origin+'/listing/'},None
                if self.command=='GET' and path==ADMIN+'/workers':return 200,{'workers':store.workers()},None
                if self.command=='POST' and path==ADMIN+'/workers':return 201,store.create_worker(self.body()),None
                if self.command=='GET' and path==ADMIN+'/tasks':return 200,{'tasks':store.recent_tasks()},None
                match=re.fullmatch(re.escape(ADMIN)+r'/tasks/([a-f0-9]{32})',path)
                if self.command=='GET' and match:return 200,store.get_task(None,match.group(1)),None
                match=re.fullmatch(re.escape(ADMIN)+r'/workers/([a-f0-9]{32})/(pair|rotate-ai)',path)
                if self.command=='POST' and match:
                    if self.body()!={}:raise ApiError(400,'请求格式无效')
                    return 200,store.rotate(match.group(1),'pair' if match.group(2)=='pair' else 'ai'),None
                match=re.fullmatch(re.escape(ADMIN)+r'/tasks/([a-f0-9]{32})/acknowledge',path)
                if self.command=='POST' and match:
                    if self.body()!={}:raise ApiError(400,'请求格式无效')
                    return 200,store.acknowledge(match.group(1)),None
                match=re.fullmatch(re.escape(ADMIN)+r'/tasks/([a-f0-9]{32})/cancel',path)
                if self.command=='POST' and match:
                    if self.body()!={}:raise ApiError(400,'请求格式无效')
                    return 200,store.cancel(match.group(1)),None
                raise ApiError(404,'接口不存在')
            if self.command=='GET' and path==API+'/health':return 200,{'ok':True},None
            if self.command=='POST' and path==API+'/worker/pair':return 200,store.pair(self.body()),None
            if self.command=='POST' and path==API+'/worker/heartbeat':return 200,store.heartbeat(self.auth('worker'),self.body()),None
            if self.command=='POST' and path==API+'/worker/claim':return 200,store.claim(self.auth('worker'),self.body()),None
            match=re.fullmatch(re.escape(API)+r'/worker/tasks/([a-f0-9]{32})',path)
            if self.command=='POST' and match:return 200,store.update(self.auth('worker'),match.group(1),self.body(MAX_RESULT_BODY)),None
            if self.command=='POST' and path==API+'/tasks':
                task,created=store.submit(self.auth('ai'),self.body())
                return (202 if created else 200),task,None
            if self.command=='GET' and path==API+'/tasks':
                worker=self.auth('ai');return 200,{'tasks':store.recent_tasks(worker['id'])},None
            match=re.fullmatch(re.escape(API)+r'/tasks/([a-f0-9]{32})/cancel',path)
            if self.command=='POST' and match:
                worker=self.auth('ai')
                if self.body()!={}:raise ApiError(400,'请求格式无效')
                return 200,store.cancel(match.group(1),worker['id']),None
            match=re.fullmatch(re.escape(API)+r'/tasks/([a-f0-9]{32})',path)
            if self.command=='GET' and match:
                worker=self.auth('ai');return 200,store.get_task(worker['id'],match.group(1)),None
            if self.command=='GET' and path==API+'/catalog':
                worker=self.auth('ai');now=int(store.now())
                return 200,{'workerId':worker['id'],'name':worker['name'],
                            'online':bool(worker['last_seen'] and now-worker['last_seen']<90),
                            'lastSeen':worker['last_seen'],'catalog':json.loads(worker['catalog'])},None
            raise ApiError(404,'接口不存在')

        def run_api(self):
            try:
                code,body,content_type=self.dispatch()
            except ApiError as error:
                code,body,content_type=error.status,{'error':error.message},None
            except Exception:
                code,body,content_type=500,{'error':'服务内部错误'},None
            self.respond(code,body,content_type or 'application/json; charset=utf-8')

        do_GET=run_api
        do_POST=run_api
    return Handler


def main():
    admin_key=os.environ.get('LISTING_PROXY_SECRET','')
    token_key=os.environ.get('LISTING_TOKEN_KEY','')
    origin=os.environ.get('LISTING_PUBLIC_ORIGIN','https://pdc.mysiyuai.top').rstrip('/')
    parsed=urlsplit(origin)
    if len(admin_key)<32 or parsed.scheme!='https' or not parsed.netloc or parsed.path or parsed.query or parsed.fragment:
        raise SystemExit('需要独立代理密钥和 HTTPS 公网域名')
    port=int(os.environ.get('LISTING_PORT','18328'))
    database=os.environ.get('LISTING_DB','./data/listing.sqlite3')
    try:store=Store(database,token_key=token_key)
    except ValueError as error:raise SystemExit(str(error)) from None
    server=ThreadingHTTPServer(('127.0.0.1',port),make_handler(store,admin_key,origin))
    print(f'上架任务服务仅监听 127.0.0.1:{port}',flush=True)
    server.serve_forever()


if __name__=='__main__':
    main()
