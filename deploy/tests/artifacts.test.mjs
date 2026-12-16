import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
const get=p=>{const u=new URL(p,import.meta.url); assert.ok(existsSync(u),'missing '+p); return readFileSync(u,'utf8').replace(/\r/g,'')};
test('only the proxy TCP tuple survives worker OUTPUT; reverse tuple only on INPUT',()=>{
  const s=get('../network/worker.nft');
  for (const [chain,line] of [['output','oifname "jb-w0" ip saddr 198.18.235.2 ip daddr 198.18.235.1 tcp dport 18080 ct state { new, established } accept'],['input','iifname "jb-w0" ip saddr 198.18.235.1 ip daddr 198.18.235.2 tcp sport 18080 ct state established accept']]){
    const body=s.split('chain '+chain+' {')[1].split('\n  }')[0];
    assert.match(body,/policy drop;/);assert.deepEqual(body.split('\n').filter(x=>x.includes(' accept')).map(x=>x.trim()),[line]);
  }
  assert.doesNotMatch(s,/flush ruleset|masquerade|dnat|snat/i)
});
test('host keeps unrelated traffic alone and proxy UID fails closed on private, host, DNS, ports',()=>{
  const s=get('../network/jarvis-browser.nft');
  assert.doesNotMatch(s,/flush ruleset|masquerade|policy drop;|dnat|snat/i);
  assert.match(s,/meta skuid \$proxy_uid jump proxy_only/);
  const c=s.split('chain proxy_only {')[1].split('\n  }')[0];
  for(const deny of ['fib daddr type { local, broadcast, multicast } drop','ip daddr @deny4 drop','ip6 daddr @deny6 drop','ip6 daddr != 2000::/3 drop']) assert.ok(c.indexOf(deny)>=0 && c.indexOf(deny)<c.indexOf('tcp dport { 80, 443 } accept'));
  assert.match(c,/\n    drop\s*$/);
  for(const f of ['127.0.0.0/8','169.254.0.0/16','100.64.0.0/10','192.0.2.0/24','198.18.0.0/15','2002::/16','2001:db8::/32','$extra_deny4']) assert.ok(s.includes(f),f);
});
test('nonroot services keep isolation and credentials independent',()=>{
  const worker=get('../systemd/jarvis-browser-worker.service'),gateway=get('../systemd/jarvis-browser-gateway.service'),egress=get('../systemd/jarvis-browser-egress.service');
  for(const [s,id] of [[worker,'worker'],[gateway,'gateway'],[egress,'egress']]){
    assert.ok(s.includes('User=jb-'+id));assert.ok(s.includes('NoNewPrivileges=yes'));assert.ok(s.includes('CapabilityBoundingSet=\n'));assert.ok(!s.includes('--no-sandbox'))
  }
  assert.match(worker,/NetworkNamespacePath=\/run\/netns\/jb-browser/);
  assert.match(worker,/RootDirectory=\/opt\/jarvis-browser\/jail/);
  assert.match(worker,/RuntimeDirectoryMode=0750/);assert.match(egress,/check-fence\.py/);
  assert.match(worker,/BindsTo=jarvis-browser-policy-watch.service/);
  assert.match(worker,/-nolisten tcp/);assert.match(gateway,/LoadCredential=owner.hash:/);
  assert.match(egress,/BindsTo=jarvis-browser-network.service/);
});
