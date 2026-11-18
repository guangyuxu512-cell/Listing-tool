# -*- coding: utf-8 -*-
"""scm.py —— 聚水潭渠道端 API 小工具（不截断，直接落盘）

用法:
  python scm.py get <path?query> [out.json]
  python scm.py post <path> <@file|json> [out.json]
"""
import json
import sys

import scmapi


def call(mode, path, body=None):
    h = scmapi.load_headers()
    s = scmapi.session()
    url = scmapi.BASE + path
    if mode == "get":
        r = s.get(url, headers=h, timeout=40)
    else:
        r = s.post(url, headers=h, data=body.encode("utf-8"), timeout=90)
    try:
        return r.status_code, r.json()
    except Exception:
        return r.status_code, {"_raw": r.text}


if __name__ == "__main__":
    mode = sys.argv[1]
    path = sys.argv[2]
    body = None
    out = None
    if mode == "post":
        a = sys.argv[3]
        body = open(a[1:], encoding="utf-8").read() if a.startswith("@") else a
        out = sys.argv[4] if len(sys.argv) > 4 else None
    else:
        out = sys.argv[3] if len(sys.argv) > 3 else None

    st, js = call(mode, path, body)
    txt = json.dumps(js, ensure_ascii=False, indent=1)
    if out:
        open(out, "w", encoding="utf-8").write(txt)
        print("HTTP", st, "->", out, len(txt), "bytes")
    else:
        print("HTTP", st)
        print(txt[:2000])
