"""Assemble one listing payload from explicit, already validated inputs."""
import copy

from image_url import norm_img


def assemble_payload(template, packet, dimensions, sku_info, category_chain,
                     recommendation_id, forecast, properties):
    goods = packet['goodsInfo']
    title = goods['goodsName']
    images = [norm_img(url, square=True) for url in goods['goodsImageList']]
    detail = packet.get('goodsDetailInfo') or {}
    detail_images = []
    for item in detail.get('detail_imgs') or []:
        urls = item.get('url_list') or []
        if urls:
            detail_images.append(norm_img(urls[0]))
    main_join = '|'.join(images)
    description = '|'.join(detail_images) if detail_images else template['upsertDouYinData']['description']

    pictures = ['%s|%s' % (value['name'], value['pic']) for dimension in dimensions
                for value in dimension['values'] if value['pic']]
    spec_ids = '^'.join('%s|%s' % (dimension['label'], ','.join(value['name'] for value in dimension['values']))
                        for dimension in dimensions)
    details = sku_info['goodsSkuDetail']
    code = '|'.join(row['itemNo'] for row in details)
    prices = '|'.join(str(int(round(row['price'] * 100))) for row in details)
    stocks = '|'.join(str(row['quantity']) for row in details)

    payload = copy.deepcopy(template)
    update, product = payload['upsertDouYinData'], payload['product']
    product['name'] = title
    product['shortProductName'] = (title or '')[:11]
    update['itemName'] = title
    update['shortProductName'] = (title or '')[:11]
    update['itemMainImage'] = main_join
    update['mainImageThreeFour'] = []
    payload['mainImageThreeFour'] = []
    update['description'] = description
    product['description'] = description
    product['pic'] = main_join
    product['whiteGroundImage'] = ''
    update['whiteGroundImage'] = ''
    product['longImageThreeFour'] = ''
    update['longImageThreeFour'] = ''
    update['mainVideo'] = ''
    update['itemSpareImage'] = []
    product['itemSpareImage'] = []

    payload['categoryData'] = category_chain
    update['categoryData'] = category_chain
    payload['categoryRecommendId'] = recommendation_id
    payload['newProductFormat'] = properties
    update['newProductFormat'] = properties
    product['newProductFormat'] = properties
    update['skuInfo'] = sku_info
    update['specPic'] = '^'.join(pictures)
    update['specDetailIds'] = spec_ids
    update['code'] = code
    update['price'] = prices
    update['stockNum'] = stocks
    payload['shopShelvesParams'][0]['itemParam'][0]['platformCategoryForecast'] = {'forecastCategory': forecast}
    return payload
