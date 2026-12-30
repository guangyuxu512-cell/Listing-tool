"""HTTP transport and routing for the remote listing service."""
from __future__ import annotations
import hmac
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from carrier_registry import CarrierRegistry
from relay_contract import API, ADMIN, MAX_BODY, MAX_RESULT_BODY, PUBLIC_DIR, ApiError, encoded
from receipt_store import MAX_RECEIPT_BODY
from listing_assets import MAX_IMAGE_BODY
from image_copies import ImageCopies, COPY_LIMIT
from listing_packages import ListingPackages
from scoped_access import PERMISSIONS, ScopedAccess
from installation_access import InstallationAccess


class RelayHTTPServer(ThreadingHTTPServer):
    # Paired windows can reconnect together. Keep their requests in the
    # listener queue while request threads are being started.
    request_queue_size = 64

    def service_actions(self):
        copies = getattr(self.RequestHandlerClass, 'image_copies', None)
        if copies:
            copies.poll()


def make_handler(store,admin_key,public_origin,receipts=None):
    carriers=CarrierRegistry(store,ApiError)
    scoped=ScopedAccess(store)
    installations=InstallationAccess(store)
    packages=ListingPackages(store,receipts.policy,public_origin) if receipts is not None else None
    store.packages=packages
    class Handler(BaseHTTPRequestHandler):
        image_copies = ImageCopies(store, receipts.policy, public_origin) if receipts is not None else None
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
            self.send_header('Content-Length',str(len(data)))
            self.end_headers();self.wfile.write(data)

        def admin(self,write=False):
            supplied=self.headers.get('X-Listing-Admin-Key','')
            if not hmac.compare_digest(supplied.encode('utf-8'),admin_key.encode('utf-8')):
                raise ApiError(401,'管理页面未授权')
            if write and self.headers.get('Origin','')!=public_origin:
                raise ApiError(403,'请求来源无效')

        def bearer(self):
            value=self.headers.get('Authorization','')
            if not value.startswith('Bearer '): raise ApiError(401,'未授权')
            return value[7:]

        def auth(self,role):
            if role=='ai' and getattr(self,'scoped_worker',None) is not None:
                return self.scoped_worker
            return store.authenticate(self.bearer(),role)

        def request_bytes(self,limit):
            try: length=int(self.headers.get('Content-Length','0'))
            except ValueError: raise ApiError(400,'请求长度无效') from None
            if not 0<length<=limit: raise ApiError(413,'请求长度无效')
            data=self.rfile.read(length)
            if len(data)!=length: raise ApiError(400,'请求未完整接收')
            return data

        def body(self,limit=MAX_BODY):
            if self.headers.get_content_type()!='application/json': raise ApiError(415,'需要 application/json')
            try: return json.loads(self.request_bytes(limit))
            except (UnicodeDecodeError,ValueError): raise ApiError(400,'JSON 格式无效') from None

        def dispatch(self):
            url=urlsplit(self.path)
            path=url.path
            self.scoped_worker=None
            if path in ('/listing/','/listing/app.js','/listing/style.css') and self.command=='GET':
                self.admin()
                name={'/listing/':'index.html','/listing/app.js':'app.js','/listing/style.css':'style.css'}[path]
                typ={'index.html':'text/html; charset=utf-8','app.js':'text/javascript; charset=utf-8',
                     'style.css':'text/css; charset=utf-8'}[name]
                return 200,(PUBLIC_DIR/name).read_bytes(),typ
            if path.startswith(ADMIN+'/'):
                self.admin(write=self.command!='GET')
                if self.command=='GET' and path==ADMIN+'/ai-tokens/permissions':
                    return 200,{'items':[{'id':key,'description':value} for key,value in PERMISSIONS.items()]},None
                if self.command=='GET' and path==ADMIN+'/ai-tokens':return 200,{'items':scoped.list()},None
                if self.command=='POST' and path==ADMIN+'/ai-tokens':return 201,scoped.create(self.body()),None
                if self.command=='POST' and path==ADMIN+'/ai-tokens/delete-grants':
                    return 200,scoped.delete_grants(self.body()),None
                if self.command=='GET' and path==ADMIN+'/legacy-ai-tokens':return 200,{'items':scoped.legacy_list()},None
                legacy=re.fullmatch(re.escape(ADMIN)+r'/legacy-ai-tokens/([a-f0-9]{32})/reveal',path)
                if self.command=='POST' and legacy:
                    if self.body()!={}:raise ApiError(400,'请求格式无效')
                    return 200,scoped.legacy_reveal(legacy.group(1)),None
                if self.command=='GET' and path==ADMIN+'/windows':
                    now=int(store.now())
                    with store.connection() as db:
                        rows=db.execute('SELECT id,name,last_seen,catalog FROM workers WHERE enabled=1 AND worker_hash IS NOT NULL ORDER BY created_at,id').fetchall()
                    return 200,{'windows':[{'windowId':row['id'],'name':row['name'],
                        'online':bool(row['last_seen'] and now-row['last_seen']<90),
                        'receiptConfigured':scoped.receipt_ready(row)} for row in rows]},None
                match=re.fullmatch(re.escape(ADMIN)+r'/ai-tokens/([a-f0-9]{32})(/reveal)?',path)
                if match:
                    if self.command=='POST' and match.group(2)=='/reveal':
                        if self.body()!={}:raise ApiError(400,'请求格式无效')
                        return 200,scoped.reveal(match.group(1)),None
                    if self.command=='PATCH' and not match.group(2):return 200,scoped.update(match.group(1),self.body()),None
                    if self.command=='DELETE' and not match.group(2):scoped.revoke(match.group(1));return 204,b'',None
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
                match=re.fullmatch(re.escape(ADMIN)+r'/tasks/([a-f0-9]{32})/stop',path)
                if self.command=='POST' and match:
                    if self.body()!={}:raise ApiError(400,'请求格式无效')
                    return 200,store.request_stop(match.group(1)),None
                raise ApiError(404,'接口不存在')
            if self.command=='GET' and path==API+'/windows':
                return 200,{'windows':scoped.windows(self.bearer())},None
            window_path=re.fullmatch(re.escape(API)+r'/windows/([a-f0-9]{32})(/.*)',path)
            if window_path:
                suffix=window_path.group(2);method=self.command
                permission=None
                if method=='GET' and suffix=='/catalog':permission='window.read'
                elif method=='GET' and (suffix=='/tasks' or re.fullmatch(r'/tasks/[a-f0-9]{32}',suffix)):permission='task.read'
                elif method=='POST' and suffix=='/listing-history':permission='task.read'
                elif method=='POST' and suffix in ('/tasks','/tasks/batch'):permission='task.create'
                elif method=='POST' and re.fullmatch(r'/tasks/[a-f0-9]{32}/(stop|cancel)',suffix):permission='task.stop'
                elif method=='GET' and re.fullmatch(r'/packages/[a-f0-9]{64}',suffix):permission='package.read'
                elif method=='POST' and suffix in ('/packages','/assets'):permission='package.write'
                if not permission:raise ApiError(404,'接口不存在')
                self.scoped_worker=scoped.authorize(self.bearer(),permission,window_path.group(1))
                if suffix=='/listing-history':
                    return 200,store.listing_history(self.scoped_worker,self.body(),
                        policy=receipts.policy if receipts else None,for_ai=True),None
                path=API+suffix
            if self.command=='GET' and path==API+'/health':return 200,{'ok':True},None
            if packages is not None:
                if self.command=='POST' and path==API+'/worker/image-copies':
                    self.image_copies.authorize(self.auth('worker'),self.headers)
                    content=self.request_bytes(COPY_LIMIT-1)
                    scope=self.image_copies.authorize(self.auth('worker'),self.headers)
                    return 201,self.image_copies.upload(scope,content,self.headers.get_content_type()),None
                if self.command=='GET' and path.startswith(API+'/image-copies/'):
                    content,media_type=self.image_copies.read(path[len(API+'/image-copies/'):])
                    return 200,content,media_type
                if self.command=='POST' and path==API+'/packages':
                    worker=self.auth('ai')
                    return 200,packages.prepare(worker['id'],self.body()),None
                if self.command=='GET' and path.startswith(API+'/packages/'):
                    worker=self.auth('ai')
                    return 200,packages.read(worker['id'],path[len(API+'/packages/'):]),None
                if self.command=='POST' and path==API+'/assets':
                    worker=self.auth('ai')
                    return 201,packages.upload(worker['id'],self.headers.get('X-Library-Base',''),
                        self.request_bytes(MAX_IMAGE_BODY),self.headers.get_content_type()),None
                if self.command=='GET' and path.startswith(API+'/assets/'):
                    content,media_type=packages.assets.read(path[len(API+'/assets/'):])
                    return 200,content,media_type
            if self.command=='POST' and path==API+'/worker/pair':return 200,store.pair(self.body()),None
            if self.command=='POST' and path==API+'/worker/installation/bootstrap':
                raw=self.bearer();return 200,installations.bootstrap(store.authenticate(raw,'worker'),raw,self.body()),None
            if self.command=='POST' and path==API+'/worker/installation/register':
                return 200,installations.register(self.bearer(),self.body()),None
            if self.command=='POST' and path==API+'/worker/installation/adopt':
                raw=self.bearer();return 200,installations.adopt(store.authenticate(raw,'worker'),raw,self.body()),None
            if self.command=='POST' and path==API+'/worker/heartbeat':
                heartbeat=store.heartbeat(self.auth('worker'),self.body())
                if receipts is not None:
                    heartbeat['closureVersion']=1
                    heartbeat['listingHistoryVersion']=1
                if packages is not None:
                    heartbeat['listingPackageVersion']=1
                heartbeat['scopedCatalogVersion']=1
                heartbeat['installationAdoptionVersion']=1
                return 200,heartbeat,None
            if self.command=='POST' and path==API+'/worker/claim':return 200,store.claim(self.auth('worker'),self.body()),None
            if self.command=='POST' and path==API+'/worker/listing-history':
                data=store.listing_history(self.auth('worker'),self.body(),policy=receipts.policy if receipts else None)
                return 200,data,None
            if self.command=='POST' and path==API+'/worker/receipts' and receipts is not None:
                return 200,receipts.ingest(self.auth('worker'),self.body(MAX_RECEIPT_BODY)),None
            if self.command=='POST' and path==API+'/worker/progress' and receipts is not None:
                return 200,receipts.progress.ingest(self.auth('worker'),self.body(MAX_RECEIPT_BODY)),None
            if self.command=='GET' and path==API+'/closure/receipts' and receipts is not None:
                workers=receipts.policy.authenticate(self.headers.get('Authorization',''),'read')
                try:params=parse_qs(url.query,keep_blank_values=True,max_num_fields=6)
                except ValueError:raise ApiError(400,'查询参数无效') from None
                return 200,receipts.closure.read_events(workers,params),None
            if path.startswith(API+'/trace/') and receipts is not None:
                if self.command=='GET' and path in (API+'/trace/receipts',API+'/trace/pending',API+'/trace/ledger',API+'/trace/shop-bindings'):
                    workers=receipts.policy.authenticate(self.headers.get('Authorization',''),'read')
                    try:params=parse_qs(url.query,keep_blank_values=True,max_num_fields=10)
                    except ValueError:raise ApiError(400,'查询参数无效') from None
                    if path==API+'/trace/shop-bindings':
                        return 200,receipts.active_shop(workers,params),None
                    if path==API+'/trace/ledger':
                        return 200,receipts.ledger_page(workers,params),None
                    return 200,receipts.query(workers,params,pending=path.endswith('/pending')),None
                if self.command=='POST' and path==API+'/trace/shop-history':
                    workers=receipts.policy.authenticate(self.headers.get('Authorization',''),'read')
                    return 200,receipts.shop_history(workers,self.body()),None
                if self.command=='POST' and path==API+'/trace/shop-bindings':
                    workers=receipts.policy.authenticate(self.headers.get('Authorization',''),'bind')
                    return 200,receipts.bind_shop(workers,self.body()),None
                match=re.fullmatch(re.escape(API)+r'/trace/receipts/([a-f0-9]{64})/verify',path)
                if self.command=='POST' and match:
                    workers=receipts.policy.authenticate(self.headers.get('Authorization',''),'bind')
                    return 200,receipts.verify(workers,match.group(1),self.body(MAX_RECEIPT_BODY)),None
                raise ApiError(404,'接口不存在')
            if self.command=='POST' and path==API+'/worker/carriers/claim':return 200,carriers.claim(self.auth('worker'),self.body()),None
            if self.command=='POST' and path==API+'/worker/carriers/touch':return 200,carriers.touch(self.auth('worker'),self.body()),None
            if self.command=='POST' and path==API+'/worker/carriers/writing':return 200,carriers.mark_writing(self.auth('worker'),self.body()),None
            if self.command=='POST' and path==API+'/worker/carriers/release':return 200,carriers.release(self.auth('worker'),self.body()),None
            match=re.fullmatch(re.escape(API)+r'/worker/tasks/([a-f0-9]{32})',path)
            if self.command=='POST' and match:return 200,store.update(self.auth('worker'),match.group(1),self.body(MAX_RESULT_BODY)),None
            if self.command=='POST' and path==API+'/tasks':
                worker=self.auth('ai');body=self.body()
                expected=self.require_scoped_receipt_scope(worker,body)
                task,created=store.submit(worker,body,expected_library_base=expected)
                return (202 if created else 200),task,None
            if self.command=='POST' and path==API+'/tasks/batch':
                worker=self.auth('ai');body=self.body()
                expected=self.require_scoped_receipt_scope(worker,body)
                batch,created=store.submit_batch(worker,body,expected_library_base=expected)
                return (202 if created else 200),batch,None
            if self.command=='GET' and path==API+'/tasks':
                worker=self.auth('ai');return 200,{'tasks':store.recent_tasks(worker['id'])},None
            match=re.fullmatch(re.escape(API)+r'/tasks/([a-f0-9]{32})/cancel',path)
            if self.command=='POST' and match:
                worker=self.auth('ai')
                if self.body()!={}:raise ApiError(400,'请求格式无效')
                return 200,store.cancel(match.group(1),worker['id']),None
            match=re.fullmatch(re.escape(API)+r'/tasks/([a-f0-9]{32})/stop',path)
            if self.command=='POST' and match:
                worker=self.auth('ai')
                if self.body()!={}:raise ApiError(400,'请求格式无效')
                return 200,store.request_stop(match.group(1),worker['id']),None
            match=re.fullmatch(re.escape(API)+r'/tasks/([a-f0-9]{32})',path)
            if self.command=='GET' and match:
                worker=self.auth('ai');return 200,store.get_task(worker['id'],match.group(1)),None
            if self.command=='GET' and path==API+'/catalog':
                worker=self.auth('ai');now=int(store.now())
                return 200,{'workerId':worker['id'],'name':worker['name'],
                            'online':bool(worker['last_seen'] and now-worker['last_seen']<90),
                            'lastSeen':worker['last_seen'],'catalog':json.loads(worker['catalog'])},None
            raise ApiError(404,'接口不存在')

        def require_scoped_receipt_scope(self,worker,body):
            # A new scoped AI token must not start a store whose receipts cannot be accepted.
            # Keep legacy-token behavior unchanged, including installations without receipt support.
            if not getattr(self,'scoped_worker',None) or receipts is None or not isinstance(body,dict):return None
            targets=body.get('targets')
            if not isinstance(targets,list):return None  # The existing validator reports malformed jobs.
            try:library=json.loads(worker['catalog']).get('libraryBase')
            except (TypeError,ValueError,AttributeError):library=None
            if not library:raise ApiError(409,'窗口尚未同步商品库，请更新软件并等待同步')
            closure=body.get('closure')
            if isinstance(closure,dict) and closure.get('libraryBase')!=library:
                raise ApiError(409,'任务商品库与窗口当前商品库不一致')
            for target in targets:
                if not isinstance(target,dict) or not isinstance(target.get('shopId'),str):return None
                if not receipts.policy.allows_new(worker['id'],library,target['shopId']):
                    raise ApiError(403,'该窗口店铺尚未配置商品库回执范围')
            return library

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
        do_PATCH=run_api
        do_DELETE=run_api
    return Handler
