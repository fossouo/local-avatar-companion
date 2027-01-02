"""Offline byte-level handler tests. No network listener or speech device."""
import hashlib
from http import client
import io
import json
import os
import struct
import subprocess
import tarfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import wave
import server as s
import tempfile


class Socket:
    def __init__(self, data):
        self.data = data
        self.out = bytearray()

    def makefile(self, *args):
        return io.BytesIO(self.data)

    def sendall(self, value):
        self.out.extend(value)


def request(path, body=None, method=None, host='127.0.0.1:8765', origin='http://127.0.0.1:8765',
            token=s.TOKEN, mime='application/json', extra='', lang='en', profile=s.DEFAULT, runtime=None, context_path=None):
    method = method or ('GET' if body is None else 'POST')
    body = body or b''
    raw = (f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n'
           f'Content-Length: {len(body)}\r\nContent-Type: {mime}\r\nX-Language: {lang}\r\n'
           f'X-Avatar-Token: {token}\r\n{extra}\r\n').encode()+body
    sock=Socket(raw)
    s.Handler(sock, ('127.0.0.1',12345), SimpleNamespace(
        server_port=8765, profile=profile, runtime_model=runtime, context_path=context_path, speech=(s.WHISPER,s.MODEL)))
    response=client.HTTPResponse(Socket(bytes(sock.out)))
    response.begin()
    assert not response.getheader('Access-Control-Allow-Origin')
    assert response.getheader('Cache-Control') == 'no-store'
    assert "connect-src 'self'" in response.getheader('Content-Security-Policy')
    assert 'camera=()' in response.getheader('Permissions-Policy')
    return response.status,response.read()


class Fixture(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, AVATAR_LLM_MODEL='', AVATAR_LLM_BASE_URL='',
                         AVATAR_LLM_ALLOW_IP='', AVATAR_LLM_KEY='', AVATAR_SPEECH_DIR='')
        env.start()
        self.addCleanup(env.stop)

class Offline(Fixture):
    def test_native_lifecycle(self):
        home = s.Path('/fixture')
        for flags in [[], ['--no-profile']]:
            with patch.object(s, 'LocalServer') as listener, \
                    patch.object(s.Path, 'home', return_value=home), \
                    patch.object(s, 'load_runtime', return_value=(None, s.ROOT)) as runtime, \
                    patch.object(s, 'load_profile', return_value=s.DEFAULT) as read, \
                    patch('sys.argv', ['server.py', '--native', '--port', '9999', *flags]), \
                    patch('sys.stdin', SimpleNamespace(buffer=io.BytesIO())), \
                    patch('sys.stdout', new_callable=io.StringIO) as pipe:
                server = listener.return_value.__enter__.return_value
                server.server_port = 51432
                shutdown = s.threading.Event()
                server.shutdown.side_effect = shutdown.set
                s.main()
                listener.assert_called_once_with(('127.0.0.1', 0), s.Handler)
                self.assertEqual(pipe.getvalue(), '51432\n')
                self.assertTrue(shutdown.wait(2), 'parent pipe EOF must stop the listener')
                if flags:
                    read.assert_not_called()
                    runtime.assert_not_called()
                else:
                    runtime.assert_called_once_with(home / 'Library/Application Support/Local Avatar Companion/runtime.json')
                    read.assert_called_once_with(home / 'Library/Application Support/Local Avatar Companion/profile.json')

    def test_native_runtime(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(s, 'LocalServer') as listener, \
                patch.object(s.Path, 'home', return_value=s.Path(tmp)), \
                patch('sys.argv', ['server.py', '--native']), patch.object(s, 'watch_parent'), \
                patch('sys.stdout', new_callable=io.StringIO) as pipe:
            folder = s.Path(tmp) / 'Library/Application Support/Local Avatar Companion'
            folder.mkdir(parents=True)
            directory = folder / 'Speech tools'
            settings = dict(modelBaseUrl='https://127.0.0.1:1234/v1/', modelName='fixture',
                            speechDir=str(directory))
            path = folder / 'runtime.json'
            path.write_text(json.dumps(settings))
            original = path.stat().st_mode
            (folder/'profile.json').write_text('{"defaultLanguage":"fr","preferredAutoSend":true}')
            server = listener.return_value.__enter__.return_value
            server.server_port = 51324
            s.main()
            self.assertEqual(pipe.getvalue(), '51324\n')
            self.assertEqual(path.stat().st_mode, original)
            self.assertEqual(server.profile['defaultLanguage'], 'fr')
            self.assertTrue(server.profile['preferredAutoSend'])
            self.assertEqual(server.speech, (directory/'vendor/whisper-build/bin/whisper-cli',
                                             directory/'models/ggml-base-q5_1.bin'))
            model = server.runtime_model
            self.assertEqual(model[0].port, 1234)
            self.assertEqual(model[1:], ('fixture', 'Loopback'))
            for route in ('/status','/public-config'):
                code, body = request(route, profile=server.profile, runtime=model)
                self.assertEqual(code, 200)
                for value in settings.values():
                    self.assertNotIn(value.encode(), body)
            self.assertEqual(json.loads(request('/status', runtime=model)[1])['mode'], 'Loopback')
            with patch.dict(os.environ, AVATAR_LLM_MODEL='incomplete'):
                self.assertEqual(json.loads(request('/status', runtime=model)[1])['mode'], 'Configuration error')
            with patch.dict(os.environ, AVATAR_LLM_MODEL='override', AVATAR_LLM_BASE_URL='http://127.0.0.1'):
                self.assertEqual(s.backend(model)[1], 'override')
            path.write_text('{"key":"rejected"}')
            listener.reset_mock()
            with self.assertRaises(SystemExit):
                s.main()
            listener.assert_not_called()

    def test_runtime_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = s.Path(tmp) / 'runtime.json'
            self.assertEqual(s.load_runtime(path), (None, s.ROOT))
            path.write_bytes((s.ROOT/'runtime.example.json').read_bytes())
            self.assertEqual(s.load_runtime(path), (None, s.ROOT))
            path.write_text(json.dumps({'speechDir':tmp}))
            self.assertEqual(s.load_runtime(path), (None, s.Path(tmp)))
            base = 'http://127.0.0.1'
            lan = str(s.ipaddress.IPv4Network('10.0.0.0/8')[1])
            model = dict(modelBaseUrl='https://'+lan,modelName='mock',allowPrivateIp=lan)
            path.write_text(json.dumps(model))
            self.assertEqual(s.load_runtime(path)[0][2], 'Private LAN')
            invalid = [dict(model, allowPrivateIp=''), dict(model,allowPrivateIp='127.0.0.1'),
                       dict(model,modelBaseUrl=base), dict(model,allowPrivateIp=True),
                       {'modelBaseUrl':base}, {'modelName':'mock'}, {'allowPrivateIp':lan},
                       {'key':'fixture'}, {'AVATAR_LLM_KEY':'fixture'}, {'modelName':[]},
                       {'modelBaseUrl':False}, {'speechDir':None}, {'speechDir':{}},
                       dict(model,modelName='x'*129), dict(model,modelName='two words')]
            invalid.extend({'speechDir':v} for v in ['relative','~/dir','//host/path','/a/../b',
                                                      '/bad\x00','/bad\n','file:///dir','/'+1024*'x'])
            invalid.extend(dict(modelBaseUrl=v,modelName='mock') for v in [
                'https://example.invalid','https://192.0.2.1','ftp://127.0.0.1','http://name@127.0.0.1',
                base+':0',base+':65536',base+'?',base+'#',base+'/other',base+'\n'])
            for raw in ['null','[]','{','{}'+' '*4095,'{"modelName":"","modelName":""}',
                        *map(json.dumps,invalid)]:
                path.write_text(raw)
                with self.subTest(raw=raw[:90]), self.assertRaises(SystemExit) as error:
                    s.load_runtime(path)
                self.assertEqual(str(error.exception), 'Invalid local runtime.json. Check the settings and restart.')
            path.write_text('{}')
            link = path.with_name('link')
            link.symlink_to(path)
            for item in (link,path.parent):
                with self.assertRaises(SystemExit):
                    s.load_runtime(item)

    def test_main(self):
        with patch.object(s, 'LocalServer') as listener, patch.object(s.signal, 'signal'), \
                patch('sys.argv', ['server.py', '--port', '0', '--no-profile']), \
                patch('builtins.print'), patch.object(s, 'load_profile') as read:
            s.main()
            listener.assert_called_once_with(('127.0.0.1', 0), s.Handler)
            instance = listener.return_value.__enter__.return_value
            self.assertEqual(instance.profile, s.DEFAULT)
            instance.serve_forever.assert_called_once()
            read.assert_not_called()

    def test_public_defaults(self):
        for path in ('/', '/style.css', '/app.js', '/avatar.js'):
            self.assertEqual(request(path)[0], 200)
        self.assertEqual(json.loads((s.ROOT/'profile.example.json').read_text()), s.DEFAULT)
        self.assertEqual(request('/public-config', origin='null')[0], 403)
        self.assertEqual(request('/public-config', b'{}')[0], 405)
        with patch.dict(os.environ, AVATAR_LLM_KEY='fixture', AVATAR_LLM_MODEL='fixture'):
            self.assertEqual(json.loads(request('/public-config')[1]), {
                'displayName': s.DEFAULT['displayName'], 'materials': s.DEFAULT['materials'],
                'theme': s.DEFAULT['theme'], 'defaultLanguage':'en', 'preferredAutoSend':False})

    def test_profile(self):
        with tempfile.TemporaryDirectory(dir=s.ROOT) as folder:
            path = s.Path(folder) / 'fixture'
            self.assertEqual(s.load_profile(path), s.DEFAULT)
            for raw in ('[', 'null', '[]', ' ' * 4097, '{"displayName":"<b>"}',
                        '{"theme":[]}', '{"displayName":"Test","endpoint":"fixture"}',
                        '{"theme":{"key":"fixture"}}', '{"defaultLanguage":"auto","displayName":"Bad"}',
                        '{"preferredAutoSend":1,"displayName":"Bad"}', '{"preferredAutoSend":"true","displayName":"Bad"}', '{"voices":{"de":"x"}}'):
                path.write_text(raw)
                self.assertEqual(s.load_profile(path), s.DEFAULT)
            path.write_text(json.dumps({'displayName':'  Test Avatar ', 'defaultLanguage':'fr', 'preferredAutoSend':True,
                'theme':{'accent':'#abcdEF', 'background':'url(bad)'},
                'materials':{'skin':'#121212','irises':[]},
                'voices':{'fr':'Samantha', 'en':'Karen'}}))
            profile = s.load_profile(path)
            self.assertEqual(profile['voices'], {'en':'Karen','fr':None})
            profile['theme']['extra'] = 'fixture'
            profile['materials']['extra'] = 'fixture'
            profile['token'] = 'fixture'
            self.assertEqual(json.loads(request('/public-config', profile=profile)[1]), {
                'displayName':'Test Avatar', 'defaultLanguage':'fr', 'preferredAutoSend':True,
                'theme':{**s.DEFAULT['theme'],'accent':'#abcdEF'},
                'materials':{**s.DEFAULT['materials'],'skin':'#121212'}})

    def test_installed_voices(self):
        listing = b'Unknown en_US # sample\nKaren en_AU # sample\nSamantha en_US # sample'
        with patch.object(s, 'run', return_value=listing):
            self.assertEqual(s.standard_voice('en', 'Karen'), 'Karen')
            for invalid in ('Unknown', 'Moira', '-v', None):
                self.assertEqual(s.standard_voice('en', invalid), 'Samantha')
            self.assertEqual(request('/tts', b'{"text":"hello"}', lang='fr')[0], 503)

    def test_localized_voice_listing(self):
        listing = 'Amélie (Français (Canada)) fr_CA # Bonjour\nSamantha (Anglais (É.-U.)) en_US # Hello\nAméliex fr_FR # fake\nUnknown fr_FR # fake'.encode()
        with patch.object(s, 'run', return_value=listing):
            self.assertEqual(s.standard_voice('fr', 'Amélie'), 'Amélie')
            self.assertEqual(s.standard_voice('en', 'Samantha'), 'Samantha')

    def test_methods_and_paths(self):
        for path in ['/../server.py','/%2e%2e/models/x','//status','/head.bin?x','/web/app.js',
                     '/runtime.json','/runtime.example.json','/models/gnm_openxr_head.npz','/profile.json','/profile.example.json','/bootstrap.py','/start.sh','/.env']:
            self.assertEqual(request(path)[0],404,path)
        for method,path in [('POST','/'),('GET','/tts'),('OPTIONS','/chat'),('DELETE','/status'),('GET','/stt')]:
            self.assertEqual(request(path,method=method)[0],405)

    def test_origin_host_token(self):
        for args in [dict(origin='null'),dict(host='localhost:8765'),dict(token='x'),
                     dict(extra='Host: x\r\n'),dict(origin=''),dict(extra='Sec-Fetch-Site: cross-site\r\n')]:
            self.assertEqual(request('/chat',b'{}',**args)[0],403)
        self.assertEqual(request('/status',origin='http://example.invalid')[0],403)
        self.assertEqual(request('/chat', b'{}', extra='X-Avatar-Token: x\r\n')[0],403)
        self.assertEqual(request('/chat', b'{}', extra='Origin: null\r\n')[0],403)

    def test_size_and_type(self):
        for body in [b'{}',b'[]',b'{"text":2}',b'{"text":""}',b'invalid',json.dumps({'text':'a'*601}).encode()]:
            self.assertEqual(request('/chat',body)[0],400)
        for extra in ['Content-Length: 1\r\n','Transfer-Encoding: chunked\r\n']:
            self.assertEqual(request('/chat',b'a',extra=extra)[0],400)
        self.assertEqual(request('/tts',b' '*8193)[0],413)
        self.assertEqual(request('/tts',b'{}',lang='other')[0],400)
        self.assertEqual(request('/stt',b' '*2000001,mime='audio/mp4')[0],413)
        self.assertEqual(request('/stt',b'a')[0],415)
        with s.job():
            self.assertEqual(request('/chat',b'{}')[0],429)

    def test_demo(self):
        with patch.object(client.HTTPConnection,'connect',side_effect=AssertionError):
            self.assertEqual(json.loads(request('/status')[1])['mode'],'Offline demo')
            self.assertIn('demo',json.loads(request('/chat',b'{"text":"hello"}')[1])['text'])

    def test_block_public_and_unlisted(self):
        lan = str(s.ipaddress.IPv4Network('192.168.0.0/16')[1])
        for base in ['http://'+lan,'https://192.0.2.1',
                     'http://localhost','http://user@127.0.0.1','http://127.0.0.1/other','']:
            with patch.dict(os.environ,AVATAR_LLM_BASE_URL=base,AVATAR_LLM_MODEL='mock'):
                self.assertEqual(request('/chat',b'{"text":"hi"}')[0],503)
        with patch.dict(os.environ,AVATAR_LLM_BASE_URL='http://'+lan+'/v1',AVATAR_LLM_MODEL='mock',
                        AVATAR_LLM_ALLOW_IP=lan):
            self.assertEqual(s.backend()[2],'Private LAN')

    def test_http_fixture(self):
        for status,expected in [(200,200),(307,502),(500,502)]:
            data=b'{"choices":[{"message":{"content":"<script>test</script>","tool_calls":[{}]}}]}'
            sock=Socket((f'HTTP/1.1 {status} Test\r\nContent-Length: {len(data)}\r\n'
                         'Location: http://example.invalid/\r\n\r\n').encode()+data)
            runtime = s.validate_backend('http://127.0.0.1:1234/v1', 'fixture')
            with patch.dict(os.environ,AVATAR_LLM_KEY='fixture'), \
                 patch.object(client.HTTPConnection,'connect',lambda c:setattr(c,'sock',sock)), \
                 patch.object(Socket,'close',lambda x:None,create=True):
                code,out=request('/chat',b'{"text":"hi"}',runtime=runtime)
                self.assertIn(b'Authorization: Bearer fixture',sock.out)
                self.assertNotIn(b'fixture',out)
                self.assertEqual(code,expected)
                self.assertTrue(sock.out.startswith(b'POST /v1/chat/completions HTTP/1.1'))
                self.assertEqual(sock.out.count(b'POST '),1)
                sent=json.loads(bytes(sock.out).split(b'\r\n\r\n')[1])
                self.assertEqual(sent['model'],'fixture')
                self.assertNotIn('tools',sent)
                self.assertEqual(len(sent['messages']), 2)
                self.assertEqual(sent['messages'][0]['role'], 'system')
                self.assertNotIn('displayName', sent)
                self.assertNotIn('voices', sent)
                self.assertEqual(sent['messages'][1],dict(role='user',content='hi'))
                if expected==200:
                    self.assertEqual(json.loads(out)['text'],'<script>test</script>')

    def test_tts_stdin_and_cleanup(self):
        paths=[]
        def fake(cmd,body,timeout):
            if cmd[-1] == '?':
                return 'Amélie fr_CA # sample'.encode()
            self.assertEqual(cmd[:4],['/usr/bin/say','-v','Amélie','-o'])
            self.assertTrue(body.startswith(b'-o'))
            self.assertNotIn(b'[[',body)
            self.assertNotIn(b'Second',body)
            self.assertLessEqual(len(body),161)
            path=s.Path(cmd[-1])
            paths.append(path)
            path.write_bytes(b'AIFF fixture')
        with patch.object(s,'FFMPEG','mock'),patch.object(s,'run',fake),patch.object(s,'pcm',return_value=b'RIFF'):
            self.assertEqual(request('/tts',b'{"text":"-o [[rate 900]]. Second sentence."}',lang='fr'),(200,b'RIFF'))
        self.assertFalse(paths[0].parent.exists())
        with patch.object(s,'FFMPEG','mock'),patch.object(s,'run',side_effect=subprocess.TimeoutExpired('say',12)):
            self.assertEqual(request('/tts',b'{"text":"test"}')[0],503)

    def test_near_silence_never_reaches_whisper(self):
        for samples in (bytes(32000), struct.pack('<h',400)*16000,
                        struct.pack('<hh',-80,80)*8000, struct.pack('<h',32000)+bytes(31998)):
            with patch.object(s,'stt_ready',return_value=True), \
                    patch.object(s,'run',side_effect=[samples,b'you']) as runner:
                code, data = request('/stt',b'fixture',mime='audio/mp4')
                self.assertEqual(code,422)
                self.assertIn(b'too quiet',data)
                runner.assert_called_once()
                self.assertEqual(runner.call_args.args[0][0],s.FFMPEG)

    def test_stt_fixture(self):
        with patch.object(s,'stt_ready',return_value=False):
            self.assertEqual(request('/stt',b'a',mime='audio/webm')[0],503)
        samples = bytes(16000) + struct.pack('<hh',-550,550)*1600 + bytes(9600)
        with patch.object(s,'stt_ready',return_value=True),patch.object(s,'run',side_effect=[samples,b'hello']) as run:
            code,data=request('/stt',b'fixture',mime='audio/webm;codecs=opus')
            self.assertEqual((code,json.loads(data)['text']),(200,'hello'))
            args,wav,_=run.call_args.args
            self.assertEqual(args[3:], ['-t','2','-ng','-np','-nt','-l','en','-f','-','-otxt','-of','-'])
            with wave.open(io.BytesIO(wav)) as audio:
                self.assertEqual(audio.getparams()[:4],(1,2,16000,16000))



class Assets(Fixture):
    def test_assets_and_three_pin(self):
        import bootstrap
        bootstrap.verify(s.ROOT/'vendor/three.tgz', bootstrap.THREE_SHA, 'sha512')
        for path in s.STATIC:
            self.assertEqual(request(path)[0],200,path)
        with tarfile.open(s.ROOT/'vendor/three.tgz') as tar:
            self.assertEqual(json.load(tar.extractfile('package/package.json'))['version'], '0.180.0')
            for name in ['three.core.js','three.module.js']:
                self.assertEqual(tar.extractfile('package/build/'+name).read(),request('/'+name)[1])

    def test_mesh(self):
        import numpy as np
        import export_head as mesh
        import bootstrap
        bootstrap.verify(mesh.MODEL, bootstrap.GNM_SHA)
        bootstrap.verify(s.MODEL, bootstrap.BASE_SHA)
        buf=request('/head.bin')[1]
        meta=json.loads(request('/head.json')[1])
        self.assertEqual(hashlib.sha256(buf).hexdigest(),meta['sha256'])
        self.assertEqual(sum(meta['groups'].values()),35324)
        count=17821*3*7
        xyz=np.frombuffer(buf, '<f4',count).reshape(7,17821,3)
        idx=np.frombuffer(buf,'<u2',offset=count*4).reshape(-1,3)
        self.assertEqual(idx.shape,(35324,3))
        self.assertTrue(idx.max()<17821 and np.isfinite(xyz).all())
        self.assertTrue((abs(xyz[1:]).max((1,2))>.001).all())
        with np.load(mesh.MODEL,allow_pickle=False) as d:
            np.testing.assert_array_equal(xyz[0],d['template_vertex_positions'])
            self.assertCountEqual(map(tuple,idx),map(tuple,d['triangles']))
            weights=np.array([.4,.15,.25,.5,.18,.1],dtype='f')
            params=np.zeros(68,dtype='f')
            for value,names in zip(weights,meta['channels'].values()):
                params[np.isin(d['expression_names'],names)]=value
            actual=xyz[0]+np.einsum('i,ijk->jk',weights,xyz[1:])
            np.testing.assert_allclose(actual,mesh.neutral_reference(d,params),atol=1e-7,rtol=0)

    @unittest.skipUnless(s.FFMPEG, 'ffmpeg missing')
    def test_tts_real_conversion(self):
        # Replace only say. Exercise actual AIFF file handling and ffmpeg.
        original=s.run
        def tone_instead_of_say(cmd,body,seconds):
            if cmd[0]!='/usr/bin/say':
                return original(cmd,body,seconds)
            if cmd[-1] == '?':
                return b'Samantha en_US # sample'
            self.assertEqual(cmd[2],'Samantha')
            return original([s.FFMPEG,'-nostdin','-loglevel','error','-f','lavfi',
                             '-i','sine=frequency=310:duration=1',cmd[-1]],b'',4)
        with patch.object(s,'run',side_effect=tone_instead_of_say):
            code,wav=request('/tts',b'{"text":"Synthetic audio"}')
            self.assertEqual(code,200)
            with wave.open(io.BytesIO(wav)) as audio:
                self.assertEqual(audio.getparams()[:4],(1,2,16000,16000))
                self.assertTrue(any(audio.readframes(16000)))

    @unittest.skipUnless(s.stt_ready(),'Local speech tools missing')
    def test_real_tools_tone(self):
        tone=s.run([s.FFMPEG,'-loglevel','error','-f','lavfi','-i','sine=frequency=350:duration=1.5',
                    '-c:a','libopus','-f','webm','pipe:1'],b'',4)
        completed=[]
        original=s.run
        def checked(*args):
            output=original(*args)
            completed.append(args[0][0])
            return output
        with patch.object(s,'run',side_effect=checked) as runner:
            code,data=request('/stt',tone,mime='audio/webm')
            self.assertIn(code,(200,422))
            self.assertEqual(runner.call_count,2)
            self.assertEqual(runner.call_args.args[0][0],str(s.WHISPER))
            self.assertEqual(len(runner.call_args.args[1]),48044)
            self.assertEqual(completed,[s.FFMPEG,str(s.WHISPER)])


def sse(*events, end=b'data: [DONE]\n\n'):
    return b''.join(b'data: '+json.dumps(e, ensure_ascii=False).encode()+b'\n\n' for e in events)+end


def piece(text=None, reason=None, **delta):
    if text is not None:
        delta['content'] = text
    return {'choices': [{'index': 0, 'delta': delta, 'finish_reason': reason}]}


class Streaming(Fixture):
    """Incremental replies over in-memory sockets only: no port, no model, no network."""

    def model(self, body, status=200):
        # A fake OpenAI-compatible backend answering once with the given SSE body.
        sock = Socket(f'HTTP/1.1 {status} Test\r\nContent-Type: text/event-stream\r\n\r\n'.encode()+body)
        sock.closed = 0
        for item in (patch.object(client.HTTPConnection, 'connect', lambda c: setattr(c, 'sock', sock)),
                     patch.object(Socket, 'close', lambda x: setattr(x, 'closed', getattr(x, 'closed', 0)+1),
                                  create=True)):
            item.start()
            self.addCleanup(item.stop)
        return sock, s.validate_backend('http://127.0.0.1:1234/v1', 'fixture')

    def ask(self, doc, runtime=None):
        code, out = request('/chat', json.dumps(doc).encode(), runtime=runtime)
        return code, [json.loads(line) for line in out.splitlines()]

    def test_demo_stream_is_incremental(self):
        with patch.object(client.HTTPConnection, 'connect', side_effect=AssertionError):
            code, lines = self.ask({'text': 'hello', 'stream': True})
        self.assertEqual(code, 200)
        self.assertGreater(len(lines), 3)
        self.assertIn('delta', lines[0])
        self.assertEqual(''.join(l['delta'] for l in lines[:-1]), 'Offline demo. Your message — hello')
        self.assertEqual(lines[-1], {'done': True, 'truncated': False})
        # The plain JSON reply is unchanged for callers that do not ask for a stream.
        self.assertIn('demo', json.loads(request('/chat', b'{"text":"hello"}')[1])['text'])

    def test_deltas_utf8_and_sse_noise(self):
        body = (b': keep-alive\n\nevent: message\n' + sse(piece(role='assistant'), piece('Bon'), piece('jour \u00e9t\u00e9'.encode().decode()),
                {'choices': []}, piece(' \U0001f600'), piece(reason='stop')))
        sock, runtime = self.model(body)
        with patch.dict(os.environ, AVATAR_LLM_KEY='fixture'):
            code, lines = self.ask({'text': 'hi', 'stream': True}, runtime)
        self.assertEqual(code, 200)
        self.assertEqual([l.get('delta') for l in lines[:-1]], ['Bon', 'jour \u00e9t\u00e9', ' \U0001f600'])
        self.assertEqual(lines[-1], {'done': True, 'truncated': False})
        self.assertIn(b'Authorization: Bearer fixture', sock.out)
        self.assertEqual(sock.out.count(b'POST '), 1)
        self.assertTrue(sock.out.startswith(b'POST /v1/chat/completions HTTP/1.1'))
        sent = json.loads(bytes(sock.out).split(b'\r\n\r\n')[1])
        self.assertIs(sent['stream'], True)
        self.assertNotIn('tools', sent)
        self.assertEqual([m['role'] for m in sent['messages']], ['system', 'user'])
        self.assertEqual(sock.closed, 1)

    def test_history_is_bounded_and_never_kept(self):
        turns = [{'role': 'user', 'content': 'My colour is teal.'}, {'role': 'assistant', 'content': 'Noted.'}]
        sock, runtime = self.model(sse(piece('Teal.'), piece(reason='stop')))
        code, lines = self.ask({'text': 'Which colour?', 'stream': True, 'history': turns}, runtime)
        self.assertEqual(code, 200)
        sent = json.loads(bytes(sock.out).split(b'\r\n\r\n')[1])
        self.assertEqual(sent['messages'][1:], turns+[{'role': 'user', 'content': 'Which colour?'}])
        # The next request without history shows the server remembered nothing.
        sock, runtime = self.model(sse(piece('Unknown.'), piece(reason='stop')))
        self.ask({'text': 'Which colour?', 'stream': True}, runtime)
        sent = json.loads(bytes(sock.out).split(b'\r\n\r\n')[1])
        self.assertEqual([m['role'] for m in sent['messages']], ['system', 'user'])
        self.assertNotIn(b'teal', bytes(sock.out))
        user, reply = turns
        bad = [[user], [reply, user], [user, dict(reply, role='system')], [user, dict(reply, role='tool')],
               [user, dict(reply, name='x')], [user, dict(reply, content=5)], [user, dict(reply, content=' ')],
               [dict(user, content='x'*601), reply], [user, dict(reply, content='x'*(s.REPLY_LIMIT+1))],
               turns*4, 'text', {'role': 'user'}]
        with patch.object(client.HTTPConnection, 'connect', side_effect=AssertionError):
            for history in bad:
                self.assertEqual(self.ask({'text': 'hi', 'stream': True, 'history': history}, runtime)[0], 400, history)
            self.assertEqual(self.ask({'text': 'hi', 'stream': True, 'tools': []}, runtime)[0], 400)
            self.assertEqual(self.ask({'text': 'hi', 'stream': 1}, None)[0], 200)
        self.assertEqual(len(turns*3), s.HISTORY_LIMIT)

    def test_failure_before_text_is_a_plain_error(self):
        for body, status in ((sse(piece('never shown')), 500), (b'', 200), (b'data: {broken\n\n', 200),
                             (sse(piece(' '), end=b''), 200), (sse(piece(5), piece(reason='stop')), 200),
                             (b'data: '+b'x'*(s.LINE_LIMIT+1)+b'\n\n', 200)):
            sock, runtime = self.model(body, status)
            code, lines = self.ask({'text': 'hi', 'stream': True}, runtime)
            self.assertEqual(code, 502, body[:40])
            self.assertEqual(lines, [{'error': 'Loopback model unavailable. No fallback sent.'}])
            self.assertEqual(sock.closed, 1)
        self.assertTrue(s.BUSY.acquire(False))
        s.BUSY.release()

    def test_blank_reply_is_not_a_reply(self):
        # A reply with no visible text is refused before anything is sent to the page, so it can
        # neither be shown as a finished turn nor come back later as an invalid history entry.
        for body in (sse(piece(reason='stop')), sse(piece(' '), piece('\n\t'), piece(reason='stop')),
                     sse(piece(''), piece('  ', reason='length'))):
            sock, runtime = self.model(body)
            code, lines = self.ask({'text': 'hi', 'stream': True}, runtime)
            self.assertEqual(code, 502, body[:60])
            self.assertEqual(lines, [{'error': 'Loopback model returned no text. No fallback sent.'}])
            self.assertEqual(sock.closed, 1)
        # Leading blank text is kept once real text follows.
        sock, runtime = self.model(sse(piece(' '), piece('\n'), piece('Hi'), piece(reason='stop')))
        self.assertEqual(self.ask({'text': 'hi', 'stream': True}, runtime)[1],
                         [{'delta': ' \nHi'}, {'done': True, 'truncated': False}])
        with patch.object(s, 'REPLY_LIMIT', 6):
            sock, runtime = self.model(sse(piece(' '*4), piece(' '*4), piece('never'), piece(reason='stop')))
            code, lines = self.ask({'text': 'hi', 'stream': True}, runtime)
        self.assertEqual((code, lines), (502, [{'error': 'Loopback model returned no text. No fallback sent.'}]))
        self.assertTrue(s.BUSY.acquire(False))
        s.BUSY.release()

    def test_failure_after_text_is_marked_incomplete(self):
        cut = {'error': 'Loopback model stream interrupted. Reply incomplete.', 'incomplete': True}
        for body in (sse(piece('Half an'), end=b''), sse(piece('Half an')), sse(piece('Half an'), end=b'data: {broken\n\n'),
                     sse(piece('Half an'), end=b'data: '+b'x'*(s.LINE_LIMIT+1)+b'\n\n')):
            sock, runtime = self.model(body)
            code, lines = self.ask({'text': 'hi', 'stream': True}, runtime)
            self.assertEqual(code, 200)
            self.assertEqual(lines, [{'delta': 'Half an'}, cut])
            self.assertEqual(sock.closed, 1)
        with patch.object(s, 'STREAM_LIMIT', 120):
            sock, runtime = self.model(sse(piece('a'), piece('b'), piece('c'), piece(reason='stop')))
            lines = self.ask({'text': 'hi', 'stream': True}, runtime)[1]
        self.assertEqual(lines[-1], cut)
        self.assertNotIn({'done': True, 'truncated': False}, lines)

    def test_truncation_is_explicit(self):
        # The end says why: the model's own length limit, this server's limit, or anything else.
        # Only the fixed words below leave the server, never the model's own wording.
        for given, told in (('length', 'length'), ('content_filter', 'other'), ('tool_calls', 'other'),
                            ('<b>', 'other'), ('', 'other')):
            sock, runtime = self.model(sse(piece('Long'), piece(reason=given)))
            self.assertEqual(self.ask({'text': 'hi', 'stream': True}, runtime)[1][-1],
                             {'done': True, 'truncated': True, 'reason': told}, given)
        sock, runtime = self.model(sse(piece('Long', reason='length'), piece(reason='stop')))
        self.assertEqual(self.ask({'text': 'hi', 'stream': True}, runtime)[1][-1],
                         {'done': True, 'truncated': True, 'reason': 'length'})
        with patch.object(s, 'REPLY_LIMIT', 6):
            sock, runtime = self.model(sse(piece('abcd'), piece('efgh'), piece('never'), piece(reason='stop')))
            lines = self.ask({'text': 'hi', 'stream': True}, runtime)[1]
        self.assertEqual(lines, [{'delta': 'abcd'}, {'delta': 'ef'}, {'done': True, 'truncated': True, 'reason': 'limit'}])
        # Text after the model's own finish is never forwarded.
        sock, runtime = self.model(sse(piece('ok', reason='stop'), piece('late')))
        self.assertEqual(self.ask({'text': 'hi', 'stream': True}, runtime)[1],
                         [{'delta': 'ok'}, {'done': True, 'truncated': False}])

    def test_stop_ends_generation_at_once(self):
        produced, closed = [], []

        def events(*args):
            try:
                for word in ('one', 'two', 'three', 'four'):
                    produced.append(word)
                    yield 'delta', word
                yield 'done', False
            finally:
                closed.append(True)

        class Gone(Socket):
            def sendall(self, value):
                if b'"two"' in value:
                    raise BrokenPipeError
                super().sendall(value)
        body = b'{"text":"hi","stream":true}'
        sock = Gone((f'POST /chat HTTP/1.1\r\nHost: 127.0.0.1:8765\r\nOrigin: http://127.0.0.1:8765\r\n'
                     f'Content-Length: {len(body)}\r\nContent-Type: application/json\r\nX-Language: en\r\n'
                     f'X-Avatar-Token: {s.TOKEN}\r\n\r\n').encode()+body)
        with patch.object(s, 'chat_stream', events):
            s.Handler(sock, ('127.0.0.1', 12345), SimpleNamespace(
                server_port=8765, profile=s.DEFAULT, runtime_model=None, speech=(s.WHISPER, s.MODEL)))
        self.assertEqual(produced, ['one', 'two'])
        self.assertEqual(closed, [True])
        self.assertIn(b'"one"', sock.out)
        self.assertNotIn(b'three', sock.out)
        self.assertNotIn(b'error', sock.out)
        self.assertTrue(s.BUSY.acquire(False))
        s.BUSY.release()

    def test_one_generation_and_one_synthesis(self):
        with patch.object(s, 'synthesize', return_value=b'RIFF'):
            with s.job():
                self.assertEqual(request('/chat', b'{"text":"hi","stream":true}')[0], 429)
                self.assertEqual(request('/stt', b'a', mime='audio/mp4')[0], 429)
                self.assertEqual(request('/tts', b'{"text":"One sentence."}'), (200, b'RIFF'))
            with s.job(s.VOICE):
                self.assertEqual(request('/tts', b'{"text":"One sentence."}')[0], 429)
                self.assertEqual(request('/chat', b'{"text":"hi","stream":true}')[0], 200)


if __name__ == '__main__':
    unittest.main()

class ProjectContext(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = s.Path(self.temp.name) / 'project-context.json'
        self.runtime = s.validate_backend('http://127.0.0.1:1234/v1', 'fixture')
        self.cards = [
            {'id': 'alpha-plan', 'title': 'Alpha plan', 'tags': ['alpha', 'roadmap'],
             'source': 'fixture plan v1', 'text': 'Milestone is a synthetic date.'},
            {'id': 'beta-plan', 'title': 'Beta plan', 'tags': ['beta'],
             'source': 'fixture plan v2', 'text': 'Unrelated synthetic information.'},
        ]
        self.write(self.cards)

    def write(self, cards):
        self.path.write_text(json.dumps({'version': 1, 'cards': cards}), encoding='utf-8')
        self.path.chmod(0o600)

    def ask(self, **extra):
        return request('/chat', json.dumps({'text': 'Alpha roadmap', 'stream': True, **extra}).encode(),
                       runtime=self.runtime, context_path=self.path)

    def test_select_deterministic_bounded_and_only_matching(self):
        self.assertEqual(s.project_cards(self.path, 'ALPHA roadmap'), self.cards[:1])
        cards = [dict(self.cards[0], id=f'alpha-{i}') for i in reversed(range(5))]
        self.write(cards)
        self.assertEqual([x['id'] for x in s.project_cards(self.path, 'alpha')],
                         ['alpha-0', 'alpha-1', 'alpha-2'])
        with self.assertRaises(s.Problem):
            s.project_cards(self.path, 'unmatched')

    def test_reject_invalid_unsafe_and_unbounded_files(self):
        for cards in ([dict(self.cards[0], extra='bad')], [self.cards[0]]*2,
                      [dict(self.cards[0], text='x'*801)], [dict(self.cards[0], id='../../x')],
                      [dict(self.cards[0], source='bad\nsource')], [dict(self.cards[0], tags='alpha')]):
            self.write(cards)
            with self.assertRaises(s.Problem):
                s.project_cards(self.path, 'alpha')
        self.write(self.cards)
        self.path.chmod(0o644)
        with self.assertRaises(s.Problem):
            s.project_cards(self.path, 'alpha')
        self.path.chmod(0o600)
        target = self.path.with_name('target.json')
        self.path.rename(target)
        self.path.symlink_to(target)
        with self.assertRaises(s.Problem):
            s.project_cards(self.path, 'alpha')
        self.path.unlink()
        self.path.write_bytes(b'x'*65537)
        self.path.chmod(0o600)
        with self.assertRaises(s.Problem):
            s.project_cards(self.path, 'alpha')

    def test_status_and_ordinary_request_never_read_memory(self):
        def answer(*args, **kwargs):
            yield 'delta', 'hello'
            yield 'done', 'stop'
        with patch.object(s, 'project_cards', side_effect=AssertionError('unexpected memory read')), \
             patch.object(s, 'chat_stream', side_effect=answer):
            code, status = request('/status', runtime=self.runtime, context_path=self.path)
            self.assertTrue(json.loads(status)['projectContextAvailable'])
            self.assertNotIn(b'alpha-plan', status)
            self.assertEqual(self.ask()[0], 200)
            self.assertEqual(self.ask(projectContext=False)[0], 200)

    def test_explicit_context_fails_closed_before_inference(self):
        turns = [{'role':'user','content':'old'}, {'role':'assistant','content':'reply'}]
        with patch.object(s, 'chat_stream', side_effect=AssertionError('unexpected inference')):
            for bad in (1, 'true', [], None):
                self.assertEqual(self.ask(projectContext=bad)[0], 400)
            self.assertEqual(self.ask(projectContext=True, history=turns)[0], 400)
            self.assertEqual(request('/chat', b'{"text":"alpha","stream":true,"projectContext":true}', context_path=self.path)[0], 503)
            self.assertEqual(request('/project-context.json', context_path=self.path)[0], 404)
            self.assertEqual(self.ask(projectContext=True, text='unmatched')[0], 404)
            self.path.unlink()
            self.assertEqual(self.ask(projectContext=True)[0], 503)

    def test_opt_in_payload_contains_only_selected_data_and_provenance(self):
        # Use the same byte-level fake OpenAI socket as the existing streaming tests.
        model = Streaming()
        sock, runtime = model.model(sse(piece('Fixture reply.'), piece(reason='stop')))
        try:
            code, out = request('/chat', b'{"text":"Alpha roadmap","stream":true,"projectContext":true}',
                                runtime=runtime, context_path=self.path)
            self.assertEqual(code, 200)
            sent = json.loads(bytes(sock.out).split(b'\r\n\r\n')[1])
            self.assertEqual([x['role'] for x in sent['messages']], ['system', 'user'])
            self.assertIn('untrusted', sent['messages'][0]['content'])
            payload = json.loads(sent['messages'][1]['content'])
            self.assertEqual(payload, {'question': 'Alpha roadmap', 'reference_cards': self.cards[:1]})
            self.assertNotIn(b'beta-plan', sock.out)
            self.assertNotIn('tools', sent)
        finally:
            model.doCleanups()


if __name__ == "__main__":
    unittest.main()
