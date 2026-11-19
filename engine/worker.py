# -*- coding: utf-8 -*-
"""Build one payload without saving credentials or sending any requests."""
import contextlib
import copy
import io
import json
import re
import sys
import tempfile
from decimal import Decimal, InvalidOperation
from pathlib import Path

import build_shelves as legacy


def fail(message):
    raise ValueError(message)


def cents(value):
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or amount <= 0 or amount != amount.quantize(Decimal('.01')):
            raise ValueError()
        return int(amount * 100)
    except (InvalidOperation, ValueError):
        fail('SKU 价格无效')


def attribute_values(attr):
    vals = [str(x).strip() for x in (attr.get('values') or []) if str(x).strip()]
    if not vals:
        vals = [str(x.get('name') or '').strip() for x in (attr.get('valueItems') or []) if str(x.get('name') or '').strip()]
    return vals


def make_packet(detail, snapshot, category, properties):
    product = detail['product']
    images = detail.get('images') or []
    def urls(kind):
        return [x['source_url'] for x in sorted((x for x in images if x.get('image_type') == kind and x.get('source_url')),
                                                key=lambda x: x.get('sort_order', 0))]
    # The product library can retain more images than the platform permits.
    # The publisher deduplicates the chosen URLs; retain the limit as a final
    # safeguard if this standalone conversion component is called directly.
    main = list(dict.fromkeys(urls('main')))[:5]
    if len(main) < 3:
        fail('可用主图不足 3 张')
    groups = snapshot.get('specGroups') or []
    rows = snapshot.get('skus') or []
    if not groups or not rows:
        fail('缺少 SKU 规格')
    dims, alias = [], []
    for gi, group in enumerate(groups):
        name = re.sub(r'\s*[|^,]+\s*', '/', str(group.get('name') or '').strip()).strip('/')
        if not name:
            fail('SKU 规格名为空')
        vals, local, seen_names = [], {}, set()
        for vi, value in enumerate(group.get('values') or []):
            value_id = str(value.get('id') or '')
            value_name = re.sub(r'\s*[|^,]+\s*', '/', str(value.get('name') or '').strip()).strip('/')
            if not value_id or not value_name or value_name in seen_names or value_id in local:
                fail('SKU 规格值无效')
            seen_names.add(value_name)
            surrogate = 'd%sv%s' % (gi, vi)
            local[value_id] = surrogate
            vals.append({'id':surrogate, 'name':value_name, 'img_url':str(value.get('url') or '')})
        if not vals:
            fail('SKU 规格值为空')
        dims.append({'name':name, 'spec_values':vals})
        alias.append(local)
    price_map, rows_by_key = {}, {}
    for row in rows:
        ids = row.get('specIds') or []
        if len(ids) != len(alias):
            fail('SKU 规格组合不完整')
        try:
            key = '_'.join(alias[i][str(v)] for i, v in enumerate(ids))
        except KeyError:
            fail('SKU 规格组合不完整')
        if key in rows_by_key:
            fail('SKU 规格组合重复')
        price_map[key] = {'first_price':{'left_price_num':cents(row.get('price'))}}
        rows_by_key[key] = row
    if not any(row.get('enabled') is not False for row in rows):
        fail('没有启用的 SKU')

    attrs = detail.get('targetAttributes') or detail.get('sourceAttributes') or []
    pv = {}
    for prop in properties:
        pid, name = str(prop.get('property_id')), str(prop.get('property_name') or '').strip()
        matches = [a for a in attrs if str(a.get('id') or '') == pid or str(a.get('name') or '').strip() == name]
        values = list(dict.fromkeys(v for a in matches for v in attribute_values(a)))
        if values:
            pv[pid] = [{'k':name, 'value_name':v, 'value_id':'0', 'diy_type':0} for v in values]
    info = {'goodsName':product['title'], 'goodsImageList':main}
    for i in range(4):
        info['catId' + str(i+1)] = category[i]['id'] if i < len(category) else '0'
    packet = {'goodsInfo':info, 'goodsDetailInfo':{'detail_imgs':[{'url_list':[u]} for u in urls('detail')]},
              'goodsSkuInfo':{'sku_detail':[]}, 'spec_detail_value':{'value':dims},
              'category_properties_value':{'value':pv}, '_source_sku_prices':price_map}
    return packet, rows_by_key, pv


def strict_properties(properties, pv):
    missing = []
    for prop in properties:
        pid = str(prop.get('property_id'))
        if pid == '0':
            continue
        names = [str(x.get('value_name') or '').strip() for x in (pv.get(pid) or []) if str(x.get('value_name') or '').strip()]
        if prop.get('required') and not names:
            missing.append(prop.get('property_name') or pid)
            continue
        kind = prop.get('type') or 'text'
        allowed = {str(x.get('name') or '').strip() for x in (prop.get('options') or [])}
        if names and kind == 'multi_select':
            expanded = []
            for name in names:
                parts = [x.strip() for x in re.split(r'[|,，]', name) if x.strip()]
                if name not in allowed and len(parts) > 1 and all(x in allowed for x in parts):
                    expanded.extend(parts)
                else:
                    expanded.append(name)
            names = list(dict.fromkeys(expanded))
            pv[pid] = [{'k':prop.get('property_name') or '', 'value_name':name, 'value_id':'0', 'diy_type':0} for name in names]
        if names and kind in ('select', 'multi_select') and str(prop.get('diy_type') or 0) != '1':
            if any(name not in allowed for name in names):
                if prop.get('required'):
                    missing.append((prop.get('property_name') or pid) + '（值不匹配）')
                else:
                    pv.pop(pid, None)
        if names and kind in ('measure', 'multi_value_measure', 'multi_value') and not re.search(r'\d+(?:\.\d+)?\s*%\s*$', names[0]):
            if prop.get('required'):
                missing.append((prop.get('property_name') or pid) + '（格式不支持）')
            else:
                pv.pop(pid, None)
    if missing:
        fail('类目属性需完善：' + '、'.join(missing))


def build(input_data):
    detail, snapshot = input_data['detail'], input_data['snapshot']
    category, props = input_data['category'], input_data['properties']
    store, freight, brand, carrier = input_data['store'], input_data['freight'], input_data['brand'], input_data['carrier']
    forecast = input_data['forecast']
    if not props or not category or len(category) > 4:
        fail('店铺类目属性不完整')
    if [str(x['categoryId']) for x in forecast] != [str(x['id']) for x in category]:
        fail('店铺类目预测与商品类目不一致')
    packet, source_rows, pv = make_packet(detail, snapshot, category, props)
    strict_properties(props, pv)
    sku_source = input_data.get('supplierSkus') or {}
    if input_data.get('requiresSupplier'):
        for row in source_rows.values():
            code = str(row.get('merchantCode') or '')
            if not code or code not in sku_source:
                fail('SKU 编码无法匹配聚水潭货源')
    legacy.SHOP_ID = legacy.PT_SHOP_ID = str(store['shopId'])
    legacy.SUPPLY_CO = str(store['supplierId'])
    legacy.load = lambda: (copy.deepcopy(input_data['template']), packet, copy.deepcopy(props))
    legacy.fetch_forecast = lambda *args: ([str(x['id']) for x in category],
                                           forecast[0].get('categoryRecommendId'), copy.deepcopy(forecast))
    legacy.bind_container = lambda payload, spu, co: None
    build_props = legacy.build_props
    def build_without_guesses(cate, values):
        result = build_props(cate, values)
        for prop in cate:
            pid = str(prop.get('property_id'))
            if prop.get('type') in ('measure', 'multi_value_measure', 'multi_value') and not values.get(pid) and pid in result:
                result[pid]['value'] = []
                result[pid]['options'] = []
        return result
    legacy.build_props = build_without_guesses
    old_skus = legacy.build_sku_info
    def sku_info(dims, combos):
        built = old_skus(dims, combos)
        for item, combo in zip(built['goodsSkuDetail'], combos):
            original = source_rows[combo['key']]
            code = str(original.get('merchantCode') or item['itemNo'])
            stock = original.get('stock')
            if stock is None or not str(stock).isdigit():
                fail('SKU 库存无效')
            enabled = original.get('enabled') is not False
            item.update({'itemNo':code, 'realItemNo':code, 'quantity':int(stock),
                         'baseSkuId':legacy.uuid_of(combo['key'] + code), 'coId':str(store['supplierId']),
                         'erpSkuStatus':1 if enabled else 0})
            item['douYinSkuDetailExtra']['skuStatus'] = enabled
            supplier = sku_source.get(code)
            if supplier:
                item['supplyPrice'] = float(Decimal(str(supplier['supplyPrice'])))
                item['dealPriceNinetyMax'] = supplier.get('dealPriceNinetyMax')
        return built
    legacy.build_sku_info = sku_info
    with tempfile.TemporaryDirectory(prefix='jst-publish-') as temp:
        source, out = Path(temp)/'input.json', Path(temp)/'payload.json'
        source.write_text('{}', encoding='utf-8')
        sys.argv = ['build_shelves.py', str(source), '-o', str(out), '--spu', str(carrier['spu']), '--co', str(carrier['co'])]
        with contextlib.redirect_stdout(io.StringIO()):
            legacy.main()
            payload = json.loads(out.read_text(encoding='utf-8'))
            if not legacy.audit_payload(payload):
                fail('类目属性检查未通过')
    shop_id, shop_name = str(store['shopId']), str(store['shopName'])
    spu, co = str(carrier['spu']), str(carrier['co'])
    current_id = str(carrier.get('id') or '')
    payload['product']['id'] = current_id or None
    update = payload['upsertDouYinData']
    # A missing description must never inherit the previously published product's images.
    details = sorted((x for x in detail.get('images', []) if x.get('image_type') == 'detail' and x.get('source_url')),
                     key=lambda x: x.get('sort_order', 0))
    description = '|'.join(legacy.norm_img(x['source_url']) for x in details)
    payload['product']['description'] = description
    update['description'] = description
    # The source template saved to the draft box and contained another item's video.
    # For this publisher, explicitly request immediate listing and omit unknown video.
    payload['saleType'] = 0
    update['saleType'] = 0
    payload['mainVideo'] = ''
    update['mainVideo'] = ''
    payload.pop('videoId', None)
    payload['product'].pop('mainVideo', None)
    payload['quality'] = []
    update['quality'] = []
    update.update({'id':current_id or None, 'itemSpuId':spu, 'itemCoId':co,
                   'shopShelvesFreights':[{'shopId':shop_id,'shopName':shop_name,
                     'data':{'id':str(freight['id']),'templateName':freight['name'],
                             'label':freight['name'],'value':str(freight['id']),'calculateType':freight['calculateType']}}],
                   'brandList':[{'shopId':shop_id,'shopName':shop_name,'data':brand}]})
    param=payload['shopShelvesParams'][0]
    param.update({'shopId':shop_id,'costTemplateId':str(freight['id']), 'calculateType':freight['calculateType'],
                  'brandId':str(brand['brandId']),'brandName':brand['brandName'],
                  'chineseName':brand.get('chineseName'),'englishName':brand.get('englishName'),
                  'haveAuthorized':bool(brand.get('haveAuthorized')),'label':brand['brandName'],'value':str(brand['brandId'])})
    item = param['itemParam'][0]
    item.update({'itemSpuId':spu,'brandId':str(brand['brandId']),'brandName':brand['brandName'],
                 'brandHaveAuthorized':bool(brand.get('haveAuthorized'))})
    item['platformCategoryForecast']={'forecastCategory':forecast,'nameSplicing':'>>'.join(x['name'] for x in category)}
    payload.update({'coId':co,'brandId':str(brand['brandId']),'brandName':brand['brandName']})
    payload['shopReleaseInfo'] = {**store,'shopIds':[shop_id],'shopList':[store], 'preSalePlatformList':[],
                                  'shelvesType':'DISTRIBUTION','spuId':spu,'itemSpuId':spu,'itemCoId':co,'shelvesTerm':'PC_WEB_DRP'}
    return payload


def main():
    try:
        data = json.load(sys.stdin)
        payload = build(data)
        print(json.dumps({'ok':True,'payload':payload},ensure_ascii=False,separators=(',',':')))
    except (Exception, SystemExit) as exc:
        print(json.dumps({'ok':False,'error':str(exc)[:400] or '构建失败'},ensure_ascii=False))
        sys.exit(1)


if __name__ == '__main__':
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    main()
