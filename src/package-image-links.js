import {lookup} from 'node:dns/promises';
import {BlockList,isIP} from 'node:net';
import {mainImageError} from './product-images.js';

const reservedV4=new BlockList();
for(const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],
  ['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])reservedV4.addSubnet(ip,prefix,'ipv4');
const globalV6=new BlockList();
globalV6.addSubnet('2000::',3,'ipv6');
const reservedV6=new BlockList();
for(const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])reservedV6.addSubnet(ip,prefix,'ipv6');
const fakeIpV4=new BlockList();
fakeIpV4.addSubnet('198.18.0.0',15,'ipv4');
function publicAddress(value){
  const {address,family}=value||{};
  try{return family===4?!reservedV4.check(address,'ipv4'):
    family===6&&globalV6.check(address,'ipv6')&&!reservedV6.check(address,'ipv6');}
  catch{return false;}
}
function fakeAddress(value){
  const {address,family}=value||{};
  try{return (family===4||family===6)&&fakeIpV4.check(address,family===4?'ipv4':'ipv6');}
  catch{return false;}
}

// A local proxy can return 198.18/15 Fake-IP addresses even for public hosts.
// Ask a public resolver only in that case; never accept its private answers.
export async function lookupPublicDns(hostname,fetcher=fetch){
  const families=[['A',1,4],['AAAA',28,6]];
  const groups=await Promise.all(families.map(async ([type,recordType,family])=>{
    const url=new URL('https://cloudflare-dns.com/dns-query');
    url.searchParams.set('name',hostname);url.searchParams.set('type',type);
    const response=await fetcher(url.href,{headers:{accept:'application/dns-json'},credentials:'omit',
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw new Error('公共 DNS 查询失败');
    const result=await response.json();
    if(result?.Status!==0 || (result.Answer!==undefined && !Array.isArray(result.Answer)))
      throw new Error('公共 DNS 响应无效');
    return (result.Answer||[]).filter(record=>record?.type===recordType).map(record=>{
      if(typeof record.data!=='string'||isIP(record.data)!==family)throw new Error('公共 DNS 地址无效');
      return {address:record.data,family};
    });
  }));
  return groups.flat();
}

// Resolve package hosts before the anonymous media read or vendor transfer.
export async function checkPackageImageHosts(urls,cache,resolveHost=lookup,resolvePublic=lookupPublicDns){
  const hosts=new Map(),resolved=new Map();
  urls.forEach((url,index)=>{
    const {hostname}=new URL(url);
    if(!hosts.has(hostname))hosts.set(hostname,index+1);
  });
  await Promise.all([...hosts].map(async ([hostname,position])=>{
    let addresses;
    try{addresses=await cache.get(['package-image-host',hostname],()=>resolveHost(hostname,{all:true}));}
    catch{throw mainImageError('main_image_unavailable',`第 ${position} 张主图的域名无法访问`);}
    if(!Array.isArray(addresses)||!addresses.length || addresses.some(address=>!publicAddress(address)&&!fakeAddress(address)))
      throw mainImageError('main_image_source_invalid',`第 ${position} 张主图需要使用可公开访问的 HTTPS 链接`);
    if(addresses.some(fakeAddress)){
      try{addresses=await cache.get(['package-image-public-dns',hostname],()=>resolvePublic(hostname));}
      catch{throw mainImageError('main_image_unavailable',`第 ${position} 张主图的公网域名暂时无法核验`);}
      if(!Array.isArray(addresses)||!addresses.length||addresses.some(address=>!publicAddress(address)))
        throw mainImageError('main_image_source_invalid',`第 ${position} 张主图需要使用可公开访问的 HTTPS 链接`);
    }
    resolved.set(hostname,addresses);
  }));
  return resolved;
}
