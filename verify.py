"""Socket-free diagnostics. The default checks require no downloaded assets."""
import argparse
import os
import subprocess
import sys
import unittest


def restrict_tests(full):
    import server
    allowed = {'node'}
    if full:
        allowed.update((server.FFMPEG, str(server.WHISPER)))

    def check(event, args):
        if event in ('socket.bind', 'socket.connect', 'socket.getaddrinfo', 'socket.sendto'):
            raise RuntimeError('Network calls are disabled during self-test')
        if event == 'subprocess.Popen' and args[0] not in allowed:
            raise RuntimeError('Unexpected external command in self-test')

    sys.addaudithook(check)


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument('--full', action='store_true', help='require local models, Three.js and speech tools')
    args = parser.parse_args()
    # Do not inherit model/endpoint settings in tests or their children.
    path = os.environ.get('PATH', os.defpath)
    os.environ.clear()
    os.environ['PATH'] = path
    restrict_tests(args.full)
    suites = ['test_bootstrap', 'test_local.Offline']
    if args.full:
        suites.append('test_local.Assets')
    tests = unittest.defaultTestLoader.loadTestsFromNames(suites)
    result = unittest.TextTestRunner().run(tests)
    cmd = ['node', '--experimental-vm-modules', 'test_ui.mjs']
    if args.full:
        cmd.append('--full')
    demo = subprocess.run(cmd, timeout=20)
    model = subprocess.run([*cmd, '--model-fixture'], timeout=20)
    preferred = subprocess.run([*cmd, '--model-fixture', '--preferred'], timeout=20)
    passed = (result.wasSuccessful() and not result.skipped
              and demo.returncode == model.returncode == preferred.returncode == 0)
    return 0 if passed else 1


if __name__ == '__main__':
    sys.exit(run())
