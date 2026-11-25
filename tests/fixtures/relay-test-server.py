import sys
from http.server import ThreadingHTTPServer
from pathlib import Path
from cryptography.fernet import Fernet

root=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(root/'remote-control'))
from server import Store,make_handler

server=ThreadingHTTPServer(('127.0.0.1',0),None)
port=server.server_port
server.RequestHandlerClass=make_handler(Store(sys.argv[1],token_key=Fernet.generate_key()),'local-test-proxy-secret-'+'x'*32,f'http://127.0.0.1:{port}')
print(port,flush=True)
server.serve_forever()
