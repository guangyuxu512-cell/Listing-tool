import sys
import base64
from http.server import ThreadingHTTPServer
from pathlib import Path

root=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(root/'remote-control'))
from server import Store,make_handler

server=ThreadingHTTPServer(('127.0.0.1',0),None)
port=server.server_port
test_key=base64.urlsafe_b64encode(bytes([1])*32)
server.RequestHandlerClass=make_handler(Store(sys.argv[1],token_key=test_key),'local-test-proxy-secret-'+'x'*32,f'http://127.0.0.1:{port}')
print(port,flush=True)
server.serve_forever()
