"""Local Avatar Companion. Local UI, one bounded inference at a time, no conversation store."""
import argparse
import contextlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
from urllib.parse import urlsplit
import wave

ROOT = Path(__file__).resolve().parent
WHISPER_PATH = Path('vendor/whisper-build/bin/whisper-cli')
MODEL_PATH = Path('models/ggml-base-q5_1.bin')
WHISPER = ROOT / WHISPER_PATH
MODEL = ROOT / MODEL_PATH
FFMPEG = shutil.which('ffmpeg')
# Only these standard macOS say IDs are eligible, and only if installed.
STANDARD = {'en': ('Samantha', 'Karen', 'Moira', 'Tessa', 'Rishi'),
            'fr': ('Amélie', 'Audrey', 'Aurélie')}
DEFAULT = {'displayName': 'Local Avatar',
           'defaultLanguage': 'en', 'preferredAutoSend': False,
           'theme': {'accent': '#8ed4ff', 'background': '#101820'},
           'materials': {'skin': '#b2bec9', 'lips': '#89949f', 'irises': '#366480'},
           'voices': {'en': None, 'fr': None}}
AUDIO_TYPES = {'audio/webm': 'matroska', 'audio/mp4': 'mov', 'audio/wav': 'wav'}
STATIC = {'/': ('web/index.html', 'text/html; charset=utf-8'),
          '/style.css': ('web/style.css', 'text/css'),
          '/head.json': ('web/head.json', 'application/json'),
          '/head.bin': ('web/head.bin', 'application/octet-stream')}
for name in ('app.js', 'avatar.js'):
    STATIC['/'+name] = ('web/'+name, 'text/javascript')
for name in ('three.module.js', 'three.core.js'):
    STATIC['/'+name] = ('vendor/three/build/'+name, 'text/javascript')
POLICY = ("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
          "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
BUSY = threading.Lock()
TOKEN = secrets.token_hex(32)


class Problem(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError
    return fields


def settings(path):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return {}
    if not stat.S_ISREG(mode):
        raise ValueError

    def open_regular(name, flags):
        return os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)

    with open(path, 'rb', opener=open_regular) as src:
        if not stat.S_ISREG(os.fstat(src.fileno()).st_mode):
            raise ValueError
        raw = src.read(4097)
    if len(raw) > 4096:
        raise ValueError
    obj = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_fields)
    if not isinstance(obj, dict):
        raise ValueError
    return obj


def load_profile(path):
    # Fail closed on unknown fields. Only local presentation settings belong here.
    try:
        obj = settings(path)
        language = obj.get('defaultLanguage', DEFAULT['defaultLanguage'])
        auto = obj.get('preferredAutoSend', False)
        if obj.keys() - DEFAULT.keys() or language not in ('en', 'fr') or type(auto) is not bool:
            return DEFAULT
        name = obj.get('displayName', DEFAULT['displayName'])
        if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 40 or
                not all(c.isalnum() or c in " .-'’" for c in name)):
            return DEFAULT
        result = {'displayName': name.strip(), 'defaultLanguage': language, 'preferredAutoSend': auto}
        for section in ('theme', 'materials', 'voices'):
            fields = obj.get(section, {})
            if not isinstance(fields, dict) or fields.keys() - DEFAULT[section].keys():
                return DEFAULT
            result[section] = DEFAULT[section].copy()
            for key, value in fields.items():
                if section == 'voices':
                    if value in STANDARD[key]:
                        result[section][key] = value
                elif isinstance(value, str) and re.fullmatch('#[0-9a-fA-F]{6}', value):
                    result[section][key] = value
        return result
    except (OSError, ValueError, RecursionError):
        return DEFAULT


def public_config(profile):
    return {'displayName': profile['displayName'],
            'defaultLanguage': profile['defaultLanguage'],
            'preferredAutoSend': profile['preferredAutoSend'],
            'theme': {k: profile['theme'][k] for k in ('accent', 'background')},
            'materials': {k: profile['materials'][k] for k in ('skin', 'lips', 'irises')}}


def standard_voice(lang, preferred):
    # Resolve at playback time only. Never pass an arbitrary profile value to say.
    listing = run(['/usr/bin/say', '-v', '?'], b'', 3).decode()
    installed = set()
    for line in listing.splitlines():
        description = line.partition('#')[0].strip()
        # macOS localizes voice labels, e.g. Amélie (Français (Canada)) fr_CA.
        # Match only known allowlisted voice names and the final language tag.
        match = re.fullmatch(r'(.+?)\s+(' + lang + r'[_-][A-Z]{2})', description)
        if match:
            label = match.group(1).strip()
            for name in STANDARD[lang]:
                if label == name or (label.startswith(name + ' (') and label.endswith(')')):
                    installed.add(name)
    choices = [v for v in STANDARD[lang] if v in installed]
    if not choices:
        raise ValueError
    return preferred if preferred in choices else choices[0]


def clean(text, limit=600):
    if not isinstance(text, str) or not text.strip() or len(text) > limit:
        raise Problem(400, 'Enter 1–600 characters.')
    text.encode('utf-8')
    return text.strip()


def validate_backend(base='', model='', allowed=''):
    if not (base or model or allowed):
        return None
    try:
        if not re.fullmatch(r'https?://[0-9.]+(?::[0-9]{1,5})?(?:/v1)?/?', base):
            raise ValueError
        u = urlsplit(base)
        addr = ipaddress.IPv4Address(u.hostname)
        local = addr.is_loopback
        lan = any(addr in ipaddress.ip_network(n) for n in
                  ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'))
        if not ((local and not allowed) or (lan and str(addr) == allowed)):
            raise ValueError
        if u.port == 0 or not re.fullmatch(r'[A-Za-z0-9._:/-]{1,128}', model):
            raise ValueError
        return u, model, 'Loopback' if local else 'Private LAN'
    except (ValueError, TypeError):
        raise Problem(503, 'Invalid local model configuration.') from None


def load_runtime(path):
    try:
        obj = settings(path)
        if obj.keys() - {'modelBaseUrl', 'modelName', 'allowPrivateIp', 'speechDir'}:
            raise ValueError
        if any(not isinstance(v, str) or not v.isprintable() or v != v.strip()
               for v in obj.values()):
            raise ValueError
        directory = obj.get('speechDir', '')
        if directory and (not directory.startswith('/') or '//' in directory
                          or '..' in directory.split('/') or len(directory.encode()) > 1024):
            raise ValueError
        model = validate_backend(obj.get('modelBaseUrl', ''), obj.get('modelName', ''),
                                 obj.get('allowPrivateIp', ''))
        return model, Path(directory) if directory else ROOT
    except (OSError, ValueError, RecursionError, Problem):
        raise SystemExit('Invalid local runtime.json. Check the settings and restart.') from None


def backend(runtime=None):
    # Never merge a partial environment override with file-based model settings.
    base = os.getenv('AVATAR_LLM_BASE_URL', '')
    model = os.getenv('AVATAR_LLM_MODEL', '')
    allowed = os.getenv('AVATAR_LLM_ALLOW_IP', '')
    if base or model or allowed:
        return validate_backend(base, model, allowed)
    return runtime


def chat(text, lang, runtime=None):
    config = backend(runtime)
    if not config:
        if lang == 'fr':
            return "Démo hors ligne. Votre message — " + text[:160]
        return "Offline demo. Your message — " + text[:160]
    u, model, label = config
    headers = {'Content-Type': 'application/json'}
    key = os.getenv('AVATAR_LLM_KEY')
    if key:
        if not re.fullmatch(r'[!-~]{1,2048}', key):
            raise Problem(503, 'Invalid local model configuration.')
        headers['Authorization'] = 'Bearer ' + key
    body = json.dumps(dict(model=model, stream=False, max_tokens=140, messages=[
        dict(role='system', content='You are a local assistant without tools or memory. Reply briefly in '+lang+'.'),
        dict(role='user', content=text)]))
    cls = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
    conn = cls(u.hostname, u.port, timeout=10)
    try:
        conn.connect()
        with deadline(conn.sock, 12):
            conn.request('POST', '/v1/chat/completions', body, headers)
            with conn.getresponse() as res:
                if res.status != 200:
                    raise ValueError
                data = res.read(65537)
                if len(data) > 65536:
                    raise ValueError
                answer = json.loads(data)['choices'][0]['message']['content']
                if not isinstance(answer, str) or not answer.strip():
                    raise ValueError
                return clean(answer[:600])
    except (OSError, ValueError, KeyError, TypeError, IndexError, RecursionError,
            http.client.HTTPException, Problem):
        raise Problem(502, label+' model unavailable. No fallback sent.') from None
    finally:
        conn.close()


def stt_ready(whisper=WHISPER, model=MODEL):
    return bool(FFMPEG and whisper.is_file() and os.access(whisper, os.X_OK) and model.is_file())


def run(argv, data, seconds):
    # No shell, API keys, proxy settings or model configuration passed to children.
    proc = subprocess.run(argv, input=data, capture_output=True, timeout=seconds,
                          check=True, env={'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8'})
    return proc.stdout


def audible(samples):
    # Require 60 ms above about -50 dBFS, even in a long recording with pauses.
    # Measure AC energy in 20 ms frames so a DC offset cannot pass the gate.
    active = 0
    for offset in range(0, len(samples)-639, 640):
        values = struct.unpack_from('<320h', samples, offset)
        energy = sum(x*x for x in values) - sum(values)**2 / len(values)
        if energy >= len(values) * 100**2:
            active += 1
            if active == 3:
                return True
    return False


def pcm(data, fmt, seconds, *, check_level=False):
    samples = run([FFMPEG, '-nostdin', '-loglevel', 'error', '-threads', '1',
                   '-protocol_whitelist', 'pipe', '-f', fmt, '-i', 'pipe:0',
                   '-map', '0:a:0', '-t', str(seconds), '-ac', '1', '-ar', '16000',
                   '-f', 's16le', 'pipe:1'], data, 5)
    if len(samples) < 3200:
        raise ValueError
    if check_level and not audible(samples):
        raise Problem(422, 'Audio too quiet. Move closer and try again.')
    output = io.BytesIO()
    with wave.open(output, 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', ''))
        wav.writeframes(samples)
    return output.getvalue()


def transcribe(data, fmt, lang, whisper=WHISPER, model=MODEL):
    if not stt_ready(whisper, model):
        raise Problem(503, 'Local recognition unavailable. Type instead.')
    try:
        audio = pcm(data, fmt, 16, check_level=True)
        raw = run([str(whisper), '-m', str(model), '-t', '2', '-ng', '-np',
                   '-nt', '-l', lang, '-f', '-', '-otxt', '-of', '-'], audio, 20)
        result = raw.decode().strip()
        if result and result not in ('[BLANK_AUDIO]', '(silence)'):
            return result[:600]
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    raise Problem(422, 'Could not recognize speech. Try again or type.')


def synthesize(text, lang, preferred):
    # stdin keeps leading dashes out of argv. Disable embedded Apple speech commands.
    sentence = re.split(r'(?<=[.!?…])|[\r\n]', text.strip(), maxsplit=1)[0]
    safe = re.sub(r'[\[\]\x00-\x1f\x7f]', ' ', sentence[:160]).strip()
    if not FFMPEG or not safe:
        raise Problem(503, 'Voice unavailable. Text is still available.')
    try:
        voice = standard_voice(lang, preferred)
        # A signed application bundle must stay read-only.
        with tempfile.TemporaryDirectory(prefix='.speech-') as tmp:
            out = Path(tmp) / 'speech.aiff'
            run(['/usr/bin/say', '-v', voice, '-o', str(out)],
                (safe+'\n').encode(), 12)
            if out.stat().st_size > 8_000_000:
                raise ValueError
            return pcm(out.read_bytes(), 'aiff', 30)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise Problem(503, 'Voice unavailable. Text is still available.') from None


@contextlib.contextmanager
def deadline(sock, seconds):
    def expire():
        with contextlib.suppress(OSError):
            sock.shutdown(socket.SHUT_RDWR)
    timer = threading.Timer(seconds, expire)
    timer.daemon = True
    timer.start()
    try:
        yield
    finally:
        timer.cancel()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_data(self, code, body, mime='application/json'):
        self.send_response(code)
        for k, v in {
            'Content-Type': mime, 'Content-Length': str(len(body)), 'Cache-Control': 'no-store',
            'Content-Security-Policy': POLICY, 'X-Content-Type-Options': 'nosniff',
            'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer',
            'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
            'Connection': 'close'
        }.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def reply(self, status=200, **values):
        self.send_data(status, json.dumps(values).encode())

    def parse_request(self):
        if not super().parse_request():
            return False
        self.close_connection = True
        host = '127.0.0.1:'+str(self.server.server_port)
        origins = self.headers.get_all('Origin', [])
        if (self.headers.get_all('Host') != [host] or
            ((origins or self.command == 'POST') and origins != ['http://'+host]) or
            self.headers.get('Sec-Fetch-Site', 'none') not in ('none', 'same-origin')):
            self.reply(403, error='Local requests only.')
            return False
        if self.command not in ('GET','POST'):
            self.reply(405, error='Method not allowed.')
            return False
        if self.requestline.split()[1] != self.path or self.path not in (*STATIC, '/public-config', '/status', '/chat', '/tts', '/stt'):
            self.reply(404, error='Unknown route.')
            return False
        if (self.path in ('/chat', '/tts', '/stt')) != (self.command == 'POST'):
            self.reply(405, error='Method not allowed.')
            return False
        return True

    def do_GET(self):
        if self.path == '/public-config':
            self.reply(**public_config(self.server.profile))
            return
        if self.path == '/status':
            try:
                cfg = backend(self.server.runtime_model)
                mode = cfg[2] if cfg else 'Offline demo'
            except Problem:
                mode = 'Configuration error'
            self.reply(mode=mode, token=TOKEN, stt=stt_ready(*self.server.speech))
            return
        path, mime = STATIC[self.path]
        try:
            body = (ROOT / path).read_bytes()
        except OSError:
            self.reply(404, error='Local asset unavailable.')
            return
        self.send_data(200, body, mime)

    def do_POST(self):
        try:
            if self.headers.get_all('X-Avatar-Token') != [TOKEN]:
                raise Problem(403, 'Reload this window to reconnect.')
            lengths = self.headers.get_all('Content-Length', [])
            if ('Transfer-Encoding' in self.headers or len(lengths) != 1
                    or not re.fullmatch('[0-9]{1,10}', lengths[0])):
                raise Problem(400, 'Invalid length.')
            size = int(lengths[0])
            speech = self.path == '/stt'
            if size > (2_000_000 if speech else 8192):
                raise Problem(413, 'Input too large.')
            mime = self.headers.get_content_type()
            if mime not in (AUDIO_TYPES if speech else {'application/json'}):
                raise Problem(415, 'Unsupported format.')
            lang = self.headers.get('X-Language')
            if lang not in STANDARD:
                raise Problem(400, 'Unsupported language.')
            data = self.rfile.read(size)
            if len(data) != size:
                raise ValueError
            with job():
                if speech:
                    self.reply(text=transcribe(data, AUDIO_TYPES[mime], lang, *self.server.speech))
                else:
                    doc = json.loads(data.decode())
                    if not isinstance(doc, dict):
                        raise ValueError
                    text = clean(doc.get('text'))
                    if self.path == '/tts':
                        self.send_data(200, synthesize(text, lang, self.server.profile['voices'][lang]), 'audio/wav')
                    else:
                        self.reply(text=chat(text, lang, self.server.runtime_model))
        except Problem as e:
            self.reply(e.status, error=e.message)
        except (ValueError, RecursionError):
            self.reply(400, error='Invalid input.')


@contextlib.contextmanager
def job():
    if not BUSY.acquire(False):
        raise Problem(429, 'Local engine busy. Try again shortly.')
    try:
        yield
    finally:
        BUSY.release()


class LocalServer(ThreadingHTTPServer):
    slots = threading.BoundedSemaphore(10)
    daemon_threads = False

    def process_request(self, request, client_address):
        if not self.slots.acquire(False):
            self.close_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            request.settimeout(6)
            with deadline(request, 34):
                super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, *args):
        pass  # Never log request bodies, response text or credentials.


def watch_parent(server):
    # Only the app holds the write end. EOF also covers an unexpected app exit.
    sys.stdin.buffer.read(1)
    server.shutdown()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--no-profile', action='store_true')
    parser.add_argument('--native', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--check-bundle', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--port', type=int, default=8765)
    args = parser.parse_args()
    if args.check_bundle:
        if backend() is not None or chat('test', 'en') != 'Offline demo. Your message — test':
            raise SystemExit('Expected offline mode.')
        for route in ('/', '/style.css', '/app.js', '/avatar.js'):
            if not (ROOT / STATIC[route][0]).read_bytes():
                raise SystemExit('Empty interface file.')
        return
    if not args.native:
        signal.signal(signal.SIGTERM, signal.default_int_handler)
    folder = (Path.home() / 'Library/Application Support/Local Avatar Companion'
              if args.native else ROOT)
    runtime_model, speech = (None, ROOT) if args.no_profile else load_runtime(folder / 'runtime.json')
    speech = Path(os.getenv('AVATAR_SPEECH_DIR') or speech)
    try:
        with LocalServer(('127.0.0.1', 0 if args.native else args.port), Handler) as server:
            server.runtime_model = runtime_model
            server.speech = (speech / WHISPER_PATH, speech / MODEL_PATH)
            server.profile = DEFAULT if args.no_profile else load_profile(folder / 'profile.json')
            if args.native:
                threading.Thread(target=watch_parent, args=(server,), daemon=True).start()
                print(server.server_port, flush=True)
                server.serve_forever(poll_interval=0.1)
            else:
                print(f'Local Avatar Companion   http://127.0.0.1:{server.server_port}/   Ctrl+C to stop', flush=True)
                server.serve_forever()
    except KeyboardInterrupt:
        pass
    except OSError as error:
        raise SystemExit(f'Could not start loopback server ({error.strerror}). Check local permissions or try --port 0.') from None


if __name__ == '__main__':
    main()
