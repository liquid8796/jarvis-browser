import importlib.util
from pathlib import Path
import stat
from types import SimpleNamespace
import unittest
spec=importlib.util.spec_from_file_location('fence',Path(__file__).resolve().parents[1]/'network'/'check-fence.py')
fence=importlib.util.module_from_spec(spec)
spec.loader.exec_module(fence)

ROOT='/opt/jarvis-browser'
RELEASE=ROOT+'/releases/build-123'
BIN=RELEASE+'/runtime/bin/bpftool'
DISTRO='/usr/sbin/bpftool'

def fs(redirect='releases/build-123',remove=(),unsafe=None):
    paths={p:SimpleNamespace(st_mode=stat.S_IFDIR|0o755,st_uid=0) for p in ('/','/opt',ROOT,ROOT+'/releases',RELEASE,RELEASE+'/runtime',RELEASE+'/runtime/bin')}
    paths[ROOT+'/current']=SimpleNamespace(st_mode=stat.S_IFLNK|0o777,st_uid=0)
    paths[BIN]=SimpleNamespace(st_mode=stat.S_IFREG|0o755,st_uid=0)
    for p in remove:paths.pop(p)
    paths.update(unsafe or {})
    def inspect(file):
        if str(file) not in paths:raise FileNotFoundError(str(file))
        return paths[str(file)]
    return {'lstat':inspect,'readlink':lambda file:redirect}

class Trust(unittest.TestCase):
    def test_selects_only_a_fixed_release_binary(self):
        for target in ('releases/build-123',RELEASE):
            self.assertEqual(fence.bpftool_path(**fs(redirect=target)),BIN)
        self.assertEqual(fence.bpftool_path(**fs(remove=(BIN,))),DISTRO)
    def test_rejects_redirects_and_nonroot_or_writable_path_components(self):
        for redirect in ('/usr/sbin','releases/build-123/runtime','releases/build-123/../build-123','releases/../scratch'):
            with self.subTest(redirect=redirect),self.assertRaises(RuntimeError):
                fence.bpftool_path(**fs(redirect=redirect))
        for file,kind,uid in ((ROOT+'/current',stat.S_IFLNK|0o777,1000),
                              (RELEASE,stat.S_IFDIR|0o775,0),
                              (RELEASE+'/runtime/bin',stat.S_IFLNK|0o777,0),
                              (BIN,stat.S_IFLNK|0o777,0),
                              (BIN,stat.S_IFREG|0o644,0),
                              (BIN,stat.S_IFREG|0o755,1000),
                              (BIN,stat.S_IFREG|0o775,0)):
            with self.subTest(file=file,mode=kind,uid=uid),self.assertRaises(RuntimeError):
                fence.bpftool_path(**fs(unsafe={file:SimpleNamespace(st_mode=kind,st_uid=uid)}))
if __name__=='__main__':unittest.main()
