# -*- coding: utf-8 -*-
"""build_shelves.py —— 用 UU 数据包填充聚水潭「上架提交体」

模板: shelves_target.json（从真实 singleShelvesDouDian 请求拦截得到）
数据: Desktop/UU/douyin_3852290334071589485_UU.txt
属性: cate_1000009495.json（抖音袜套类目 52 个属性）
输出: shelves_payload.json
"""
import copy
import hashlib
import os
import re
import json

TPL = "shelves_target.json"
PKG = r"C:\Users\Administrator\Desktop\UU\douyin_3852290334071589485_UU.txt"
CATE = "cate_1000009495.json"
OUT = "shelves_payload.json"
LEAF_OVERRIDE = None        # --leaf 指定叶子类目（覆盖数据包里的 catId3）

STOCK = 999
OFF_SKUS = []              # 要设成下架的 SKU：按规格值名模糊匹配（--off 可多次）
SUPPLY_CO = "15341818"      # 供货商 ID（沿用模板）

# 目标容器（聚水潭里那个"被替换内容"的商品）
SHOP_ID = "21632889"                                # 抖音店铺 MyCookLab
SPU_ID = "E8EE22F27DF3493B8D582215A4EB2C71"         # itemSpuId
ITEM_CO_ID = "12144986"                             # 商品 coId
PT_SHOP_ID = "20076747"                             # 聚水潭内部的抖店 ID（取类目属性用）
FALLBACK = {"810": "热敷保暖", "3127": "涤纶"}
LEAF_CATE = 0   # 必填「功能」无精确匹配时的近似值


def fetch_cate_props(leaf):
    """从接口取该类目的官方属性表（含 type/required/options），并缓存到本地"""
    import scm
    st, js = scm.call(
        "get",
        "/api/goods/shelves/douDianShelves/getCateProperty"
        "?shopId=%s&categoryLeafId=%s" % (PT_SHOP_ID, leaf))
    data = js.get("data") or []
    if data:
        json.dump(data, open("cate_%s.json" % leaf, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
        print("  已下载类目属性表 cate_%s.json（%d 个属性）" % (leaf, len(data)))
    return data


def fetch_forecast(title, first_image, prefer_leaf, pkg_chain=None):
    """调抖音类目预测，返回 (categoryData, recommendId, forecastCategory)"""
    import scm
    body = {"shopId": SHOP_ID, "spuList": [{
        "firstMainImage": first_image, "itemName": title,
        "itemSpuId": SPU_ID}]}
    st, js = scm.call(
        "post",
        "/api/goods/goods/goGoodsDouyin/categoryForecastDyWithNameAndMainImageV2",
        json.dumps(body, ensure_ascii=False))
    items = (js.get("data") or [])
    lst = (items[0].get("categoryForecastList") if items else None) or []
    pick = None
    for c in lst:
        fc = c.get("forecastCategory") or []
        if fc and str(fc[-1].get("categoryId")) == str(prefer_leaf):
            pick = fc
            break
    if pick is None and lst and pkg_chain and all(pkg_chain):
        recid = (lst[0].get("forecastCategory") or [{}])[0].get("categoryRecommendId")
        fc = [{"categoryId": c, "categoryName": "", "isLeaf": (i == len(pkg_chain) - 1),
               "categoryRecommendId": recid} for i, c in enumerate(pkg_chain)]
        print("  包里类目 %s 不在推荐列表，沿用包里类目（recId 借用推荐）" % pkg_chain[-1])
        return list(pkg_chain), recid, fc
    if pick is None and lst:
        pick = lst[0].get("forecastCategory")
        print("  注意: 首选类目 %s 不在推荐列表，改用 %s" % (
            prefer_leaf, [x["categoryName"] for x in pick]))
    if not pick:
        raise SystemExit("类目预测没返回结果")
    chain = [str(x["categoryId"]) for x in pick]
    recid = pick[0].get("categoryRecommendId")
    fc = [{"categoryId": str(x["categoryId"]), "categoryName": x["categoryName"],
           "isLeaf": x["isLeaf"], "categoryRecommendId": x.get("categoryRecommendId")}
          for x in pick]
    print("  推荐类目:", ">>".join(x["categoryName"] for x in pick))
    return chain, recid, fc


def load():
    tpl = json.load(open(TPL, encoding="utf-8"))
    pkg = json.load(open(PKG, encoding="utf-8"))
    # 类目属性模板按数据包的叶子类目挑，找不到就提示缺哪个文件
    leaf = str(LEAF_OVERRIDE or (pkg.get("goodsInfo") or {}).get("catId3") or "")
    cate_file = CATE if CATE else ("cate_%s.json" % leaf)
    if not os.path.isfile(cate_file):
        print("类目 %s 没有本地属性表，正在从接口拉取…" % leaf)
        cate = fetch_cate_props(leaf)
        if not cate:
            print("  该类目没返回属性表，改用数据包里的属性结构（可能被判必填未完善）")
            return tpl, pkg, []
        return tpl, pkg, cate
    cate = json.load(open(cate_file, encoding="utf-8"))
    print("类目属性模板:", cate_file, "| 属性数", len(cate))
    return tpl, pkg, cate


def uuid_of(seed):
    """稳定伪 UUID，用作 baseSkuId"""
    h = hashlib.md5(seed.encode("utf-8")).hexdigest().upper()
    return "%s%s%s%s%s" % (h[0:8], h[8:12], h[12:16], h[16:20], h[20:32])


def norm_img(u, square=False):
    """抖音图床默认给 webp，抖店不收。改成 jpeg 变体。

    square=True 时按 1200x1200 重采样（主图/规格图，方形）
    否则取原始尺寸（详情图，保持原始长宽比）
    """
    if not u:
        return u
    if "ecombdimg.com" not in u and "~tplv-" not in u:
        return u
    suffix = ("~tplv-5mmsx3fupr-resize:1200:1200:q100.jpeg" if square
              else "~tplv-5mmsx3fupr-image.jpeg")
    if "~tplv-" in u:
        return re.sub(r"~tplv-.*$", suffix, u)
    return u + suffix


def build_dims(pkg):
    """解析出规格维度与取值，返回 (dims, combos)
    dims: [{label, kid, values:[{vid, name, pic}]}]
    combos: [{key, vidxs:[], price, skuId}]"""
    sd = pkg["spec_detail_value"]["value"]
    # 组合价表：有的包带 _source_sku_prices（多维度组合价），有的没有
    prices = pkg.get("_source_sku_prices") or {}

    dims = []
    for di, dim in enumerate(sd):
        vals = []
        for vi, sv in enumerate(dim.get("spec_values") or []):
            # 规格值里不能带 | ^ , 这些是拼接分隔符
            name = re.sub(r"\s*[|^,]+\s*", "/", (sv.get("name") or "")).strip("/")
            vals.append({
                "vid": 1012 + sum(len(x["values"]) for x in dims) + vi,
                "name": name,
                "spec_id": str(sv.get("id") or ""),
                "pic": norm_img(sv.get("img_url") or "", square=True),
                "price": sv.get("_price"),
            })
        dims.append({"label": (dim.get("name") or "规格").split("（")[0],
                     "kid": 1001 + di, "values": vals})

    if not prices:
        # 没有组合价表：单维度可以从商品 SKU 面板的每个规格值价格直接取
        if len(dims) != 1:
            raise SystemExit(
                "这个包有 %d 个规格维度，但缺少组合价格表 _source_sku_prices，无法确定每个 SKU 的价格"
                % len(dims))
        name_price = {}
        for d in ((pkg.get("goodsSkuInfo") or {}).get("sku_detail") or []):
            for it in d.get("spec_item_list") or []:
                n = (it.get("name") or "").strip()
                pr = it.get("price")
                if n and pr:
                    try:
                        name_price[n] = float(pr)
                    except Exception:
                        pass
        combos = []
        for vi, v in enumerate(dims[0]["values"]):
            pr = name_price.get(v["name"]) or v["price"]
            if pr is None:
                raise SystemExit("规格值「%s」没有价格，无法生成 SKU" % v["name"])
            combos.append({"key": v["spec_id"], "vidxs": [vi], "price": round(float(pr), 2)})
        print("  价格来源: 规格值单价（无组合价表），%d 个 SKU" % len(combos))
        return dims, combos

    combos = []
    for key, pv in prices.items():
        parts = key.split("_")
        vidxs = []
        ok = True
        for di, dim in enumerate(dims):
            found = None
            for vi, v in enumerate(dim["values"]):
                if v["spec_id"] == parts[di]:
                    found = vi
                    break
            if found is None:
                ok = False
                break
            vidxs.append(found)
        if not ok:
            continue
        combos.append({
            "key": key,
            "vidxs": vidxs,
            "price": round((pv.get("first_price") or {}).get("left_price_num", 0) / 100.0, 2),
        })
    return dims, combos


def build_sku_info(dims, combos):
    goods_sku = []
    off_hit = []
    for dim in dims:
        goods_sku.append({
            "name": dim["kid"],
            "label": dim["label"],
            "realLabel": dim["label"],
            "value": [{
                "value": v["vid"],
                "label": v["name"],
                "checked": True,
                "pic": ({"uid": uuid_of(v["pic"]), "status": "done", "url": v["pic"]}
                        if v["pic"] else None),
            } for v in dim["values"]],
            "enableImage": True,
        })

    details = []
    for i, c in enumerate(combos):
        skus = []
        for di, vidx in enumerate(c["vidxs"]):
            v = dims[di]["values"][vidx]
            skus.append({"kid": dims[di]["kid"], "k": dims[di]["label"],
                         "vid": v["vid"], "v": v["name"]})
        item_no = "RUU-%03d" % (i + 1)
        idstr = "_".join("%d-%d" % (dims[di]["kid"], dims[di]["values"][vidx]["vid"])
                         for di, vidx in enumerate(c["vidxs"]))
        # SKU 售卖状态：douYinSkuDetailExtra.skuStatus（true=售卖，false=下架）
        vals = [dims[di]["values"][vidx]["name"] for di, vidx in enumerate(c["vidxs"])]
        is_off = any(o and any(o in v for v in vals) for o in OFF_SKUS)
        if is_off:
            off_hit.append("%s(%s)" % (item_no, "/".join(vals)))
        details.append({
            "douYinSkuDetailExtra": {"skuStatus": not is_off},
            "quantity": STOCK,
            "skus": skus,
            "supplyPrice": c["price"],
            "erpSkuStatus": 0 if is_off else 1,
            "taoBaoSkuParam": {},
            "tmallSkuParam": {},
            "baseSkuId": uuid_of(c["key"] + item_no),
            "coId": SUPPLY_CO,
            "itemNo": item_no,
            "dealPriceNinetyMax": round(c["price"] * 1.3, 1),
            "price": c["price"],
            "tikTokSkuDetailExtra": {},
            "multiPrice": 0,
            "id": idstr,
            "realItemNo": item_no,
            "manuallyAdd": False,
            "pic": next((dims[di]["values"][vidx]["pic"] for di, vidx in enumerate(c["vidxs"])
                         if dims[di]["values"][vidx]["pic"]), ""),
        })
    if off_hit:
        print("  设为下架的 SKU %d 个: %s" % (len(off_hit), ", ".join(off_hit)))
        if len(off_hit) >= len(details):
            raise SystemExit("不能把所有 SKU 都设成下架：平台要求至少启用一个 SKU")
    return {"goodsSku": goods_sku, "goodsSkuDetail": details}


def build_props_auto(pv, leaf_cate=0):
    global LEAF_CATE
    LEAF_CATE = int(leaf_cate or 0)
    """没有类目模板时，直接用数据包里的属性结构构建 newProductFormat。

    数据包 category_properties_value 是抖音原生结构：
      k=属性名, value_id=标准选项ID('0' 表示自定义), value_name=值, diy_type
    有标准选项ID 就直接用 ID，没有就按自定义文本提交。
    """
    out = {}
    for pid, vals in pv.items():
        vals = [v for v in (vals or []) if (v.get("value_name") or "").strip()]
        if not vals:
            continue
        multi = len(vals) > 1
        ptype = "multi_select" if multi else "select"
        # 属性对象要带上完整骨架，缺 category_id/cid 会被抖音判成「类目属性已失效」
        item = {
            "measure_templates": [],
            "diy_type": vals[0].get("diy_type", 0),
            "important_type": 0,
            "type": ptype,
            "property_id": str(pid),
            "required": False,
            "property_name": vals[0].get("k") or "",
            "relation_id": 0,
            "has_sub_property": False,
            "sequence": len(out),
            "feature_type_list": [],
            "category_id": LEAF_CATE,
            "catePropSpecialRule": None,
            "property_pic_rule": {"available": False, "required": False},
            "multi_select_max": 5 if multi else 0,
            "options": [],
            "property_type": 0,
            "pics": None,
            "cid": LEAF_CATE,
            "status": 0,
        }
        if multi:
            item["value"] = [
                (str(v.get("value_id")) if str(v.get("value_id") or "0") != "0"
                 else v["value_name"]) for v in vals]
        else:
            v = vals[0]
            vid = str(v.get("value_id") or "0")
            item["value"] = {"value": vid if vid != "0" else v["value_name"],
                             "label": v["value_name"]}
        out[str(pid)] = item
    print("  按数据包结构构建属性 %d 个（标准选项 %d，自定义 %d）" % (
        len(out),
        sum(1 for x in out.values()
            if isinstance(x.get("value"), dict) and x["value"]["value"] != x["value"]["label"]),
        sum(1 for x in out.values()
            if isinstance(x.get("value"), dict) and x["value"]["value"] == x["value"]["label"])))
    return out


def build_measure(item, raw):
    """数值+单位型属性（如 面料材质 = 聚酯纤维100%）

    前端校验代码里明确：这类属性 value 若是字符串，直接判定「已失效，请重新选择」。
    必须传数组 [{material, unit, unitValue}]，并配一份 options 供回显。
    返回 (value, options)；模板不带两个模块时返回 (None, []) 走降级。
    """
    tpl = (item.get("measure_templates") or [{}])[0] or {}
    mods = tpl.get("value_modules") or []
    if len(mods) < 2:
        return None, []
    m1, m2 = mods[0], mods[1]

    s = str(raw or "").strip()
    pct = ""
    mo = re.match(r"^(.*?)(\d+(?:\.\d+)?)\s*%\s*$", s)
    material = (mo.group(1) if mo else s).strip()
    if mo:
        pct = mo.group(2)

    pool = [str(x.get("value_name") or "").strip() for x in (m1.get("values") or [])]
    if material and material not in pool:          # 名称对不上就按最长前缀归一
        cand = sorted([n for n in pool if n and (material.startswith(n) or n in material)],
                      key=len, reverse=True)
        if cand:
            material = cand[0]

    unit_name = ((m2.get("units") or [{}])[0] or {}).get("unit_name", "")
    unit_id = ((m2.get("units") or [{}])[0] or {}).get("unit_id", "")
    try:
        unit_obj = {"value": int(unit_id), "label": unit_name}
    except (TypeError, ValueError):
        unit_obj = {"value": unit_id, "label": unit_name}
    unit_value = pct or "100"

    value = [{"material": material, "unit": unit_obj, "unitValue": unit_value}]
    ml = [{"unit": None, "prefix": m1.get("prefix", ""), "moduleId": m1.get("module_id"),
           "suffix": m1.get("suffix", ""), "unitValue": material},
          {"unit": unit_obj, "prefix": m2.get("prefix", ""), "moduleId": m2.get("module_id"),
           "suffix": m2.get("suffix", ""), "unitValue": unit_value}]
    options = [{"name": "%s%s%s" % (material, unit_value, unit_name), "value": 0,
                "measureInfo": {"moduleList": ml, "template_id": tpl.get("template_id")}}]
    return value, options


def build_props(cate, pv):
    """类目属性模板 + 数据包值 -> newProductFormat

    text         : value = "文本"
    select       : value = {"value": opid, "label": 名称}
    multi_select : value = ["opid", ...]，options 为完整选项对象
    命中标准选项用其 ID，未命中按自定义值提交
    """
    out = {}
    hit, miss = [], []
    for p in cate:
        pid = str(p["property_id"])
        if pid == "0":          # 品牌走 shopShelvesParams
            continue
        item = copy.deepcopy(p)
        opts = p.get("options") or []
        by_name = {str(o.get("name") or "").strip(): o for o in opts}
        ptype = p.get("type") or "text"
        names = [str(v.get("value_name") or "").strip()
                 for v in (pv.get(pid) or []) if v.get("value_name")]

        if ptype == "text":
            item["value"] = names[0] if names else ""
            # text 型：值非空必须回显到 options（[{name: 值}]）。
            # options 传 [] 会被服务端当成「没选」，必填项直接判「未完善」→ 5000。
            # 实测：2685=南阳禧丽兰家纺有限公司 + options:[] 恒拒，
            #       同值 + options:[{name:同值}] 一次通过。
            item["options"] = ([{"name": item["value"]}] if item["value"] else [])

        elif ptype == "select":
            if names and names[0] in by_name:
                o = by_name[names[0]]
                item["options"] = [{"value": str(o.get("value")),
                                    "name": o.get("name")}]
                item["value"] = {"value": str(o.get("value")),
                                 "label": o.get("name")}
                hit.append((pid, names[0]))
            elif names and str(p.get("diy_type") or 0) == "1":
                # diy_type=1：该类目属性允许自定义。抖音包里的自定义值 value_id 记 "0"，
                # 名称走 options，value 与 options 双写（与标准选项同一形状，只是 id=0）
                item["options"] = [{"value": "0", "name": names[0]}]
                item["value"] = {"value": "0", "label": names[0]}
                hit.append((pid, names[0] + "(自定义)"))
            elif names and p.get("required"):
                # 必填但值不在标准选项：必须兜底到一个合法值，否则判「必填未完善」
                o = by_name.get(FALLBACK.get(pid, "")) or (opts[0] if opts else None)
                if o is not None:
                    item["options"] = [{"value": str(o.get("value")), "name": o.get("name")}]
                    item["value"] = {"value": str(o.get("value")), "label": o.get("name")}
                    hit.append((pid, "%s(兜底)" % o.get("name")))
                else:
                    item["value"] = []
                    item["options"] = []
                    miss.append((pid, names[0] + "(无选项可兜底)"))
            elif names:
                # 非必填 + 值不在标准选项（抖音侧自定义值，抖店不收）：
                # 硬传「有值但 options 空」会被判没选，实测同款会 5000，直接清空
                item["value"] = []
                item["options"] = []
                miss.append((pid, names[0] + "(非必填已清空)"))
            else:
                item["value"] = []
                item["options"] = []

        elif ptype == "multi_select":
            ids, chosen = [], []
            for n in names:
                if n in by_name:
                    o = by_name[n]
                    ids.append(str(o.get("value")))
                    chosen.append(o)
                    hit.append((pid, n))
                else:
                    miss.append((pid, n))
            item["options"] = chosen or []
            item["value"] = ids
            if not ids and names and str(p.get("diy_type") or 0) == "1":
                # 同上：多选自定义，value 给 ["0"]，options 逐个回显名称
                item["options"] = [{"value": "0", "name": n} for n in names]
                item["value"] = ["0"]
                hit.append((pid, ",".join(names) + "(自定义)"))
            elif not ids and p.get("required"):        # 必填项兜底到合法标准值
                fallback = FALLBACK.get(pid)
                o = by_name.get(fallback) if fallback else None
                if o is None and opts:               # 没有指定兜底就取第一个选项
                    o = opts[0]
                    fallback = str(o.get("name") or "")
                if o is not None:
                    item["options"] = [o]
                    item["value"] = [str(o.get("value"))]
                    miss = [m for m in miss if m[0] != pid]
                    hit.append((pid, str(fallback) + "(兜底)"))

        elif ptype in ("measure", "multi_value_measure", "multi_value"):
            # 测量型属性：value 必须是数组，空值也要给 []，传字符串会被判「已失效」
            mv, mo_ = build_measure(item, names[0] if names else "")
            if mv is not None:
                item["value"] = mv
                item["options"] = mo_
                hit.append((pid, "%s(数值型)" % (names[0] if names else "")))
            else:
                item["value"] = []
                item["options"] = []
                if names:
                    miss.append((pid, names[0]))

        else:
            item["value"] = names[0] if names else ""

        out[pid] = item

    print("属性命中标准选项 %d 个，自定义 %d 个" % (len(hit), len(miss)))
    if miss:
        print("  自定义值:", miss[:8])

    return out


def audit_payload(b):
    """提交前自检：拦截会导致 5000「有必填项未完善」的属性不一致。

    聚水潭属性对象里 value 与 options 是「双写」的：
      - select / multi_select / measure：本来就会带 options
      - text：必须 options=[{"name": value}]，传 [] 会被服务端判成「没选」
    三份副本（顶层 / product / upsertDouYinData）都要过一遍。
    """
    holders = [("顶层", b.get("newProductFormat") or {}),
               ("product", (b.get("product") or {}).get("newProductFormat") or {}),
               ("upsert", (b.get("upsertDouYinData") or {}).get("newProductFormat") or {})]
    bad_req, bad_echo = [], []
    for tag, npf in holders:
        for pid, v in npf.items():
            val = v.get("value")
            empty = val in ("", None) or val == [] or val == {}
            if v.get("required") and empty:
                bad_req.append((tag, pid, v.get("property_name")))
            elif not empty and not v.get("options"):
                bad_echo.append((tag, pid, v.get("property_name"), v.get("type")))
    total = sum(len(h[1]) for h in holders)
    print("\n[自检] 三份属性副本共 %d 项" % total)
    if bad_req:
        print("  X 必填为空 %d 处（会被 5000 拒）:" % len(bad_req))
        for t in bad_req[:10]:
            print("     ", t)
    if bad_echo:
        print("  X 有值但 options 为空 %d 处（会被判「必填项未完善」）:" % len(bad_echo))
        for t in bad_echo[:10]:
            print("     ", t)
    if not bad_req and not bad_echo:
        print("  OK 属性一致性通过：无空必填、无「有值未回显」")
    return not (bad_req or bad_echo)


def bind_container(b, spu, co):
    """把提交体绑定到指定容器（itemSpuId/itemCoId/资料ID/店铺）。"""
    tpl_spu = b["shopShelvesParams"][0]["itemParam"][0].get("itemSpuId")
    if spu == tpl_spu and co == str(b.get("coId")):
        return
    pid = None
    try:
        import scm
        body = json.dumps({"itemSpuId": spu, "shelvesType": "DISTRIBUTION",
                           "originator": "CHANNEL", "itemCoId": co}, ensure_ascii=False)
        st, js = scm.call("post", "/api/goods/goChannelGoodsDouyin/queryPlatformData", body)
        pid = (js.get("data") or {}).get("id")
    except Exception as e:
        print("  [warn] 查容器资料失败:", e)
    b["product"]["id"] = pid or b["product"].get("id")
    b["upsertDouYinData"]["id"] = pid or b["upsertDouYinData"].get("id")
    b["upsertDouYinData"]["itemSpuId"] = spu
    b["upsertDouYinData"]["itemCoId"] = co
    ip = b["shopShelvesParams"][0]["itemParam"][0]
    ip["itemSpuId"] = spu
    if "shopReleaseInfo" in b:
        b["shopReleaseInfo"]["itemSpuId"] = spu
    b["coId"] = co
    print("  容器绑定: spu=%s co=%s 资料ID=%s" % (spu[:8], co, pid))


def main():
    global PKG, OUT, CATE, SPU_ID, ITEM_CO_ID, LEAF_OVERRIDE, OFF_SKUS

    import argparse, os as _os
    ap = argparse.ArgumentParser(description="用抖音数据包生成聚水潭上架提交体")
    ap.add_argument("pkg", nargs="?", default=PKG, help="数据包 txt/json 路径")
    ap.add_argument("-o", "--out", default=None, help="输出 json（默认 shelves_payload.<包名尾号>.json）")
    ap.add_argument("--spu", default=SPU_ID, help="目标容器 itemSpuId")
    ap.add_argument("--co", default=ITEM_CO_ID, help="目标容器 itemCoId")
    ap.add_argument("--cate", default=None, help="指定类目属性模板 json")
    ap.add_argument("--leaf", default=None, help="指定叶子类目 id（覆盖数据包类目）")
    ap.add_argument("--auto", action="store_true",
                    help="属性照搬数据包原生结构（不套聚水潭类目表）")
    ap.add_argument("--off", action="append", default=[], metavar="规格值",
                    help="把规格值里含该串的 SKU 设为下架，可多次（如 --off 酒红 --off 卡其）")
    a = ap.parse_args()

    PKG = a.pkg
    SPU_ID = a.spu
    ITEM_CO_ID = a.co
    CATE = a.cate
    LEAF_OVERRIDE = a.leaf
    OFF_SKUS = list(a.off or [])
    if not OUT or a.out:
        pass
    if not _os.path.isfile(PKG):
        raise SystemExit("数据包不存在: " + PKG)
    if a.out:
        OUT = a.out
    else:
        import re as _re
        m = _re.search(r"(\d{15,})", PKG)
        OUT = "shelves_payload_%s.json" % (m.group(1) if m else "out")

    tpl, pkg, cate = load()
    g = pkg["goodsInfo"]
    title = g["goodsName"]
    images = [norm_img(u, square=True) for u in g["goodsImageList"]]
    detail = pkg.get("goodsDetailInfo") or {}
    dims, combos = build_dims(pkg)
    pv = pkg["category_properties_value"]["value"]

    print("规格维度:", [(d["label"], len(d["values"])) for d in dims])
    print("SKU 组合:", len(combos), "价格区间:",
          min(c["price"] for c in combos), "-", max(c["price"] for c in combos))

    pkg_chain = [str(g.get("catId1") or ""), str(g.get("catId2") or ""),
                 str(g.get("catId3") or "")]
    cate_chain, rec_id, fc = fetch_forecast(title, images[0],
                                            str(LEAF_OVERRIDE or g["catId3"]), pkg_chain)
    props = build_props_auto(pv, cate_chain[-1]) if (a.auto or not cate) else build_props(cate, pv)
    sku_info = build_sku_info(dims, combos)

    # 详情图列表
    desc_imgs = []
    for it in (detail.get("detail_imgs") or []):
        urls = it.get("url_list") or []
        if urls:
            desc_imgs.append(norm_img(urls[0]))
    print("详情图:", len(desc_imgs))

    detail_join = "|".join(images)
    main_join = "|".join(images)
    desc_join = "|".join(desc_imgs) if desc_imgs else tpl["upsertDouYinData"]["description"]

    # 规格图串：值|url^值|url
    spec_pic_pairs = []
    for d in dims:
        for v in d["values"]:
            if v["pic"]:
                spec_pic_pairs.append("%s|%s" % (v["name"], v["pic"]))
    spec_pic = "^".join(spec_pic_pairs)

    # 规格串：维度名|值1,值2^维度名|值1,值2
    spec_ids = "^".join("%s|%s" % (d["label"], ",".join(v["name"] for v in d["values"])) for d in dims)

    details = sku_info["goodsSkuDetail"]
    code = "|".join(d["itemNo"] for d in details)
    price_str = "|".join(str(int(round(d["price"] * 100))) for d in details)
    stock_str = "|".join(str(d["quantity"]) for d in details)

    b = copy.deepcopy(tpl)
    u = b["upsertDouYinData"]
    p = b["product"]

    # --- 文字 ---
    p["name"] = title
    # 短标题：抖店上限 11 字（前端也是 11 字），超出截断，避免被判超限
    short = (title or "")[:11]
    p["shortProductName"] = short
    u["itemName"] = title
    u["shortProductName"] = short

    # --- 图片 ---
    u["itemMainImage"] = main_join
    # 3:4 主图留空：素材是 1:1 方图，塞进去会被判"主图数量不足"
    u["mainImageThreeFour"] = []
    b["mainImageThreeFour"] = []
    u["description"] = desc_join
    p["description"] = desc_join
    # product.pic 按主图列表解析，单张会被判"最少3张"，必须给整串
    p["pic"] = main_join
    # 商品库未提供独立白底图；不能用主图或模板素材冒充。
    p["whiteGroundImage"] = ""
    u["whiteGroundImage"] = ""
    # 长图/视频留空，避免混入模板里的原商品素材
    p["longImageThreeFour"] = ""
    u["longImageThreeFour"] = ""   # 同上，避免混入模板素材
    u["mainVideo"] = ""
    u["itemSpareImage"] = []
    p["itemSpareImage"] = []

    # --- 类目与属性 ---
    b["categoryData"] = cate_chain
    u["categoryData"] = cate_chain
    b["categoryRecommendId"] = rec_id
    b["newProductFormat"] = props
    u["newProductFormat"] = props
    p["newProductFormat"] = props

    # --- SKU ---
    u["skuInfo"] = sku_info
    u["specPic"] = spec_pic
    u["specDetailIds"] = spec_ids
    u["code"] = code
    u["price"] = price_str
    u["stockNum"] = stock_str

    # --- 店铺参数 ---
    ip = b["shopShelvesParams"][0]["itemParam"][0]
    ip["platformCategoryForecast"] = {"forecastCategory": fc}

    # --- 容器绑定（切容器时必须同步，否则会发到模板里的老容器上）---
    bind_container(b, SPU_ID, ITEM_CO_ID)

    with open(OUT, "w", encoding="utf-8") as output:
        json.dump(b, output, ensure_ascii=False, indent=1)
    print("\n已生成", OUT)
    print("  标题:", title)
    print("  类目:", cate_chain)
    print("  属性:", len(props), "个")
    print("  主图:", len(images), "详情图:", len(desc_imgs), "SKU:", len(details))
    print("  code:", code[:80])
    print("  price:", price_str[:80])
    audit_payload(b)


if __name__ == "__main__":
    main()
