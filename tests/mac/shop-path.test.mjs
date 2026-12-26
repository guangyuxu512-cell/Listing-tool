import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {WebSocketServer} from 'ws';
import {once} from 'node:events';
import {runInNewContext} from 'node:vm';
import {tmpdir} from 'node:os';
import {mkdtempSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {PreviewWorkspace} from '../../src/preview/workspace.mjs';

// Completely local Bit target, browser protocol and in-page fetch. Runs the real
// login reader, same-origin route filter, shop parser, media and SKU validations.
test('one synthetic shop through the complete CDP read path, then a changed login',async t=>{
  const server=createServer((req,res)=>{
    assert.equal(req.url,'/json/list');
    res.end(JSON.stringify([{id:'tab',type:'page',url:'https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index',
      webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port+'/devtools/page/test'}]));
  });
  const ws=new WebSocketServer({server});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{for(const client of ws.clients)client.terminate();ws.close();server.close();});
  let user='first';
  const paths=[],pics=['one','two','three'].map(x=>'https://example.test/'+x);
  const responses={
    queryUserAuthShops:[{shopId:25,shopType:'TouTiaoFXG',shopName:'测试一店'}],
    queryChannelPartnerSpuList:[{itemSpuId:'123',itemCoId:'2',itemName:'商品',styleCode:'ABC'}],
    queryGoodsDetail:{itemSpuId:'123',itemCoId:'2',itemName:'商品',styleCode:'ABC',itemMainImage:pics,
      itemSkuList:[{stock:10,colour:'蓝色',supplyPrice:10,itemCode:'A'}]},
    queryFreightTemplateList:{expressTemplateDetailVOS:[{id:'1',templateName:'模板'}]},
    queryBaseData:{categoryData:['102','205']},getCateProperty:[],queryProductUpdateRule:{}
  };
  const evaluate=expression=>runInNewContext(expression,{
    localStorage:{getItem:()=> 'mock-browser-state'},location:{origin:'https://gyl.scm121.com'},window:{},
    AbortController,setTimeout,clearTimeout,
    fetch:async (path,options)=>{
      assert.ok(path.startsWith('/api/'));
      const url=new URL(path,'https://gyl.scm121.com'),route=url.pathname.split('/').at(-1);
      assert.ok(Object.hasOwn(responses,route));assert.equal(options.credentials,'include');
      assert.equal(options.redirect,'error');
      paths.push(route);
      return {status:200,text:async()=>JSON.stringify({success:true,data:responses[route]})};
    }
  });
  ws.on('connection',socket=>socket.on('message',async bytes=>{
    const {id,method,params}=JSON.parse(bytes);
    let result;
    if(method==='Network.getCookies'){
      const fake='sample.'+Buffer.from(JSON.stringify({coId:'example',uid:user})).toString('base64url')+'.example';
      result={cookies:[{name:'DISTRYBUTION_TOKEN',value:fake}]};
    }else{
      assert.equal(method,'Runtime.evaluate');
      result={result:{value:await evaluate(params.expression)}};
    }
    socket.send(JSON.stringify({id,result}));
  }));
  const dir=mkdtempSync(join(tmpdir(),'siyu-mac-only-'));
  const bit={listWindows:async()=>[{id:'test',seq:7}],resetCache(){},ports:async()=>({test:server.address().port})};
  const app=new PreviewWorkspace(dir,async()=>({changed:false,bytes:10}),{bit,download:async()=>({bytes:Buffer.alloc(10)})});
  const [profile]=await app.profiles(),session=await app.connect(profile.key);
  assert.equal(session.shops.length,1);
  const input={revision:session.revision,shop:'25',page:1};
  const page=await app.products(input);
  const expected=await app.check({...input,item:page.items[0].key});
  assert.equal(expected.report.submitted,false);assert.deepEqual(expected.report.issues,[]);
  assert.equal(expected.report.photos.verified,3);
  assert.deepEqual([...new Set(paths)],Object.keys(responses));
  const count=paths.length;
  user='second';await assert.rejects(app.products(input),/登录或窗口/);assert.equal(paths.length,count);
  for(const file of readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('.json'))){
    const saved=readFileSync(join(dir,file),'utf8');
    assert.doesNotMatch(saved,/mock-browser-state|sample\.|DISTRYBUTION_TOKEN|Authorization|Cookie/);
  }
});
