import {lookup} from 'node:dns/promises';
import {BlockList} from 'node:net';
import {mainImageError} from './product-images.js';

const reservedV4=new BlockList();
for(const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],
  ['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])reservedV4.addSubnet(ip,prefix,'ipv4');
const globalV6=new BlockList();
globalV6.addSubnet('2000::',3,'ipv6');
const reservedV6=new BlockList();
for(const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])reservedV6.addSubnet(ip,prefix,'ipv6');
const publicAddress=({address,family})=>family===4?!reservedV4.check(address,'ipv4'):
  family===6&&globalV6.check(address,'ipv6')&&!reservedV6.check(address,'ipv6');

// The executor never downloads user links or forwards credentials to them.
// Resolve their hosts before using the platform's existing image service.
export async function checkPackageImageHosts(urls,cache,resolveHost=lookup){
  const hosts=new Map();
  urls.forEach((url,index)=>{
    const {hostname}=new URL(url);
    if(!hosts.has(hostname))hosts.set(hostname,index+1);
  });
  await Promise.all([...hosts].map(async ([hostname,position])=>{
    let addresses;
    try{addresses=await cache.get(['package-image-host',hostname],()=>resolveHost(hostname,{all:true}));}
    catch{throw mainImageError('main_image_unavailable',`第 ${position} 张主图的域名无法访问`);}
    if(!addresses.length||addresses.some(address=>!publicAddress(address)))
      throw mainImageError('main_image_source_invalid',`第 ${position} 张主图需要使用可公开访问的 HTTPS 链接`);
  }));
}
