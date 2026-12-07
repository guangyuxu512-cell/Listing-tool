import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {build} from 'esbuild';

test('比特 SDK 保留自有页标记，只把明确拒绝识别为可重试',async()=>{
  const result=await build({entryPoints:['src/bitbrowser-service.ts'],bundle:true,platform:'node',format:'cjs',
    packages:'external',write:false,logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);
  const {BitBrowserService}=module.exports;let mode='success',body;
  const server=createServer((request,response)=>{
    let text='';request.on('data',chunk=>{text+=chunk;});request.on('end',()=>{
      body=JSON.parse(text);response.writeHead(200,{'Content-Type':'application/json'});
      response.end(JSON.stringify(mode==='success'?{success:true,data:{http:'http://127.0.0.1:12345'}}:
        mode==='rejected'?{success:false,msg:'synthetic rejection'}:{success:true}));
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const service=new BitBrowserService(()=>({port:server.address().port,token:null}));
    const marker='about:blank#siyu-jst-login-00000000-0000-4000-8000-000000000000';
    assert.equal(await service.open('a'.repeat(32),marker),12345);
    assert.equal(body.newPageUrl,marker);assert.equal(body.ignoreDefaultUrls,true);
    mode='rejected';await assert.rejects(service.open('a'.repeat(32),marker),error=>error.code==='BIT_OPEN_REJECTED');
    mode='unknown';await assert.rejects(service.open('a'.repeat(32),marker),error=>error.code!=='BIT_OPEN_REJECTED');
  }finally{await new Promise(resolve=>server.close(resolve));}
});
