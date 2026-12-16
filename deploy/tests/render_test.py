import pathlib, sys, unittest
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'network'))
from render import render
class PolicyInputTests(unittest.TestCase):
    def test_typed_aliases_and_resolver_match_app_and_kernel_without_nesting(self):
        s,resolver,env=render({'dns4':'9.9.9.9','deny_ips':['158.180.59.36','203.0.113.10','2001:db8::a'],'deny_cidrs':['11.22.33.0/24']},1881)
        self.assertNotIn('$',s);self.assertIn('meta skuid 1881 jump proxy_only',s)
        for x in ('158.180.59.36','203.0.113.10','2001:db8::a','11.22.33.0/24'):self.assertIn(x,s)
        self.assertIn('JB_EGRESS_DNS=9.9.9.9\n',env)
        self.assertIn('JB_EGRESS_DENY_CIDRS=11.22.33.0/24\n',env)
        self.assertIn('nameserver 9.9.9.9',resolver)
    def test_reject_missing_public_host_private_resolver_and_invalid_ranges(self):
        for dns,ips,nets in [('9.9.9.9',[],[]),('127.0.0.1',['158.180.59.36'],[]),('224.0.0.42',['158.180.59.36'],[]),('9.9.9.9',['158.180.59.36'],['bad']),('9.9.9.9',['158.180.59.36'],['9.9.9.0/24']),('9.9.9.9',['158.180.59.36\n'],[])]:
            with self.subTest(dns=dns,ips=ips,nets=nets), self.assertRaises(ValueError):
                render({'dns4':dns,'deny_ips':ips,'deny_cidrs':nets},1881)
if __name__=='__main__':unittest.main()
