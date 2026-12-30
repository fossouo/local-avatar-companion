"""Manual, project-local asset setup. No downloads at application startup."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import quote, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler

ROOT = Path(__file__).resolve().parent
HF = 'https://huggingface.co'
GNM_REV = '8d61589a34a9d2edbaf29a36bf280421f3aab632'
GNM_SHA = '92b12b276fa9612c529ff58ff68847691ba31ec3551f498f8f7e32a5dc544229'
THREE = 'https://registry.npmjs.org/three/-/three-0.180.0.tgz'
THREE_SHA = base64.b64decode(
    'o+qycAMZrh+TsE01GqWUxUIKR1AL0S8pq7zDkYOQw8GqfX8b8VoCKYUoHbhiX5j+7hr8XsuHDVU6+gkQJQKg9w=='
).hex()
WHISPER = 'https://github.com/ggml-org/whisper.cpp.git'
WHISPER_COMMIT = '96ec4d9823e9d0211944172da35f9f29134af990'  # v1.9.6
BASE_REV = '5359861c739e955e79d9a303bcbc70fb988958b1'
BASE_SHA = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898'
BASE_NAME = 'ggml-base-q5_1.bin'


class OfficialRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        host = url.hostname or ''
        if (url.scheme != 'https' or url.username is not None or url.port not in (443, None)
                or not (host in ('huggingface.co', 'registry.npmjs.org')
                        or host.endswith(('.huggingface.co', '.hf.co')))):
            raise ValueError('Unexpected download redirect')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch(url):
    return build_opener(ProxyHandler({}), OfficialRedirect()).open(url, timeout=60)


def metadata(path):
    with fetch(HF + '/api/models' + path) as response:
        data = response.read(2_000_001)
    if len(data) > 2_000_000:
        raise ValueError('Unexpected metadata size')
    return json.loads(data)


def gnm_url():
    repo = 'google/gnm-v4'
    name = 'v4_0/gnm_openxr_head.npz'
    info = metadata(f'/{repo}/revision/{GNM_REV}?blobs=true')
    if info['sha'] != GNM_REV or info['id'] != repo:
        raise ValueError('Unexpected GNM revision')
    for entry in info['siblings']:
        if entry.get('rfilename') == name and entry.get('lfs', {}).get('sha256') == GNM_SHA:
            return f'{HF}/{repo}/resolve/{GNM_REV}/' + quote(name)
    raise ValueError('Pinned OpenXR file not found')

def verify(path, expected, algorithm='sha256'):
    with path.open('rb') as src:
        actual = hashlib.file_digest(src, algorithm).hexdigest()
    if actual != expected:
        raise ValueError(f'Checksum mismatch for {path.name}')


def download(url, target, expected, algorithm='sha256'):
    if target.exists():
        verify(target, expected, algorithm)
        return
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        pending = Path(tmp) / target.name
        with fetch(url() if callable(url) else url) as src, pending.open('xb') as out:
            shutil.copyfileobj(src, out)
        verify(pending, expected, algorithm)
        pending.replace(target)


def unpack_three(archive, target):
    # Copy only regular files to explicit destinations. Never extract archive paths.
    with tarfile.open(archive, 'r:gz') as package:
        for name in ('package.json', 'LICENSE', 'build/three.core.js', 'build/three.module.js'):
            member = package.getmember('package/' + name)
            if not member.isfile():
                raise ValueError('Unexpected Three.js archive entry')
            output = target / name
            output.parent.mkdir(parents=True, exist_ok=True)
            with package.extractfile(member) as src, output.open('wb') as out:
                shutil.copyfileobj(src, out)


def build_whisper(vendor):
    src = vendor / 'whisper-src'
    build = vendor / 'whisper-build'
    if not src.exists():
        with tempfile.TemporaryDirectory(dir=vendor) as tmp:
            checkout = Path(tmp) / 'source'
            subprocess.run(['git', 'init', '-q', checkout], check=True)
            git = ['git', '-C', checkout]
            subprocess.run(git + ['fetch', '--depth=1', '--no-tags', WHISPER, WHISPER_COMMIT], check=True)
            subprocess.run(git + ['checkout', '--detach', WHISPER_COMMIT], check=True)
            checkout.rename(src)
    git = ['git', '-C', src]
    if (subprocess.check_output(git + ['rev-parse', 'HEAD'], text=True).strip() != WHISPER_COMMIT
            or subprocess.check_output(git + ['status', '--porcelain', '--ignored'])):
        raise ValueError('Expected a clean, pinned whisper.cpp checkout')
    subprocess.run(['cmake', '-S', src, '-B', build, '-DCMAKE_BUILD_TYPE=Release',
                    '-DBUILD_SHARED_LIBS=OFF', '-DGGML_METAL=OFF', '-DGGML_CUDA=OFF',
                    '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_EXAMPLES=ON',
                    '-DWHISPER_CURL=OFF', '-DFETCHCONTENT_FULLY_DISCONNECTED=ON'], check=True)
    subprocess.run(['cmake', '--build', build, '--config', 'Release', '--target',
                    'whisper-cli', '--parallel', '2'], check=True)
    if not os.access(build / 'bin/whisper-cli', os.X_OK):
        raise RuntimeError('Expected a single-configuration CMake build')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--speech', action='store_true', help='also build CPU Whisper and fetch its model')
    args = parser.parse_args()
    os.umask(0o077)
    models, vendor = ROOT / 'models', ROOT / 'vendor'
    models.mkdir(exist_ok=True)
    vendor.mkdir(exist_ok=True)
    download(gnm_url, models / 'gnm_openxr_head.npz', GNM_SHA)
    archive = vendor / 'three.tgz'
    download(THREE, archive, THREE_SHA, 'sha512')
    unpack_three(archive, vendor / 'three')
    subprocess.run([sys.executable, '-IB', ROOT / 'export_head.py'], check=True)
    if args.speech:
        download(f'{HF}/ggerganov/whisper.cpp/resolve/{BASE_REV}/{BASE_NAME}',
                 models / BASE_NAME, BASE_SHA)
        build_whisper(vendor)


if __name__ == '__main__':
    main()
