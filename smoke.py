"""One-shot acceptance check. No real devices, credentials, history or external hosts."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import time

ROOT = Path(__file__).resolve().parent


def browser_test(url):
    from playwright.sync_api import sync_playwright, expect
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            args=['--disable-background-networking','--mute-audio'])
        try:
            page = browser.new_page(viewport={'width':1200,'height':820}, permissions=[])
            page.set_default_timeout(10000)
            errors = []
            page.on('pageerror', lambda e: errors.append(type(e).__name__))
            page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url+'/') else route.abort())
            page.add_init_script("""window.calls=0;
              Object.defineProperty(navigator,'mediaDevices',{value:{
                getUserMedia:async()=>{window.calls++;throw Error('Synthetic denial')}
              }});""")
            page.goto(url+'/')
            expect(page.locator('#visual')).to_be_hidden()
            expect(page.locator('#state')).to_have_text('Ready')
            page.wait_for_timeout(500)
            assert page.evaluate('window.calls') == 0
            if page.is_enabled('#talk'):
                page.click('#talk')
                page.wait_for_selector('#notice:not(:empty)')
                assert page.evaluate('window.calls') == 1
            page.uncheck('#voice')
            page.fill('#input', '<b>synthetic</b>')
            page.press('#input', 'Enter')
            page.wait_for_selector('.message:nth-child(3)')
            assert '<b>synthetic</b>' in page.locator('.message').last.inner_text()
            assert not page.locator('.message p b').count()
            page.set_viewport_size({'width':390, 'height':844})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert not errors, errors
            return 'passed'
        finally:
            browser.close()


def smoke():
    parser = argparse.ArgumentParser()
    parser.add_argument('--browser', action='store_true')
    parser.add_argument('--speech', action='store_true')
    args = parser.parse_args()
    result = {'entrypoint':'./start.sh --no-profile --port 0','browser':'not run','speech':{},'http':'not run'}
    env = {k:os.environ[k] for k in ('PATH','HOME','TMPDIR','LANG') if k in os.environ}
    process = subprocess.Popen([str(ROOT/'start.sh'),'--no-profile','--port','0'],env=env,
                               stdout=subprocess.PIPE,text=True)
    try:
        line = process.stdout.readline()
        match = re.search(r'http://127.0.0.1:(\d+)',line)
        if not match:
            result['http']='launch failed'
            raise RuntimeError('No local URL')
        port = int(match[1])
        url = match[0]
        headers = {'Origin':url}

        def call(path, body=None, typ='application/json', lang='en', expected=200):
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=32)
            try:
                conn.request('GET' if body is None else 'POST', path, body,
                             {**headers, 'Content-Type':typ, 'X-Language':lang})
                res = conn.getresponse()
                data = res.read()
                assert res.status == expected, (path,res.status)
                return data
            finally:
                conn.close()

        status = json.loads(call('/status'))
        assert status['mode']=='Offline demo'
        assert b'Local Avatar Companion' in call('/')
        assert set(json.loads(call('/public-config'))) == {'theme','displayName','materials',
                                                        'defaultLanguage','preferredAutoSend'}
        call('/profile.json',expected=404)
        call('/runtime.json',expected=404)
        call('/../server.py',expected=404)
        call('/chat',b'{}',expected=403)
        headers['X-Avatar-Token']=status['token']
        assert 'test' in json.loads(call('/chat',b'{"text":"test"}'))['text']
        if args.browser or args.speech:
            assert len(call('/head.bin'))==1708908
        result['http']='passed'
        samples = [('en','This is a local voice test.', 'voice'),
                   ('fr','Bonjour et bienvenue au test local.', 'bonjour')]
        for lang,text,word in samples if args.speech else []:
            start=time.monotonic()
            try:
                audio=call('/tts',json.dumps({'text':text}),lang=lang)
                assert audio.startswith(b'RIFF') and len(audio)>16000
                webm=subprocess.run(['ffmpeg','-loglevel','error','-i','pipe:0','-c:a','libopus',
                                    '-f','webm','pipe:1'],input=audio,capture_output=True,check=True,timeout=5).stdout
                transcript=json.loads(call('/stt',webm,'audio/webm',lang))['text']
                assert word in transcript.lower()
                result['speech'][lang]={'passed':True,'seconds':round(time.monotonic()-start,2)}
            except Exception as e:
                result['speech'][lang]={'passed':False,'error':str(e)[:80]}
        if args.browser:
            result['browser']='failed'
            result['browser']=browser_test(url)
        assert all(v['passed'] for v in result['speech'].values()), 'Speech checks failed'
    finally:
        if process.poll() is None:
            process.terminate()
        try:
            process.wait(36)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        result['stopped']=process.poll() is not None
        print(json.dumps(result))


if __name__ == '__main__':
    smoke()
