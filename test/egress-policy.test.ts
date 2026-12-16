import test from 'node:test';
import assert from 'node:assert/strict';
import { approveDestination, type ResolveAll } from '../apps/egress/src/policy.ts';
import { collectDnsAnswers } from '../apps/egress/src/resolver.ts';

const PUBLIC = '93.184.215.14'; // Values are never contacted; all DNS/transport is replaced.
const V6 = '2606:4700:4700::1111';
const DNS: ResolveAll = async () => [{address:PUBLIC,family:4},{address:V6,family:6}];

test('a hostname is canonicalized and yields a literal pin for the selected port', async () => {
  const names:string[]=[];
  const target=await approveDestination('WWW.Fixture.dev.',443,async name=>{names.push(name);return DNS(name)},[]);
  assert.deepEqual(target,{hostname:'www.fixture.dev',port:443,address:PUBLIC,family:4});
  assert.deepEqual(names,['www.fixture.dev']);
});
test('global IP literals require no DNS at all and canonicalize equivalent IPv6 spellings',async()=>{
  const never: ResolveAll=async()=>assert.fail('looked up a literal');
  assert.equal((await approveDestination(PUBLIC,80,never,[])).address,PUBLIC);
  assert.equal((await approveDestination('[2606:4700:4700:0000:0:0:0000:1111]',443,never,[])).address,V6);
});
test('denies mixed or malformed answer sets, special ranges and host aliases',async()=>{
  for(const ip of ['0.1.2.3','10.1.2.3','100.127.255.255','127.99.0.1','169.254.1.5','172.31.4.5','192.0.0.9','192.0.2.1','192.31.196.1','192.52.193.1','192.88.99.2','192.168.1.5','192.175.48.1','198.19.255.255','198.51.100.1','203.0.113.2','224.1.1.1','255.255.255.255','::','::1','::ffff:8.8.8.8','64:ff9b::1','100::1','2001::1','2001:db8::1','2002::1','2620:4f:8000::1','3ffe::1','3fff::1','fc00::1','fe80::1%1','ff02::1', '2606:4700:1:2:0:5efe:101:101']){
    await assert.rejects(approveDestination('fixture.dev',80,async()=>[{address:PUBLIC,family:4},{address:ip,family:ip.includes(':')?6:4}],[]),/Egress denied/,ip);
  }
  await assert.rejects(approveDestination('fixture.dev',80,DNS,['2606:4700:4700:0:0:0:0:1111']));
  await assert.rejects(approveDestination('fixture.dev',80,async()=>[],[]));
  await assert.rejects(approveDestination('fixture.dev',80,async()=>[{address:V6,family:4}],[]));
});
test('ambiguous authorities, special hostnames and non-browser ports never reach DNS',async()=>{
  let reads=0; const dns:ResolveAll=async n=>{reads++;return DNS(n)};
  for(const name of ['0177.0.0.1','0x01010101','1234','1.2.3','localhost','thing.localhost','router.internal','router.local','foo.home.arpa','A B.dev','a..dev','a@fixture.dev','fixture.dev%2f','fixture.dev:0','[::1%3]']) {
    await assert.rejects(approveDestination(name,443,dns,[]),/Egress denied/,name);
  }
  await assert.rejects(approveDestination('fixture.dev',8443,dns,[]));
  assert.equal(reads,0);
});
test('DNS combines A and AAAA, accepts NODATA only and fails if either query is incomplete',async()=>{
 const noData=()=>Promise.reject(Object.assign(new Error(),{code:'ENODATA'}));
 const transient=()=>Promise.reject(Object.assign(new Error(),{code:'ETIMEOUT'}));
 const got=await collectDnsAnswers('fixture.dev',{resolve4:async()=>[PUBLIC],resolve6:async()=>[V6]});
 assert.deepEqual(got,[{address:PUBLIC,family:4},{address:V6,family:6}]);
 assert.deepEqual(await collectDnsAnswers('fixture.dev',{resolve4:noData,resolve6:async()=>[V6]}),[{address:V6,family:6}]);
 await assert.rejects(collectDnsAnswers('fixture.dev',{resolve4:async()=>[PUBLIC],resolve6:transient}));
});
