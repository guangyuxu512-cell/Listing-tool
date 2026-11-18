# -*- coding: utf-8 -*-
"""聚水潭渠道端 API 直连客户端

从 hdr2.jsonl 里抓到的真实请求头复用鉴权，不需要浏览器页面。
用法:
    python scmapi.py get  <path_and_query>
    python scmapi.py post <path> <json_file|inline_json>
"""
import json
import os
import sys
import urllib.parse

import requests

HDR_SRC = "hdr2.jsonl"
LIVE_SRC = "auth_live.json"          # python auth.py 生成的最新登录态
BASE = "https://gyl.scm121.com"


def _sample_headers():
    """从最近一次真实抓包里取静态头（sec-ch-ua 之类），跳过鉴权和长度相关头"""
    skip = {"cookie", "content-length", "host", "connection",
            "accept-encoding", "content-type", "accept", "authorization", "gwfp"}
    best = None
    if not os.path.isfile(HDR_SRC):
        return {}
    for line in open(HDR_SRC, encoding="utf-8"):
        line = line.strip()
        if not line:
            continue
        o = json.loads(line)
        if "queryBaseData" not in (o.get("url") or ""):
            continue
        best = o
    if not best:
        return {}
    return {k: v for k, v in (best.get("headers") or {}).items()
            if k.lower() not in skip}


def load_headers():
    """优先用 auth.py 抓的最新登录态，再用抓包样本补齐其他头"""
    h = _sample_headers()

    if os.path.isfile(LIVE_SRC):
        live = json.load(open(LIVE_SRC, encoding="utf-8"))
        for k, v in live.items():
            if k.startswith("_"):
                continue
            if v:
                h[k] = v

    if not h.get("Authorization"):
        raise SystemExit("没有登录态：先跑 python auth.py（需比特浏览器里聚水潭已登录）")

    h.setdefault("Content-Type", "application/json")
    h.setdefault("Accept", "application/json, text/plain, */*")
    return h


def session():
    s = requests.Session()
    s.trust_env = False                      # 忽略系统代理
    s.proxies = {"http": None, "https": None}
    return s


def main():
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    mode = sys.argv[1]
    h = load_headers()
    s = session()

    if mode == "get":
        path = sys.argv[2]
        url = BASE + path
        r = s.get(url, headers=h, timeout=30)
        print("HTTP", r.status_code, "len", len(r.text))
        print(r.text[:3000])
        return

    if mode == "post":
        path = sys.argv[2]
        arg = sys.argv[3]
        if arg.startswith("@"):
            body = open(arg[1:], encoding="utf-8").read()
        else:
            body = arg
        url = BASE + path
        r = s.post(url, headers=h, data=body.encode("utf-8"), timeout=60)
        print("HTTP", r.status_code, "len", len(r.text))
        print(r.text[:4000])
        return

    raise SystemExit("未知模式: " + mode)


if __name__ == "__main__":
    main()
