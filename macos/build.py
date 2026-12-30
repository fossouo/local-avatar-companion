"""Build a local, ad-hoc signed macOS app without network access."""
import argparse
import os
from pathlib import Path
import platform
import plistlib
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'
APP = DIST / 'Local Avatar Companion.app'
RUNTIME = ('server.py', 'web/index.html', 'web/style.css', 'web/app.js', 'web/avatar.js')


def copy(name, destination):
    source = ROOT / name
    if source.resolve() != source or not source.is_file():
        raise SystemExit(f'Expected regular source file: {name}')
    shutil.copyfile(source, destination)


def portrait(resources):
    # Rebuild from the pinned inputs, never from arbitrary JS or a custom mesh.
    sys.path.insert(0, str(ROOT))
    import bootstrap
    archive = ROOT / 'vendor/three.tgz'
    if not archive.is_file() or not (ROOT / 'models/gnm_openxr_head.npz').is_file():
        raise SystemExit('Run the manual portrait bootstrap first.')
    bootstrap.verify(archive, bootstrap.THREE_SHA, 'sha512')
    bootstrap.unpack_three(archive, resources / 'vendor/three')
    import export_head
    export_head.export(resources / 'web')


def build():
    parser = argparse.ArgumentParser()
    parser.add_argument('--portrait', action='store_true', help='include verified local 3D assets')
    args = parser.parse_args()
    os.umask(0o077)
    if DIST.is_symlink() or APP.is_symlink():
        raise SystemExit('Expected a local build directory, not a symlink.')
    DIST.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DIST) as temp:
        app = Path(temp) / APP.name
        contents = app / 'Contents'
        resources = contents / 'Resources'
        (resources / 'web').mkdir(parents=True)
        (contents / 'MacOS').mkdir()
        copy('macos/Info.plist', contents / 'Info.plist')
        for name in RUNTIME:
            copy(name, resources / name)
        if args.portrait:
            portrait(resources)

        info = plistlib.loads((contents / 'Info.plist').read_bytes())
        if (info['CFBundlePackageType'] != 'APPL' or info['CFBundleExecutable'] != 'LocalAvatar'
                or not info['NSMicrophoneUsageDescription'] or 'NSCameraUsageDescription' in info):
            raise SystemExit('Unexpected bundle metadata.')
        target = platform.machine() + '-apple-macosx' + info['LSMinimumSystemVersion']
        subprocess.run(['/usr/bin/xcrun', '--sdk', 'macosx', 'swiftc', '-swift-version', '6',
                        '-O', '-target', target, '-module-cache-path', DIST / 'ModuleCache',
                        'macos/main.swift', '-o', contents / 'MacOS/LocalAvatar'], cwd=ROOT, check=True)
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', app], check=True)
        subprocess.run(['/usr/bin/codesign', '--verify', '--strict', app], check=True)

        # Replace just this build product after compilation and verification succeed.
        previous = Path(temp) / 'previous.app'
        if APP.exists():
            if not (APP / 'Contents/MacOS/LocalAvatar').is_file():
                raise SystemExit('Unexpected existing output. Move it aside before building.')
            APP.rename(previous)
        try:
            app.rename(APP)
        except OSError:
            if previous.exists():
                previous.rename(APP)
            raise
    print(APP.relative_to(ROOT))


if __name__ == '__main__':
    build()
