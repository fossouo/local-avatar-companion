"""Run real WKWebView text/streaming checks with exclusively synthetic loopback traffic."""
import json
import subprocess
import threading
import time
import select
import re
import shutil
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

root = Path(__file__).resolve().parents[1]
requests = []
CARD = {'id': 'alpha-plan', 'title': 'Alpha plan', 'tags': ['alpha', 'roadmap'],
        'source': 'fixture v1', 'text': 'Synthetic milestone.'}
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
        if prompt.startswith('{'):
            assert json.loads(prompt) == {'question': 'Alpha roadmap', 'reference_cards': [CARD]}
            prompt = 'contextual'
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
        elif prompt in ('normal before', 'contextual', 'normal after'):
            event({'normal before':'Before', 'contextual':'Context', 'normal after':'After'}[prompt])
            event(reason='stop')
        else:
            raise AssertionError('unexpected fixture prompt')
        self.wfile.write(b'data: [DONE]\n\n')
        self.wfile.flush()

def run(binary):
    # Stage only tracked runtime source and a synthetic card file; no user configuration,
    # installed app, local model assets or repository-private files are read.
    with tempfile.TemporaryDirectory(prefix='avatar-context-fixture-') as staged:
        source = Path(staged)
        (source/'web').mkdir()
        for name in ('server.py', 'web/index.html', 'web/app.js', 'web/style.css', 'web/avatar.js'):
            shutil.copyfile(root/name, source/name)
        card_path = source/'project-context.json'
        card_path.write_text(json.dumps({'version': 1, 'cards': [CARD]}), encoding='utf-8')
        card_path.chmod(0o600)
        with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as fixture:
            threading.Thread(target=fixture.serve_forever, daemon=True).start()
            env = {'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8',
                   'AVATAR_LLM_BASE_URL': f'http://127.0.0.1:{fixture.server_port}',
                   'AVATAR_LLM_MODEL': 'fixture'}
            with subprocess.Popen([sys.executable, '-IBu', str(source/'server.py'), '--port', '0'],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  env=env, text=True, cwd=source) as app:
                try:
                    if not select.select([app.stdout], [], [], 10)[0]:
                        raise RuntimeError('Local test server startup timeout')
                    match = re.search(r'http://127\.0\.0\.1:(\d+)/', app.stdout.readline())
                    if not match:
                        raise RuntimeError('Expected an ephemeral loopback port')
                    subprocess.run([binary, match.group(1)], timeout=40, check=True,
                                   env={'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8'}, cwd=source)
                    prompts = [x[-1]['content'] for x in requests]
                    assert prompts[:6] == ['complete', 'truncated', 'interrupted', 'empty', 'reset', 'normal before']
                    assert json.loads(prompts[6]) == {'question': 'Alpha roadmap', 'reference_cards': [CARD]}
                    assert prompts[7:] == ['normal after'], 'unmatched context must not reach model'
                    for row in requests[1:4]:
                        assert row[1:-1] == [
                            {'role': 'user', 'content': 'complete'},
                            {'role': 'assistant', 'content': 'First second'}], 'incomplete context retained'
                    assert requests[4][1:-1] == [], 'context survived clear'
                    assert requests[6][1:-1] == [], 'ordinary context leaked into project message'
                    assert requests[7][1:-1] == [
                        {'role': 'user', 'content': 'reset'}, {'role': 'assistant', 'content': 'Reset'},
                        {'role': 'user', 'content': 'normal before'}, {'role': 'assistant', 'content': 'Before'}], 'project evidence leaked into normal history'
                    print('PASS: 8 loopback-only model requests, streaming and notices, isolated opt-in project context, no microphone or voice.')
                finally:
                    app.stdin.close()
                    app.terminate()
                    try:
                        app.wait(timeout=10)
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
