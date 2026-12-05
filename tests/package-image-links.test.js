import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BatchCache} from '../src/batch-cache.js';
import {checkPackageImageHosts,lookupPublicDns} from '../src/package-image-links.js';

const urls=['https://center.example/images/a.png'];
const host='center.example';
const local=rows=>async()=>rows;
const fail=async()=>{throw new Error('resolver unavailable');};

test('正常公网 DNS 不调用备用解析',async()=>{
  await checkPackageImageHosts(urls,new BatchCache(),local([
    {address:'1.1.1.1',family:4},{address:'2606:4700:4700::1111',family:6}
  ]),fail);
});

test('代理 Fake-IP 使用公网解析并缓存，同一域名并发仅解析一次',async()=>{
  let queries=0;
  const publicDns=async name=>{assert.equal(name,host);queries++;await new Promise(r=>setTimeout(r,10));
    return [{address:'1.1.1.1',family:4},{address:'2606:4700:4700::1111',family:6}];};
  const cache=new BatchCache();
  await Promise.all(Array.from({length:20},()=>checkPackageImageHosts(urls,cache,
    local([{address:'198.18.0.156',family:4}]),publicDns)));
  assert.equal(queries,1);
  await checkPackageImageHosts(urls,new BatchCache(),local([{address:'::ffff:198.18.0.5',family:6}]),publicDns);
  assert.equal(queries,2);
});

test('内网、空地址、混合内网或备用 DNS 返回内网时拒绝',async()=>{
  let fallbackCalls=0;
  const fallback=async()=>{fallbackCalls++;return [{address:'1.1.1.1',family:4}];};
  for(const rows of [[],[{address:'192.168.1.2',family:4}],
    [{address:'198.18.0.1',family:4},{address:'10.0.0.2',family:4}],
    [{address:'::ffff:127.0.0.1',family:6}], [null]]){
    await assert.rejects(checkPackageImageHosts(urls,new BatchCache(),local(rows),fallback),{code:'main_image_source_invalid'});
  }
  assert.equal(fallbackCalls,0);
  for(const rows of [[],[{address:'10.0.0.5',family:4}],
    [{address:'1.1.1.1',family:4},{address:'::1',family:6}], [{address:'198.18.0.2',family:4}]]){
    await assert.rejects(checkPackageImageHosts(urls,new BatchCache(),local([{address:'198.18.0.1',family:4}]),local(rows)),
      {code:'main_image_source_invalid'});
  }
});

test('公网 DNS 不可用时保持拒绝，不能把 Fake-IP 当公网',async()=>{
  await assert.rejects(checkPackageImageHosts(urls,new BatchCache(),local([{address:'198.18.0.1',family:4}]),fail),
    {code:'main_image_unavailable'});
});

test('公共解析只读取 A、AAAA 记录，错误响应不放行',async()=>{
  const seen=[];
  const fetcher=async (url,options)=>{
    const parsed=new URL(url);seen.push(parsed.searchParams.get('type'));
    assert.equal(parsed.origin,'https://cloudflare-dns.com');assert.equal(parsed.searchParams.get('name'),host);
    assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');
    return {ok:true,json:async()=>({Status:0,Answer:parsed.searchParams.get('type')==='A'?
      [{type:5,data:'alias.example'},{type:1,data:'1.1.1.1'}]:[{type:28,data:'2606:4700:4700::1111'}]})};
  };
  assert.deepEqual(await lookupPublicDns(host,fetcher),[
    {address:'1.1.1.1',family:4},{address:'2606:4700:4700::1111',family:6}
  ]);
  assert.deepEqual(seen.sort(),['A','AAAA']);
  await assert.rejects(lookupPublicDns(host,async()=>({ok:true,json:async()=>({Status:0,Answer:[{type:1,data:'not-an-ip'}]})})));
  await assert.rejects(lookupPublicDns(host,async()=>({ok:false})));
  await assert.rejects(lookupPublicDns(host,async()=>({ok:true,json:async()=>({Status:3})})));
});
