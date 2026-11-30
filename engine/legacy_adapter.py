"""Compose the established conversion rules from explicit per-product inputs."""
from decimal import Decimal

import build_shelves as rules
from payload_assembly import assemble_payload


def _quiet(*_args, **_kwargs):
    pass


def build_legacy_payload(template, packet, props, category, forecast, store, carrier, source_rows, sku_source, measured=None):
    """Build in memory; never alter global settings, argv, files or stdout."""
    dimensions, combinations = rules.build_dims(packet, emit=_quiet)
    values = packet['category_properties_value']['value']
    attributes = rules.build_props(props, values, emit=_quiet)
    for prop in props:
        pid = str(prop.get('property_id'))
        if prop.get('type') == 'measure' and pid in (measured or {}):
            attributes[pid].update(measured[pid])
            continue
        if prop.get('type') in ('measure', 'multi_value_measure', 'multi_value') and not values.get(pid) and pid in attributes:
            attributes[pid]['value'] = []
            attributes[pid]['options'] = []

    sku_info = rules.build_sku_info(dimensions, combinations, stock=999, off_skus=(),
                                    supply_co=str(store['supplierId']), emit=_quiet)
    for item, combination in zip(sku_info['goodsSkuDetail'], combinations):
        source = source_rows[combination['key']]
        code = str(source.get('merchantCode') or item['itemNo'])
        stock = source.get('stock')
        if stock is None or not str(stock).isdigit():
            raise ValueError('SKU 库存无效')
        enabled = source.get('enabled') is not False
        item.update({'itemNo':code, 'realItemNo':code, 'quantity':int(stock),
                     'baseSkuId':rules.uuid_of(combination['key']+code), 'coId':str(store['supplierId']),
                     'erpSkuStatus':1 if enabled else 0})
        item['douYinSkuDetailExtra']['skuStatus'] = enabled
        supplier = sku_source.get(code)
        if supplier:
            item['supplyPrice'] = float(Decimal(str(supplier['supplyPrice'])))
            item['dealPriceNinetyMax'] = supplier.get('dealPriceNinetyMax')

    payload = assemble_payload(template, packet, dimensions, sku_info, [str(row['id']) for row in category],
                               forecast[0].get('categoryRecommendId'), forecast, attributes)
    if not rules.audit_payload(payload, emit=_quiet):
        raise ValueError('类目属性检查未通过')
    return payload
