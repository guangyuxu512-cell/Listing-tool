"""Shared remote API contracts, validation, and redaction."""
from __future__ import annotations
import hashlib
import json
import re
import secrets
from pathlib import Path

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


def worker_online(last_seen, now):
    return bool(last_seen and now - last_seen < 90)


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


def clean_catalog(value):
    if not isinstance(value,dict) or set(value)-{'shops','groups','freights','selected','libraryBase'}:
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
    result={'shops':safe_shops,'groups':safe_groups,'freights':safe_freights,'selected':safe_selected}
    if 'libraryBase' in value:
        from receipt_contract import library_base
        result['libraryBase']=library_base(value['libraryBase'])
    return result


def clean_results(rows):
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
