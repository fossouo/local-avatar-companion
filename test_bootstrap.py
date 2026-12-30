"""Synthetic release inputs only. Never download or execute upstream code."""
import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import bootstrap as b


class Bootstrap(unittest.TestCase):
    def test_pinned_gnm(self):
        repo = 'google/gnm-v4'
        name = 'v4_0/gnm_openxr_head.npz'
        entries = [{'rfilename': 'other.npz', 'lfs': {'sha256': b.GNM_SHA}},
                   {'rfilename': name, 'lfs': {'sha256': b.GNM_SHA}}]
        info = {'id': repo, 'sha': b.GNM_REV, 'siblings': entries}
        with patch.object(b, 'fetch', return_value=io.BytesIO(json.dumps(info).encode())) as fetch:
            self.assertEqual(b.gnm_url(), f'{b.HF}/{repo}/resolve/{b.GNM_REV}/{name}')
            self.assertIn(b.GNM_REV, fetch.call_args.args[0])
        for invalid in ({**info, 'sha': 'changed'}, {**info, 'siblings': entries[:1]}):
            with patch.object(b, 'metadata', return_value=invalid):
                with self.assertRaises(ValueError):
                    b.gnm_url()

    def test_integrity(self):
        self.assertEqual(len(bytes.fromhex(b.THREE_SHA)), 64)
        with tempfile.TemporaryDirectory(dir=b.ROOT) as folder:
            target = Path(folder) / 'fixture'
            digest = hashlib.sha512(b'fixture').hexdigest()
            with patch.object(b, 'fetch', return_value=io.BytesIO(b'changed')):
                with self.assertRaises(ValueError):
                    b.download('fixture', target, digest, 'sha512')
                self.assertFalse(target.exists())
            with patch.object(b, 'fetch', return_value=io.BytesIO(b'fixture')) as fetch:
                b.download('fixture', target, digest, 'sha512')
                b.download('fixture', target, digest, 'sha512')
                self.assertEqual(fetch.call_count, 1)
                with self.assertRaises(ValueError):
                    b.download('fixture', target, b.GNM_SHA)
                self.assertEqual(target.read_bytes(), b'fixture')

    def test_three_subset(self):
        names = ('package.json', 'LICENSE', 'build/three.core.js', 'build/three.module.js')
        with tempfile.TemporaryDirectory(dir=b.ROOT) as folder:
            root = Path(folder)
            archive = root / 'fixture.tar.gz'
            with tarfile.open(archive, 'w:gz') as package:
                for name in (*names, 'unused.js'):
                    member = tarfile.TarInfo('package/' + name)
                    member.size = 4
                    package.addfile(member, io.BytesIO(b'test'))
            b.unpack_three(archive, root / 'three')
            self.assertEqual(sorted(str(p.relative_to(root/'three')) for p in
                                    (root/'three').rglob('*') if p.is_file()), sorted(names))

    def test_whisper_requires_pin(self):
        with tempfile.TemporaryDirectory(dir=b.ROOT) as folder:
            root = Path(folder)
            (root/'whisper-src').mkdir()
            with patch.object(b.subprocess, 'check_output', return_value='wrong'), \
                    patch.object(b.subprocess, 'run') as command:
                with self.assertRaises(ValueError):
                    b.build_whisper(root)
                command.assert_not_called()

    def test_redirect(self):
        for url in ('http://huggingface.co/test', 'https://other.invalid/file'):
            with self.assertRaises(ValueError):
                b.OfficialRedirect().redirect_request(None, None, 302, '', {}, url)
