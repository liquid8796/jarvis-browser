import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('gate',Path(__file__).with_name('live-gate.py'))
gate=importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

class LiveProcessPolicy(unittest.TestCase):
    def test_only_pinned_chrome_titles_are_expanded_and_classified(self):
        pinned=(8,18)
        merged=['/app/browsers/chrome --type=renderer --lang=vi', '', '']
        argv,chrome=gate.process_argv(merged,pinned,pinned)
        self.assertTrue(chrome and '--type=renderer' in argv)
        argv,chrome=gate.process_argv(merged,(8,19),pinned)
        self.assertEqual(argv,merged)
        self.assertFalse(chrome)
        ordinary=['/app/browsers/chrome','--type=renderer','--label=a value','']
        self.assertEqual(gate.process_argv(ordinary,pinned,pinned),(ordinary,True))
        ordinary_fake=['node','--type=renderer','']
        self.assertEqual(gate.process_argv(ordinary_fake,(8,19),pinned),(ordinary_fake,False))
        for flag in ('--no-sandbox','--remote-debugging-port=9222','--disable-namespace-sandbox'):
            with self.subTest(flag=flag):
                argv,chrome=gate.process_argv(['/app/chrome --type=renderer '+flag,''],pinned,pinned)
                self.assertTrue(chrome and gate.has_forbidden_flags(argv))
        self.assertFalse(gate.has_forbidden_flags(gate.process_argv(merged,pinned,pinned)[0]))

    def test_only_exact_worker_chrome_and_private_single_uid_capability_allowed(self):
        base=dict(role='worker',uid=983,cap_eff=0x200000,process_uid=(983,)*4,no_new_privs=True,
                  host_ns=(1,1),main_worker_ns=(1,1),process_ns=(1,2),
                  uid_map='       983        983          1\n',
                  executable=(8,18),pinned=(8,18))
        self.assertTrue(gate.valid_process_capabilities(**base))
        for changed in (
            dict(role='egress'),dict(role='gateway'),dict(uid=0,process_uid=(0,)*4,uid_map='0 0 1'),
            dict(executable=(9,18)),dict(executable=(8,19)),dict(pinned=None),
            dict(process_ns=(1,1)),dict(main_worker_ns=(1,2)),
            dict(uid_map='983 983 1\n0 0 1\n'),dict(uid_map='0 983 1'),
            dict(uid_map='983 0 1'),dict(uid_map='983 983 2'),dict(uid_map='983 983'),dict(uid_map=''),
            dict(cap_eff=0x200001),dict(cap_eff=0x400),dict(no_new_privs=False),
            dict(process_uid=(983,983,983,0)),dict(process_uid=(983,)),
        ):
            with self.subTest(changed=changed):
                self.assertFalse(gate.valid_process_capabilities(**(base|changed)))

    def test_zero_capabilities_remains_default_without_examining_chrome_metadata(self):
        self.assertTrue(gate.valid_process_capabilities('gateway',985,0,(985,)*4,True))
        self.assertFalse(gate.valid_process_capabilities('gateway',985,0,(985,985,0,985),True))
        self.assertFalse(gate.valid_process_capabilities('worker',983,0,(983,)*4,False))
        self.assertFalse(gate.valid_process_capabilities('worker',983,0x200000,(983,)*4,True))

if __name__=='__main__':unittest.main()
