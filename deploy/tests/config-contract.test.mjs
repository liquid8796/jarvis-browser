import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readEgressConfig} from '../../apps/egress/src/proxy.ts';
// No sockets and no DNS. Check real T2 config parser using the actual T7 service's pinned tuple.
test('production egress accepts the exact OS-enforced worker link, aliases and resolver',()=>{
 const unit=readFileSync(new URL('../systemd/jarvis-browser-egress.service',import.meta.url),'utf8');
 const fields=/^Environment=(JB_EGRESS_BIND=[^\r\n]+)/m.exec(unit);
 assert.ok(fields);const env=Object.fromEntries(fields[1].split(/\s+/).map(s=>s.split('=')));
 const config=JSON.parse(readFileSync(new URL('../network/policy.example.json',import.meta.url),'utf8'));
 assert.doesNotThrow(()=>readEgressConfig({...env,JB_EGRESS_DENY_IPS:config.deny_ips.join(','),JB_EGRESS_DNS:config.dns4,JB_EGRESS_DENY_CIDRS:'11.22.33.0/24'}))
});
