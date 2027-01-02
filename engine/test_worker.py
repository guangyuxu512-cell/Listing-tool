import json
import copy
import hashlib
import os
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch


class PayloadTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).resolve().parent
        template = json.loads((self.root / 'shelves_target.json').read_text(encoding='utf-8'))
        self.data = {
            'template': template,
            'detail': {'product':{'title':'测试商品'}, 'images':[{'image_type':'main','source_url':f'https://example.test/{i}.jpg','sort_order':i} for i in range(3)],
                       'sourceAttributes':[{'id':'10','name':'产品名称','values':['测试商品']}], 'targetAttributes':[]},
            'snapshot':{'specGroups':[{'name':'颜色','values':[{'id':'red_x','name':'红|亲肤','url':'https://example.test/red.jpg'},
                                                             {'id':'blue_x','name':'蓝','url':''}]}],
                        'skus':[{'specIds':['red_x'],'price':'9.90','stock':7,'merchantCode':'中文-红','enabled':True},
                                {'specIds':['blue_x'],'price':'11.20','stock':0,'merchantCode':'中文-蓝','enabled':False}]},
            'category':[{'id':'11','name':'甲'},{'id':'22','name':'乙'}],
            'properties':[{'property_id':10,'property_name':'产品名称','type':'text','required':True,'options':[]}],
            'store':{'shopId':'99','shopName':'测试店','supplierId':'88','shopType':'头条放心购','sessionStatus':2},
            'freight':{'id':'77','name':'本店运费','calculateType':2},
            'brand':{'brandId':'66','brandName':'无品牌','haveAuthorized':False},
            'carrier':{'spu':'TESTSPU','co':'33','id':'44'},
            'forecast':[{'categoryId':'11','categoryName':'甲','isLeaf':False,'categoryRecommendId':'rec'},
                        {'categoryId':'22','categoryName':'乙','isLeaf':True,'categoryRecommendId':'rec'}],
            'supplierSkus':{'中文-红':{'supplyPrice':'3.12','dealPriceNinetyMax':26.01},
                            '中文-蓝':{'supplyPrice':'1.55','dealPriceNinetyMax':None}},
            'requiresSupplier':True,
        }

    def run_worker(self):
        executable = os.environ.get('PUBLISHER_ENGINE_EXE')
        command = [executable] if executable else [sys.executable, str(self.root / 'worker.py')]
        result = subprocess.run(command, input=json.dumps(self.data, ensure_ascii=False),
                                capture_output=True, text=True, encoding='utf-8', cwd=self.root)
        return result.returncode, json.loads(result.stdout)

    def test_selected_brand_replaces_template_in_each_store_field(self):
        self.data['brand'] = {'brandId':'7000123456789012345', 'brandName':'测试甲牌', 'haveAuthorized':True}
        code, result = self.run_worker()
        self.assertEqual(code, 0, result)
        payload = result['payload']
        shop = payload['shopShelvesParams'][0]
        row = payload['upsertDouYinData']['brandList'][0]
        self.assertEqual(row['shopId'], '99')
        for entry in [payload, shop, shop['itemParam'][0], row['data']]:
            self.assertEqual(entry['brandId'], '7000123456789012345')
            self.assertEqual(entry['brandName'], '测试甲牌')
        self.assertTrue(shop['itemParam'][0]['brandHaveAuthorized'])

    def test_each_store_freight_and_source_sku_are_bound(self):
        code, result = self.run_worker()
        self.assertEqual(code, 0, result)
        p=result['payload']
        self.assertEqual(p['shopShelvesParams'][0]['shopId'],'99')
        self.assertEqual(p['shopShelvesParams'][0]['costTemplateId'],'77')
        self.assertEqual(p['shopReleaseInfo']['shopList'][0]['shopId'],'99')
        self.assertEqual(p['shopReleaseInfo']['itemSpuId'],'TESTSPU')
        self.assertEqual(p['upsertDouYinData']['skuInfo']['goodsSku'][0]['value'][0]['label'],'红/亲肤')
        self.assertEqual(p['product']['description'],'')
        self.assertEqual(p['upsertDouYinData']['description'],'')
        self.assertEqual(p['saleType'],0)
        self.assertEqual(p['upsertDouYinData']['saleType'],0)
        self.assertEqual(p['mainVideo'],'')
        self.assertEqual(p['upsertDouYinData']['mainVideo'],'')
        self.assertEqual(p['quality'],[])
        rows=p['upsertDouYinData']['skuInfo']['goodsSkuDetail']
        self.assertEqual([(x['itemNo'],x['price'],x['supplyPrice'],x['quantity']) for x in rows],
                         [('中文-红',9.9,3.12,7),('中文-蓝',11.2,1.55,0)])
        self.assertFalse(rows[1]['douYinSkuDetailExtra']['skuStatus'])
        self.assertEqual(p['categoryData'],['11','22'])

    def test_missing_attribute_or_source_sku_never_constructs_payload(self):
        self.data['detail']['sourceAttributes']=[]
        code,result=self.run_worker()
        self.assertNotEqual(code,0)
        self.assertIn('产品名称',result['error'])
        self.data['detail']['sourceAttributes']=[{'id':'10','name':'产品名称','values':['测试商品']}]
        self.data['supplierSkus'].pop('中文-红')
        code,result=self.run_worker()
        self.assertNotEqual(code,0)
        self.assertIn('SKU 编码',result['error'])

    def test_main_images_are_limited_for_platform_without_touching_sku_images(self):
        self.data['detail']['images']=[{'image_type':'main','source_url':f'https://example.test/{i}.jpg','sort_order':i} for i in range(6)]
        before=json.dumps(self.data,ensure_ascii=False,sort_keys=True)
        code,result=self.run_worker()
        self.assertEqual(code,0,result)
        payload=result['payload']
        self.assertEqual(len(payload['product']['pic'].split('|')),5)
        self.assertEqual(len(payload['upsertDouYinData']['itemMainImage'].split('|')),5)
        self.assertEqual(payload['upsertDouYinData']['skuInfo']['goodsSku'][0]['value'][1]['pic'],None)
        self.assertEqual(json.dumps(self.data,ensure_ascii=False,sort_keys=True),before)

    def test_white_background_does_not_inherit_template_or_main_image(self):
        code,result=self.run_worker()
        self.assertEqual(code,0,result)
        payload=result['payload']
        self.assertEqual(payload['product']['whiteGroundImage'],'')
        self.assertEqual(payload['upsertDouYinData']['whiteGroundImage'],'')
        self.assertEqual(len(payload['product']['pic'].split('|')),3)
        self.assertEqual(len(payload['upsertDouYinData']['itemMainImage'].split('|')),3)

    def test_optional_unconvertible_measure_is_left_blank(self):
        self.data['detail']['sourceAttributes'].append({'id':'20','name':'商品尺寸','values':['长25cm×宽19cm']})
        self.data['properties'].append({'property_id':20,'property_name':'商品尺寸','type':'measure','required':False,'options':[],
            'measure_templates':[{'value_modules':[{'values':[]},{'units':[{'unit_name':'cm','unit_id':'39'}]}]}]})
        code,result=self.run_worker()
        self.assertEqual(code,0,result)
        value=result['payload']['newProductFormat']['20']
        self.assertEqual(value['value'],[])
        self.assertEqual(value['options'],[])

    def test_numeric_measurements_keep_source_values_in_all_payload_copies(self):
        cases=json.loads((self.root.parent / 'tests' / 'fixtures' / 'category-measure.json').read_text(encoding='utf-8'))
        self.data['measurePlans']={}
        for case in cases:
            prop=case['property']
            self.data['properties'].append(prop)
            self.data['detail']['sourceAttributes'].append({'id':str(prop['property_id']),
                'name':prop['property_name'],'values':[case['value']]})
            self.data['measurePlans'][str(prop['property_id'])]=case['plan']
        before=json.dumps(self.data,ensure_ascii=False,sort_keys=True)
        code,result=self.run_worker()
        self.assertEqual(code,0,result)
        payload=result['payload']
        for case in cases:
            pid=str(case['property']['property_id'])
            for holder in (payload,payload['product'],payload['upsertDouYinData']):
                field=holder['newProductFormat'][pid]
                self.assertEqual(field['value'],case['plan'])
                self.assertEqual(field['options'][0]['name'],case['value'])
                self.assertEqual(field['options'][0]['measureInfo']['template_id'],case['plan']['templateId'])
        self.assertEqual(json.dumps(self.data,ensure_ascii=False,sort_keys=True),before)

    def test_measure_plan_must_match_source_and_shop_rules(self):
        case=json.loads((self.root.parent / 'tests' / 'fixtures' / 'category-measure.json').read_text(encoding='utf-8'))[0]
        self.data['properties'].append(case['property'])
        self.data['detail']['sourceAttributes'].append({'id':'2458','name':'直径','values':['6.1cm']})
        self.data['measurePlans']={'2458':case['plan']}
        for mutate in (
            lambda p:p['moduleList'][0].update(unitValue='8'),
            lambda p:p['moduleList'][0]['unit'].update(value=90),
            lambda p:p['moduleList'][0].update(unitValue='6.123'),
            lambda p:p.update(templateId=999),
        ):
            plan=copy.deepcopy(case['plan']);mutate(plan);self.data['measurePlans']['2458']=plan
            code,result=self.run_worker()
            self.assertNotEqual(code,0,result)
            self.assertIn('直径',result['error'])

    def test_legacy_material_percentage_measure_keeps_existing_conversion(self):
        self.data['detail']['sourceAttributes'].append({'id':'20','name':'面料','values':['棉100%']})
        self.data['properties'].append({'property_id':20,'property_name':'面料','type':'measure','required':True,
            'measure_templates':[{'template_id':3,'value_modules':[
                {'module_id':1,'values':[{'value_name':'棉'}]},
                {'module_id':2,'units':[{'unit_name':'%','unit_id':'9'}]}]}]})
        code,result=self.run_worker()
        self.assertEqual(code,0,result)
        self.assertEqual(result['payload']['newProductFormat']['20']['value'][0]['material'],'棉')
        self.assertEqual(result['payload']['newProductFormat']['20']['value'][0]['unitValue'],'100')

    def use_multiple_dimensions(self):
        self.data['snapshot']['specGroups']=[
            {'name':'颜色','values':[{'id':'r','name':'红','url':''},{'id':'b','name':'蓝','url':''}]},
            {'name':'尺码','values':[{'id':'s','name':'S','url':''},{'id':'m','name':'M','url':''},{'id':'l','name':'L','url':''}]}]
        self.data['snapshot']['skus']=[{'specIds':[color,size],'price':str(i+10),'stock':i,
            'merchantCode':'编号'+str(i),'enabled':True} for i,(color,size) in enumerate(
                [('b','m'),('r','l'),('r','s'),('b','s'),('r','m'),('b','l')])]
        self.data['requiresSupplier']=False

    def test_multi_dimension_sku_combinations_preserve_names_and_prices(self):
        self.use_multiple_dimensions()
        code,result=self.run_worker()
        self.assertEqual(code,0,result)
        rows=result['payload']['upsertDouYinData']['skuInfo']['goodsSkuDetail']
        self.assertEqual([(row['itemNo'],[x['v'] for x in row['skus']],row['price']) for row in rows],
            [('编号0',['蓝','M'],10.0),('编号1',['红','L'],11.0),('编号2',['红','S'],12.0),
             ('编号3',['蓝','S'],13.0),('编号4',['红','M'],14.0),('编号5',['蓝','L'],15.0)])

    def test_payload_matches_previous_released_converter(self):
        # Captured from the 0.3.13 converter with these synthetic fixtures.
        expected={'supplier':'cae619cd6032167f6f89837aac7297276cc95b9acac1e408bd21d1b52777f163',
                  'multiple-specs':'94bd3383ecc4ad9a5f55ddd2830c5c7786fe90a3f054c9212ce69d7e1b4e926e',
                  'optional-attribute':'e6904d65640d87de07b795a3736d1bf92e506613bdf04a5647fe9fbd623ba1b9'}
        for name in expected:
            with self.subTest(name=name):
                self.setUp()
                if name=='multiple-specs':self.use_multiple_dimensions()
                if name=='optional-attribute':
                    self.data['detail']['sourceAttributes'].append({'id':'20','name':'商品尺寸','values':['长25cm×宽19cm']})
                    self.data['properties'].append({'property_id':20,'property_name':'商品尺寸','type':'measure','required':False,'options':[],
                        'measure_templates':[{'value_modules':[{'values':[]},{'units':[{'unit_name':'cm','unit_id':'39'}]}]}]})
                code,result=self.run_worker();self.assertEqual(code,0,result)
                encoded=json.dumps(result['payload'],sort_keys=True,ensure_ascii=False,separators=(',',':')).encode('utf8')
                self.assertEqual(hashlib.sha256(encoded).hexdigest(),expected[name])

    def test_repeated_conversions_do_not_leak_previous_shop_or_arguments(self):
        import build_shelves as legacy
        import worker
        original_argv=sys.argv
        original_loader=legacy.load
        first=copy.deepcopy(self.data)
        second=copy.deepcopy(self.data)
        second['store']['shopId']='100'
        second['store']['shopName']='另一家店'
        second['snapshot']['skus'][0]['merchantCode']='另一货号'
        second['supplierSkus']['另一货号']=second['supplierSkus'].pop('中文-红')
        first_payload=worker.build(first)
        second_payload=worker.build(second)
        self.assertEqual(first_payload['shopReleaseInfo']['shopId'],'99')
        self.assertEqual(second_payload['shopReleaseInfo']['shopId'],'100')
        self.assertEqual(second_payload['upsertDouYinData']['skuInfo']['goodsSkuDetail'][0]['itemNo'],'另一货号')
        self.assertIs(sys.argv,original_argv)
        self.assertIs(legacy.load,original_loader)
        # Conversion no longer invokes or mutates the old CLI entry point.
        with patch.object(legacy,'main',side_effect=RuntimeError('CLI 不应被调用')):
            self.assertEqual(worker.build(first)['shopReleaseInfo']['shopId'],'99')
        with patch('legacy_adapter.assemble_payload',side_effect=RuntimeError('模拟转换失败')):
            with self.assertRaisesRegex(RuntimeError,'模拟转换失败'):worker.build(first)
        self.assertIs(sys.argv,original_argv)
        self.assertIs(legacy.load,original_loader)
        self.assertEqual(worker.build(first)['shopReleaseInfo']['shopId'],'99')

    def test_concurrent_conversions_keep_store_and_sku_inputs_isolated(self):
        import build_shelves as legacy
        import worker
        original_argv=sys.argv
        original_globals=(legacy.SHOP_ID,legacy.PT_SHOP_ID,legacy.SUPPLY_CO,legacy.OFF_SKUS)
        inputs=[]
        for number in range(50):
            data=copy.deepcopy(self.data)
            data['store']['shopId']=str(number+100)
            data['store']['shopName']='店铺'+str(number)
            data['store']['supplierId']=str(number+300)
            data['snapshot']['skus'][0]['merchantCode']='SKU-'+str(number)
            data['supplierSkus']['SKU-'+str(number)]=data['supplierSkus'].pop('中文-红')
            inputs.append(data)
        with ThreadPoolExecutor(max_workers=12) as pool:
            results=list(pool.map(worker.build,inputs))
        for number,payload in enumerate(results):
            self.assertEqual(payload['shopReleaseInfo']['shopId'],str(number+100))
            self.assertEqual(payload['upsertDouYinData']['skuInfo']['goodsSkuDetail'][0]['itemNo'],'SKU-'+str(number))
            self.assertEqual(payload['upsertDouYinData']['skuInfo']['goodsSkuDetail'][0]['coId'],str(number+300))
        self.assertIs(sys.argv,original_argv)
        self.assertEqual((legacy.SHOP_ID,legacy.PT_SHOP_ID,legacy.SUPPLY_CO,legacy.OFF_SKUS),original_globals)


if __name__ == '__main__':
    unittest.main()
