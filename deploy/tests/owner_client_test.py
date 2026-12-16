"""Synthetic only. Never opens /etc or makes a network connection."""
import contextlib
import importlib.util
import io
import os
import pathlib
import stat
import tempfile
import unittest
from unittest.mock import patch

helper_file = pathlib.Path(__file__).resolve().parents[1] / "client" / "install-owner-hash.py"
spec = importlib.util.spec_from_file_location("owner_installer", helper_file)
owner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(owner)
VERIFIER = b"scrypt-v1:" + b"A" * 22 + b":" + b"A" * 43 + b"\n"


class OwnerClientTest(unittest.TestCase):
    def test_exactly_one_canonical_line_at_eof(self):
        out = bytearray(78)
        owner.read_verified(io.BytesIO(VERIFIER), out)
        self.assertEqual(len(VERIFIER), 77)
        for invalid in (b"", VERIFIER[:-1], VERIFIER + b"\n", VERIFIER + b"A" * 10000,
                        VERIFIER[:31] + b"z" + VERIFIER[32:], VERIFIER[:-2] + b"z\n",
                        VERIFIER[:52] + b" " + VERIFIER[53:]):
            with self.assertRaises(ValueError):
                owner.read_verified(io.BytesIO(invalid), out)

    def test_no_initializer_output_or_overwrite_branch(self):
        self.assertNotIn(b"\r", helper_file.read_bytes())
        output = io.StringIO()
        with patch.object(owner.os, "geteuid", return_value=123, create=True):
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                self.assertEqual(owner.main(), 1)
        self.assertEqual(output.getvalue(), "")

    @unittest.skipUnless(os.name == "posix" and os.geteuid() == 0, "atomic link test needs root on a disposable POSIX filesystem")
    def test_atomic_install_refuses_existing_file_and_symlink(self):
        with tempfile.TemporaryDirectory(prefix="jb-owner-test-") as root:
            p = pathlib.Path(root)
            fd = os.open(p, owner.DIR_FLAGS)
            try:
                owner.check_directory(fd, private=True)
                original = p / "existing"
                original.write_bytes(b"synthetic marker")
                dest = p / "owner.hash"
                dest.symlink_to(original)
                with self.assertRaises(FileExistsError):
                    owner.provision(fd, bytearray(VERIFIER))
                self.assertTrue(dest.is_symlink())
                self.assertEqual(original.read_bytes(), b"synthetic marker")
                dest.unlink()
                owner.provision(fd, bytearray(VERIFIER))
                self.assertEqual(dest.read_bytes(), VERIFIER)
                self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o600)
                self.assertEqual((dest.stat().st_uid, dest.stat().st_gid), (0, 0))
                with self.assertRaises(FileExistsError):
                    owner.provision(fd, bytearray(VERIFIER))
                self.assertEqual(sorted(x.name for x in p.iterdir()), ["existing", "owner.hash"])
            finally:
                os.close(fd)


if __name__ == "__main__":
    unittest.main(verbosity=2)

