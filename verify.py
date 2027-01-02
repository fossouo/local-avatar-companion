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
    suites = ['test_bootstrap', 'test_local.Offline', 'test_local.Streaming', 'test_local.ProjectContext']
    if args.full:
        suites.append('test_local.Assets')
    tests = unittest.defaultTestLoader.loadTestsFromNames(suites)
    result = unittest.TextTestRunner().run(tests)
    cmd = ['node', '--experimental-vm-modules', 'test_ui.mjs']
    if args.full:
        cmd.append('--full')
    # Keep every named source-only UI regression in the default verification.
    # Each invocation uses the simulated DOM and media, not an actual model.
    scenarios = [
        (), ("--model-fixture",), ("--model-fixture", "--preferred"),
        ("--model-fixture", "--init-fail"),
        ("--model-fixture", "--preferred", "--init-fail"),
        ("--model-fixture", "--config-error"),
        ("--model-fixture", "--preferred", "--config-error"),
        ("--auto-cancel",), ("--model-fixture", "--auto-cancel"),
        ("--start-hint",), ("--notice-lang",), ("--slow-start",),
        ("--model-fixture", "--manual-transcript"), ("--body-timeout",),
        ("--model-fixture", "--enter-repeat"), ("--late-grant",),
        ("--recorder-ended",), ("--no-onstop",), ("--status-503",),
        ("--busy-hint",), ("--inactive-end",), ("--stream",), ("--stream-voice",), ("--project-context",),
    ]
    outcomes = [subprocess.run([*cmd, *scenario], timeout=20).returncode
                for scenario in scenarios]
    passed = result.wasSuccessful() and not result.skipped and all(rc == 0 for rc in outcomes)
    return 0 if passed else 1


if __name__ == '__main__':
    sys.exit(run())
