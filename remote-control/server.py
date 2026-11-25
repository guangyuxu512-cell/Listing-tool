"""Independent relay for listing jobs; the entry point wires its components."""
from __future__ import annotations
import os
from http.server import ThreadingHTTPServer
from urllib.parse import urlsplit
from relay_contract import (API, ADMIN, HEX_ID, GUID, REQUEST_ID, PRODUCT_ID, MAX_BODY,
    MAX_RESULT_BODY, LEASE_SECONDS, PAIR_SECONDS, PUBLIC_DIR, ApiError, token, digest,
    encoded, clean_string, redact, clean_progress, validate_job)
from relay_store import Store
from relay_http import make_handler


def main():
    admin_key=os.environ.get('LISTING_PROXY_SECRET','')
    token_key=os.environ.get('LISTING_TOKEN_KEY','')
    origin=os.environ.get('LISTING_PUBLIC_ORIGIN','https://pdc.mysiyuai.top').rstrip('/')
    parsed=urlsplit(origin)
    if len(admin_key)<32 or parsed.scheme!='https' or not parsed.netloc or parsed.path or parsed.query or parsed.fragment:
        raise SystemExit('需要独立代理密钥和 HTTPS 公网域名')
    port=int(os.environ.get('LISTING_PORT','18328'))
    database=os.environ.get('LISTING_DB','./data/listing.sqlite3')
    try:store=Store(database,token_key=token_key)
    except ValueError as error:raise SystemExit(str(error)) from None
    server=ThreadingHTTPServer(('127.0.0.1',port),make_handler(store,admin_key,origin))
    print(f'上架任务服务仅监听 127.0.0.1:{port}',flush=True)
    server.serve_forever()


if __name__=='__main__':
    main()
