"""Run real WKWebView text/streaming checks with exclusively synthetic loopback traffic."""
import json
import subprocess
import threading
import time
import select
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

root = Path(__file__).resolve().parents[1]
requests = []
class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_POST(self):
        assert self.path == '/v1/chat/completions'
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert self.headers.get('Authorization') is None
        assert payload['model'] == 'fixture' and payload['stream'] is True
        messages = payload['messages']
        requests.append(messages)
        prompt = messages[-1]['content']
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Connection', 'close')
        self.end_headers()
        def event(content=None, reason=None):
            data = {'choices': [{'delta': {'content': content} if content is not None else {}, 'finish_reason': reason}]}
            self.wfile.write(b'data: ' + json.dumps(data).encode() + b'\n\n')
            self.wfile.flush()
        if prompt == 'complete':
            event('First')
            time.sleep(2.0)
            event(' second')
            event(reason='stop')
        elif prompt == 'truncated':
            event('Truncated')
            event(reason='length')
        elif prompt == 'interrupted':
            event('Partial')
            return
        elif prompt == 'empty':
            event(reason='stop')
        elif prompt == 'reset':
            event('Reset')
            event(reason='stop')
        else:
            raise AssertionError('unexpected fixture prompt')
        self.wfile.write(b'data: [DONE]\n\n')
        self.wfile.flush()

def run(binary):
    with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as fixture:
        threading.Thread(target=fixture.serve_forever, daemon=True).start()
        env = {'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8',
               'AVATAR_LLM_BASE_URL': f'http://127.0.0.1:{fixture.server_port}',
               'AVATAR_LLM_MODEL': 'fixture'}
        # --no-profile guarantees no user profile, speech path or model settings are read.
        with subprocess.Popen([sys.executable, '-IB', str(root/'server.py'), '--native', '--no-profile'],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env=env, text=True, cwd=root) as app:
            try:
                if not select.select([app.stdout], [], [], 10)[0]:
                    raise RuntimeError('Local test server startup timeout')
                port = int(app.stdout.readline())
                subprocess.run([binary, str(port)], timeout=35, check=True,
                               env={'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8'}, cwd=root)
                assert [x[-1]['content'] for x in requests] == [
                    'complete', 'truncated', 'interrupted', 'empty', 'reset']
                for row in requests[1:4]:
                    assert row[1:-1] == [
                        {'role': 'user', 'content': 'complete'},
                        {'role': 'assistant', 'content': 'First second'}], 'incomplete context retained'
                assert requests[-1][1:-1] == [], 'context survived clear'
                print('PASS: 5 loopback-only model requests, completed-only context, clear reset, no microphone or voice.')
            finally:
                app.stdin.close()
                try:
                    app.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    app.terminate()
                    try:
                        app.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        app.kill()
                        app.wait()
                fixture.shutdown()


if __name__ == '__main__':
    if sys.platform != 'darwin':
        raise SystemExit('Requires macOS with Xcode / Swift 6 and an active desktop session.')
    if not __debug__:
        raise SystemExit('Run tests without Python optimization.')
    with tempfile.TemporaryDirectory(prefix='avatar-webkit-test-') as temp:
        dest = Path(temp)
        binary = dest/'webkit'
        subprocess.run(['/usr/bin/xcrun', '--sdk', 'macosx', 'swiftc', '-swift-version', '6',
                        '-module-cache-path', dest/'ModuleCache', root/'macos/test_webkit.swift',
                        '-o', binary], timeout=120, check=True, cwd=root)
        run(binary)
