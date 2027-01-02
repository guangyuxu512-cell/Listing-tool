import {listingBrandDetail,resolveShopBrand} from './shop-brand.js';
import {applyQuote,verifyPreparedPrices} from './shop-pricing.js';
import {categoryProperties,listFreight} from './shops.js';
import {safeId} from './identifiers.js';
import {prepareProductMedia} from './product-media.js';
import {clearWhiteGroundImage,applyThreeFourImages,mainImageError,selectMainImages} from './product-images.js';
import {checkPackageImageHosts} from './package-image-links.js';
import {applySizeTemplate,resolveSizeTemplate} from './size-template.js';
import {shelvesConfig,resolveAfterSale,applyAfterSale} from './listing-settings.js';
import {validatePayload} from './listing-payload.js';
import {mergePlatformAttributes,platformAttributes,sourcePlatformData} from './source-data.js';
import {applySkuRuleExtras,skuRuleIssues} from './spec-rule.js';
import {productSkuPlan} from './sku-rule-client.js';
import {platformRuleIssues,applyPlatformSkuPictureRule} from './platform-rules.js';
import {inspectCategoryAttributes} from './category-attributes.js';
import {fillMissingSkuCodes} from './sku-codes.js';
import {captureSkuInputs} from './listing-receipts.js';

const clone=value=>JSON.parse(JSON.stringify(value));
const text=value=>String(value??'').trim();

function brandName(detail){
  const attrs=detail.targetAttributes?.length?detail.targetAttributes:(detail.sourceAttributes||[]);
  const brand=attrs.find(item=>text(item.name)==='品牌');
  const values=(brand?.values||[]).map(text).filter(Boolean);
  if(!values.length && Array.isArray(brand?.valueItems))values.push(...brand.valueItems.map(item=>text(item.name)).filter(Boolean));
  if(new Set(values).size!==1)throw new Error('商品品牌未填写或不唯一');
  return values[0];
}

// Resolve shop-specific metadata and build a checked payload. This module does
// not submit a product or write to the product library.
export async function prepareListing({log,cloud,api,auth,fetcher,engine,template,metadataCache,mediaCache,signal,isStopped,
  target,report,detail,snapshot,shopPricing,carrier,supplierSkus,requiresSupplier,saleType,usingPool}){
  const [store,freightData,channel]=await Promise.all([api.store(carrier,target.shop.id),
    metadataCache.get(['freight',target.shop.id],()=>listFreight(auth,target.shop.id,fetcher)),
    api.platform(carrier)]);
  const freight=freightData.items.find(item=>item.id===target.freightId);
  if(!freight)throw new Error('运费模板已不可用');
  const invalidSourceCode=usingPool?'CARRIER_INVALID':requiresSupplier?'SOURCE_BASE_UNAVAILABLE':'';
  if(channel && ((channel.itemSpuId!=null&&String(channel.itemSpuId)!==carrier.spu)||
    (channel.itemCoId!=null&&String(channel.itemCoId)!==carrier.co)))
    throw Object.assign(new Error('聚水潭返回的资料与货源不一致'),{code:invalidSourceCode});
  let sourceBase=channel,originalSupplier=false;
  if(!sourceBase){sourceBase=await api.supplier(carrier);if(sourceBase){sourceBase=clone(sourceBase);delete sourceBase.id;originalSupplier=true;}}
  if(!sourceBase || typeof sourceBase!=='object'||Array.isArray(sourceBase))
    throw Object.assign(new Error('聚水潭商品资料不可用'),{code:invalidSourceCode});
  // channel is a mutable publishing carrier, not evidence of original goods.
  if(requiresSupplier && originalSupplier)detail=mergePlatformAttributes(detail,platformAttributes(sourceBase));
  carrier.id=channel?.id?safeId(channel.id,'商品资料 ID'):'';
  const category=report.category;
  if(!Array.isArray(category)||!category.length)throw new Error('商品类目未确认');
  const leaf=category.at(-1).id;
  if(typeof api.productRule!=='function')throw new Error('无法读取目标店铺商品发布规则');
  // Reused preflight results do not prove that another shop has the same SKU
  // rules. This cache is scoped to the current account and expires after 60s.
  const [checked,properties,selectedBrand]=await Promise.all([
    productSkuPlan({cloud,cache:metadataCache,auth,shopId:target.shop.id,shopName:target.shop.name,
      categoryId:leaf,productId:detail?.product?.product_id||report.id,snapshot,getRule:()=>api.productRule(target.shop.id,leaf)}),
    metadataCache.get(['properties',target.shop.id,leaf],()=>categoryProperties(auth,target.shop.id,leaf,fetcher)),
    resolveShopBrand(api,metadataCache,target.shop.id,category,target.shopBrand)]);
  detail=listingBrandDetail(detail,selectedBrand);
  const rule=checked.rule;
  const loadOriginal=()=>detail?.product?.source_platform==='jushuitan'&&detail.product.source_product_id?
    metadataCache.get(['original-source',detail.product.source_product_id],()=>sourcePlatformData(api,detail.product.source_product_id)):
    Promise.resolve(null);
  if(checked.status==='rule_unavailable')throw new Error('平台未返回销售规格规则');
  // Hash codes from original spec IDs, independent of a shop's conversion.
  const skuCodeSnapshot=snapshot;
  const skuPlan=checked.plan;
  const ruleIssues=platformRuleIssues(rule,snapshot,{mainImageCount:selectMainImages(detail.images).length});
  ruleIssues.unshift(...skuRuleIssues(skuPlan));
  const afterSale=await resolveAfterSale({vendor:api,cache:metadataCache,rule,category,snapshot,loadOriginal});
  ruleIssues.push(...afterSale.issues);
  const attrs=inspectCategoryAttributes(detail,properties);
  ruleIssues.push(...attrs.issueDetails);
  if(ruleIssues.length)throw Object.assign(new Error(ruleIssues.map(issue=>issue.message).join('；')),{issueDetails:ruleIssues});
  detail=attrs.detail;
  // The SKU planner returns an unpriced library snapshot, even after a successful preflight.
  snapshot=applyQuote(skuPlan.snapshot,shopPricing);
  const mainImageUrls=target.listingPackages?.[report.id]?.mainImageUrls;
  if(mainImageUrls)await checkPackageImageHosts(mainImageUrls,metadataCache);
  let threeFourImages;
  log?.('image','start');
  try{
    ({detail,snapshot,threeFourImages}=await prepareProductMedia({detail,snapshot,api,cache:mediaCache,signal,shopId:target.shop.id,
      requireThreeFour:rule?.mainImageThreeFourRule?.required===true,mainImageUrls}));
    log?.('image','ok');
  }catch(error){
    log?.('image','failed',['VENDOR_NETWORK','CLOUD_NETWORK'].includes(error?.code)?'network':'system');
    throw error;
  }
  if(isStopped())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
  const firstImage=(detail.images||[]).filter(item=>item.image_type==='main'&&item.source_url)
    .sort((a,b)=>a.sort_order-b.sort_order)[0]?.source_url;
  if(!firstImage)throw new Error('商品主图缺失');
  const name=brandName(detail);
  const [brand,forecast]=await Promise.all([
    selectedBrand||metadataCache.get(['brand',target.shop.id,leaf,name],()=>api.brand(target.shop.id,leaf,name)),
    api.forecast(target.shop.id,carrier,detail.product.title,firstImage,category)
  ]);
  const payload=clearWhiteGroundImage(await engine({template,detail,snapshot,category,properties,measurePlans:attrs.measurePlans,store,freight,brand,carrier,
    forecast,supplierSkus,requiresSupplier,saleType}));
  if(mainImageUrls){
    const square=selectMainImages(detail.images),ordered=square.map(image=>image.source_url).join('|');
    if(square.length!==mainImageUrls.length||payload.product?.pic!==ordered||payload.upsertDouYinData?.itemMainImage!==ordered)
      throw mainImageError('main_image_order_mismatch','转换后的主图数量或顺序与资料包不一致');
  }
  applyThreeFourImages(payload,threeFourImages);
  applyAfterSale(payload,afterSale.value);
  applySkuRuleExtras(payload,skuPlan);
  applyPlatformSkuPictureRule(payload,rule);
  fillMissingSkuCodes(payload,skuCodeSnapshot,detail?.product?.product_id);
  let sizeTemplate=null;
  const requiresSize=rule?.componentTemplateRule?.sizeTemplateIsShow && rule.componentTemplateRule.sizeTemplateRequired;
  if(requiresSize){
    const config=await shelvesConfig(api,metadataCache);
    sizeTemplate=await resolveSizeTemplate({rule,snapshot,detail,mode:config?.sizeTemplateType,category,loadOriginal,
      loadShopTemplates:()=>metadataCache.get(['size-templates',target.shop.id],()=>api.sizeTemplates(target.shop.id))});
  }
  applySizeTemplate(payload,sizeTemplate);
  validatePayload(payload,{shopId:target.shop.id,shopBrand:selectedBrand,freightId:target.freightId,carrier,category,snapshot,supplierSkus,requiresSupplier,
    saleType,threeFourImages,afterSale:afterSale.value,sizeTemplate});
  verifyPreparedPrices(payload,shopPricing);
  return {sourceBase,payload,category,brand,receiptSku:captureSkuInputs(skuCodeSnapshot,snapshot,payload)};
}
