"""Independent relay for listing jobs; the entry point wires its components."""
from __future__ import annotations
import os
import logging
from urllib.parse import urlsplit
from relay_contract import (API, ADMIN, HEX_ID, GUID, REQUEST_ID, PRODUCT_ID, MAX_BODY,
    MAX_RESULT_BODY, LEASE_SECONDS, PAIR_SECONDS, PUBLIC_DIR, ApiError, token, digest,
    encoded, clean_string, redact, clean_progress, validate_job)
from relay_store import Store
from relay_http import RelayHTTPServer, make_handler
from receipt_contract import ReceiptPolicy
from receipt_store import ReceiptStore
from receipt_reporting import ReportingClient, ReportingDelivery
from cover_retention import start_cover_retention
from shop_links import ShopLinkSync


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
    policy_file=os.environ.get('LISTING_RECEIPT_POLICY_FILE','')
    reporting_base=os.environ.get('LISTING_REPORTING_BASE','')
    reporting_token_file=os.environ.get('LISTING_REPORTING_TOKEN_FILE','')
    try:
        if bool(reporting_base)!=bool(reporting_token_file):
            raise ValueError()
        policy=ReceiptPolicy.read(policy_file)
        reporting=ReportingClient.from_file(reporting_base,reporting_token_file) if reporting_base else None
    except (ValueError,OSError):
        raise SystemExit('上架回执授权或经营汇总配置无效') from None
    receipts=ReceiptStore(store,policy)
    try:
        links=ShopLinkSync.configured(policy.auto,os.environ)
    except (ValueError,OSError):
        raise SystemExit('店铺名单读取配置无效') from None
    server=RelayHTTPServer(('127.0.0.1',port),make_handler(store,admin_key,origin,receipts))
    if links:
        logging.basicConfig(level=logging.INFO)
        links.thread.start()
    if reporting:
        ReportingDelivery(store.connection,reporting).start()
    start_cover_retention(store.packages.assets)
    print(f'上架任务服务仅监听 127.0.0.1:{port}',flush=True)
    try:
        server.serve_forever()
    finally:
        if links:
            links.stop.set()


if __name__=='__main__':
    main()
