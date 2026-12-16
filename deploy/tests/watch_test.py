import importlib.util, pathlib, unittest
path=pathlib.Path(__file__).resolve().parents[1]/'network'/'watch.py'
class Drift(unittest.TestCase):
    def test_link_identity_requires_exact_interface_and_positive_integer(self):
        self.assertTrue(path.exists(),"policy liveness monitor missing")
        sp=importlib.util.spec_from_file_location("net_watch",path); m=importlib.util.module_from_spec(sp);sp.loader.exec_module(m)
        self.assertEqual(m.link_index(b'[{"ifname":"jb-h0","ifindex":42}]'),42)
        for bad in (b'garbled',b'{}',b'[]',b'[{},{}]',b'[{"ifname":"eth0","ifindex":42}]',b'[{"ifname":"jb-h0","ifindex":0}]',b'[{"ifname":"jb-h0","ifindex":true}]',b'[{"ifname":"jb-h0","ifindex":"42"}]'):
            with self.subTest(bad=bad),self.assertRaises((RuntimeError, ValueError)):
                m.link_index(bad)
    def test_any_barrier_failure_revokes_once_and_never_signals_ready(self):
        self.assertTrue(path.exists(),"policy liveness monitor missing")
        sp=importlib.util.spec_from_file_location("net_watch",path); m=importlib.util.module_from_spec(sp);sp.loader.exec_module(m)
        for kind in ('host','worker','subscriber','namespace'):
            events=[]
            def inspect():raise RuntimeError(kind)
            with self.assertRaises(RuntimeError):m.checked(inspect,lambda:events.append('revoke'))
            self.assertEqual(events,['revoke'])
    def test_pinned_digest_drift_and_inconclusive_state_are_not_healthy(self):
        self.assertTrue(path.exists(),"policy liveness monitor missing")
        sp=importlib.util.spec_from_file_location("net_watch",path); m=importlib.util.module_from_spec(sp);sp.loader.exec_module(m)
        self.assertTrue(m.matches('a'*64,'a'*64))
        for expected,observed in [('a'*64,'b'*64),('',''),('d','d'),('a'*64,None)]:self.assertFalse(m.matches(expected,observed))
if __name__=='__main__':unittest.main()
