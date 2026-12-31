import json
import os
import sys
from pathlib import Path

from cryptography.fernet import Fernet

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, os.environ.get("LISTING_TEST_RELAY_ROOT", str(root / "remote-control")))

from receipt_contract import ReceiptPolicy
from receipt_store import ReceiptStore
from relay_contract import digest, token
from relay_http import RelayHTTPServer, make_handler
from relay_store import Store

store = Store(sys.argv[1], token_key=Fernet.generate_key())
created = store.create_worker({"name": "quarantined test workspace"})
paired = store.pair({"profileId": "a" * 32, "pairCode": created["pairCode"]})
reader = token("read_fixture")
worker = paired["workerId"]
policy = ReceiptPolicy({"workers": {worker: {"https://example.test": sys.argv[2:] or ["1", "2"]}},
                        "readers": [{"tokenSha256": digest(reader), "workerIds": [worker]}]})
server = RelayHTTPServer(("127.0.0.1", 0), make_handler(
    store, "x" * 32, "https://relay.test", ReceiptStore(store, policy)))
print(json.dumps({"port": server.server_port, "reader": reader, "ai": created["aiToken"], **paired}), flush=True)
server.serve_forever()
