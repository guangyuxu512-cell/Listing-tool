"""Local-only proxy mimicking the production authentication boundary."""
import http.client
import sys
from cryptography.fernet import Fernet
import threading
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path

root=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(root/'remote-control'))
from server import Store,make_handler

secret='local-ui-proxy-secret-'+'x'*32

class Proxy(BaseHTTPRequestHandler):
    def log_message(self,*_):pass
    def forward(self):
        length=int(self.headers.get('Content-Length','0'))
        body=self.rfile.read(length) if length else None
        headers={k:v for k,v in self.headers.items() if k.lower() not in ('host','x-listing-admin-key','connection')}
        if self.path.startswith('/listing/'):headers['X-Listing-Admin-Key']=secret
        conn=http.client.HTTPConnection('127.0.0.1',service.server_port,timeout=10)
        conn.request(self.command,self.path,body,headers);response=conn.getresponse();data=response.read()
        self.send_response(response.status)
        for key,value in response.getheaders():
            if key.lower() not in ('server','date','connection'):self.send_header(key,value)
        self.end_headers();self.wfile.write(data);conn.close()
    do_GET=forward
    do_POST=forward

proxy=ThreadingHTTPServer(('127.0.0.1',0),Proxy)
service=ThreadingHTTPServer(('127.0.0.1',0),make_handler(Store(sys.argv[1],token_key=Fernet.generate_key()),secret,f'http://127.0.0.1:{proxy.server_port}'))
threading.Thread(target=service.serve_forever,daemon=True).start()
print(proxy.server_port,flush=True)
proxy.serve_forever()
