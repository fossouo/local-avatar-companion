"""Run real WKWebView text/voice streaming checks with synthetic loopback traffic and simulated audio."""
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
# Test-only replacement for synthesis. The real HTTP handler and WAV transport
# still run; neither say/ffmpeg nor a real audio output device is exercised.
TTS_FIXTURE = """import io, json, sys, time, wave
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import server
ROOT = Path(__file__).parent
RELEASES = ('stream-complete', 'stream-stop', 'stream-mute', 'stream-failure', 'tts-pending')
CHECKS = ('seen-tts-pending', 'done-tts-pending', 'done-stream-stop')
# Register only these fixture paths with the existing HTTP parser. All normal
# app routes still use the real handler, including its host/origin checks.
for name in RELEASES + CHECKS:
    server.STATIC['/_fixture/' + name] = ('unused', 'application/json')
Original = server.Handler
class TestHandler(Original):
    def do_GET(self):
        if self.path.startswith('/_fixture/'):
            name = self.path.removeprefix('/_fixture/')
            if name in RELEASES:
                (ROOT/name).touch()
                return self.reply(ok=True)
            if name in CHECKS:
                return self.reply(ok=(ROOT/name).exists())
        return super().do_GET()
server.Handler = TestHandler

def wait_marker(name):
    deadline = time.monotonic() + 5
    while not (ROOT/name).exists():
        if time.monotonic() > deadline:
            raise RuntimeError('Synthetic fixture barrier timeout: ' + name)
        time.sleep(0.01)

def synthesize(text, lang, preferred):
    with open(Path(__file__).parent / 'tts-log.jsonl', 'a', encoding='utf-8') as f:
        f.write(json.dumps({'text': text, 'lang': lang}) + '\\n')
    if text == 'Pending.':
        (ROOT/'seen-tts-pending').touch()
        wait_marker('tts-pending')
        (ROOT/'done-tts-pending').touch()
    if text == 'Failed.':
        raise server.Problem(503, 'Voice unavailable. Text is still available.')
    out = io.BytesIO()
    with wave.open(out, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        # Distinct PCM fixtures prove the exact piece order; no device plays them.
        identity = {'First sentence.': 1, 'Final sentence.': 2, 'Stop here.': 3, 'Pending.': 4}[text]
        w.writeframes(bytes([identity, 0]) * 800)
    return out.getvalue()
server.synthesize = synthesize
server.main()
"""
CARD = {'id': 'alpha-plan', 'title': 'Alpha plan', 'tags': ['alpha', 'roadmap'],
        'source': 'fixture v1', 'text': 'Synthetic milestone.'}
class Fixture(BaseHTTPRequestHandler):
    marker_root = None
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
        elif prompt in ('voice complete', 'voice stop', 'voice mute', 'voice failure'):
            first = {'voice complete': 'First sentence.', 'voice stop': 'Stop here.',
                     'voice mute': 'Pending.', 'voice failure': 'Failed.'}[prompt]
            event(first)
            # Explicit synchronization with the detached browser, not a race
            # against its throttled polling timers.
            key = prompt.split()[-1]
            deadline = time.monotonic() + 5
            while not (self.marker_root / ('stream-' + key)).exists():
                if time.monotonic() > deadline:
                    raise RuntimeError('Synthetic stream barrier timeout: ' + key)
                time.sleep(0.01)
            try:
                event(' Final sentence.')
                event(reason='stop')
                self.wfile.write(b'data: [DONE]\n\n')
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                if key == 'stop':
                    (self.marker_root/'done-stream-stop').touch()
            return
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
        (source/'fixture_entry.py').write_text(TTS_FIXTURE, encoding='utf-8')
        card_path = source/'project-context.json'
        card_path.write_text(json.dumps({'version': 1, 'cards': [CARD]}), encoding='utf-8')
        card_path.chmod(0o600)
        Fixture.marker_root = source
        with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as fixture:
            threading.Thread(target=fixture.serve_forever, daemon=True).start()
            env = {'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8',
                   'AVATAR_LLM_BASE_URL': f'http://127.0.0.1:{fixture.server_port}',
                   'AVATAR_LLM_MODEL': 'fixture'}
            with subprocess.Popen([sys.executable, '-IBu', str(source/'fixture_entry.py'), '--port', '0'],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  env=env, text=True, cwd=source) as app:
                try:
                    if not select.select([app.stdout], [], [], 10)[0]:
                        raise RuntimeError('Local test server startup timeout')
                    match = re.search(r'http://127\.0\.0\.1:(\d+)/', app.stdout.readline())
                    if not match:
                        raise RuntimeError('Expected an ephemeral loopback port')
                    subprocess.run([binary, match.group(1)], timeout=55, check=True,
                                   env={'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8'}, cwd=source)
                    prompts = [x[-1]['content'] for x in requests]
                    assert prompts[:6] == ['complete', 'truncated', 'interrupted', 'empty', 'reset', 'normal before']
                    assert json.loads(prompts[6]) == {'question': 'Alpha roadmap', 'reference_cards': [CARD]}
                    assert prompts[7:] == ['normal after', 'voice complete', 'voice stop', 'voice mute', 'voice failure'], 'unexpected model prompt'
                    for row in requests[1:4]:
                        assert row[1:-1] == [
                            {'role': 'user', 'content': 'complete'},
                            {'role': 'assistant', 'content': 'First second'}], 'incomplete context retained'
                    assert requests[4][1:-1] == [], 'context survived clear'
                    assert requests[6][1:-1] == [], 'ordinary context leaked into project message'
                    assert requests[7][1:-1] == [
                        {'role': 'user', 'content': 'reset'}, {'role': 'assistant', 'content': 'Reset'},
                        {'role': 'user', 'content': 'normal before'}, {'role': 'assistant', 'content': 'Before'}], 'project evidence leaked into normal history'
                    assert all(row[1:-1] == [] for row in requests[8:]), 'voice tests must start from cleared history'
                    tts = [json.loads(line) for line in (source/'tts-log.jsonl').read_text().splitlines()]
                    assert tts == [{'text': text, 'lang': 'en'} for text in
                                   ('First sentence.', 'Final sentence.', 'Stop here.', 'Pending.', 'Failed.')], tts
                    print('PASS: 12 loopback-only model requests, 5 synthetic TTS requests, native text/voice transport, no microphone or audio output.')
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
