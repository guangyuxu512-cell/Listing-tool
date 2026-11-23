"""Keep the old converter behind a single, isolated compatibility boundary.

The desktop app currently runs one conversion per process. The lock and state
restoration also keep repeated calls in the same process from leaking settings.
"""
import contextlib
import copy
import io
import json
import sys
import tempfile
import threading
from decimal import Decimal
from pathlib import Path

import build_shelves as legacy

_lock=threading.RLock()
_fields=('SHOP_ID','PT_SHOP_ID','SUPPLY_CO','load','fetch_forecast','bind_container',
         'build_props','build_sku_info','PKG','OUT','CATE','SPU_ID','ITEM_CO_ID','LEAF_OVERRIDE','OFF_SKUS')


def build_legacy_payload(template,packet,props,category,forecast,store,carrier,source_rows,sku_source):
    with _lock:
        original={name:getattr(legacy,name) for name in _fields}
        argv=sys.argv
        try:
            legacy.SHOP_ID=legacy.PT_SHOP_ID=str(store['shopId'])
            legacy.SUPPLY_CO=str(store['supplierId'])
            legacy.load=lambda: (copy.deepcopy(template),packet,copy.deepcopy(props))
            legacy.fetch_forecast=lambda *args: ([str(x['id']) for x in category],
                                                  forecast[0].get('categoryRecommendId'),copy.deepcopy(forecast))
            legacy.bind_container=lambda payload,spu,co: None
            build_props=legacy.build_props

            def build_without_guesses(cate,values):
                result=build_props(cate,values)
                for prop in cate:
                    pid=str(prop.get('property_id'))
                    if prop.get('type') in ('measure','multi_value_measure','multi_value') and not values.get(pid) and pid in result:
                        result[pid]['value']=[]
                        result[pid]['options']=[]
                return result
            legacy.build_props=build_without_guesses
            old_skus=legacy.build_sku_info

            def sku_info(dims,combos):
                built=old_skus(dims,combos)
                for item,combo in zip(built['goodsSkuDetail'],combos):
                    original_row=source_rows[combo['key']]
                    code=str(original_row.get('merchantCode') or item['itemNo'])
                    stock=original_row.get('stock')
                    if stock is None or not str(stock).isdigit():
                        raise ValueError('SKU 库存无效')
                    enabled=original_row.get('enabled') is not False
                    item.update({'itemNo':code,'realItemNo':code,'quantity':int(stock),
                                 'baseSkuId':legacy.uuid_of(combo['key']+code),'coId':str(store['supplierId']),
                                 'erpSkuStatus':1 if enabled else 0})
                    item['douYinSkuDetailExtra']['skuStatus']=enabled
                    supplier=sku_source.get(code)
                    if supplier:
                        item['supplyPrice']=float(Decimal(str(supplier['supplyPrice'])))
                        item['dealPriceNinetyMax']=supplier.get('dealPriceNinetyMax')
                return built
            legacy.build_sku_info=sku_info
            with tempfile.TemporaryDirectory(prefix='jst-publish-') as temp:
                source,out=Path(temp)/'input.json',Path(temp)/'payload.json'
                source.write_text('{}',encoding='utf8')
                sys.argv=['build_shelves.py',str(source),'-o',str(out),'--spu',str(carrier['spu']),'--co',str(carrier['co'])]
                with contextlib.redirect_stdout(io.StringIO()):
                    legacy.main()
                    payload=json.loads(out.read_text(encoding='utf8'))
                    if not legacy.audit_payload(payload):
                        raise ValueError('类目属性检查未通过')
            return payload
        finally:
            sys.argv=argv
            for name,value in original.items():setattr(legacy,name,value)
