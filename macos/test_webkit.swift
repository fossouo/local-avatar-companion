import AppKit
import WebKit

private struct Timings: Decodable {
    let firstTextMs: Double, firstSimulatedPlaybackMs: Double, readyObservedMs: Double
}

@MainActor
final class Harness: NSObject, WKNavigationDelegate, WKUIDelegate {
    let web: WKWebView
    let url: URL

    init(port: UInt16) {
        url = URL(string: "http://127.0.0.1:\(port)/")!
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        // The real DOM, event loop, HTTP and stream belong to WebKit. Only the
        // AudioContext is replaced, so no sound is sent to any device.
        config.userContentController.addUserScript(WKUserScript(source: """
        (()=>{
          const stats=window.__voiceFixture={requests:[], completedVoiceStream:false, pendingFetch:null, starts:0, startTimes:[], identities:[], active:false, stops:0, ended:0, lateEnded:0, decodes:0, contexts:0};
          const originalFetch=window.fetch.bind(window);
          window.fetch=(url,options)=>{
            if(url==='/tts') {
              const text=JSON.parse(options.body).text;
              stats.requests.push(text);
              const actual=originalFetch(url,options);
              if(text==='Pending.') actual.then(()=>{stats.pendingFetch='resolved';},error=>{
                stats.pendingFetch=error.name==='AbortError' && options.signal.aborted?'aborted':'failed';
              });
              return actual;
            }
            const actual=originalFetch(url,options);
            if(url==='/chat' && JSON.parse(options.body).text==='voice complete') {
              // Observe a clone of the real small synthetic NDJSON response.
              // Do not change the app's reader or event processing.
              actual.then(response=>response.clone().text()).then(body=>{
                stats.completedVoiceStream=body.trim().split(String.fromCharCode(10)).some(line=>JSON.parse(line).done===true);
              }).catch(()=>{stats.completedVoiceStream=false;});
            }
            return actual;
          };
          const FakeAudioContext=class {
            constructor(){this.state='suspended';this.destination={};stats.contexts++;}
            resume(){this.state='running';return Promise.resolve();}
            close(){this.state='closed';stats.contexts--;return Promise.resolve();}
            async decodeAudioData(buffer){
              const b=new Uint8Array(buffer);
              if(b.length!==1644 || String.fromCharCode(...b.slice(0,4))!=='RIFF' || String.fromCharCode(...b.slice(8,12))!=='WAVE') throw Error('Not the expected synthetic WAV');
              stats.decodes++; return {identity:new DataView(buffer).getUint16(44,true)};
            }
            createAnalyser(){return {fftSize:1024, connect(){}, disconnect(){}, getFloatTimeDomainData(a){a.fill(0);}};}
            createBufferSource(){return {connect(a){return a;},disconnect(){},
              start(){
                if(stats.active || !this.buffer?.identity) throw Error('Overlapping or invalid playback');
                stats.active=true;stats.starts++;stats.startTimes.push(performance.now());stats.identities.push(this.buffer.identity);
                this.originalEnded=this.onended;
                stats.release=()=>{stats.release=null;stats.active=false;stats.ended++;this.onended?.();};
              },
              stop(){stats.stops++;stats.release=null;stats.active=false;
                const late=this.originalEnded;
                if(typeof late!=='function') throw Error('No stopped playback callback');
                setTimeout(()=>{try{late();stats.lateEnded++;}catch(e){stats.lateError=String(e);}},0);
              }};}
          };
          window.AudioContext=FakeAudioContext;
          if('webkitAudioContext' in window) window.webkitAudioContext=FakeAudioContext;
          stats.isolated=()=>window.AudioContext===FakeAudioContext && (!('webkitAudioContext' in window) || window.webkitAudioContext===FakeAudioContext);

        })();
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 900, height: 700), configuration: config)
        super.init()
        web.navigationDelegate = self
        web.uiDelegate = self
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url == url ? .allow : .cancel)
    }
    func webView(_ view: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        print("WebKit load failed:", error.localizedDescription); exit(1)
    }
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        print("WebKit content process terminated"); exit(1)
    }
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        view.callAsyncJavaScript("""
        const el=id=>document.getElementById(id);
        const last=()=>document.querySelector('.message:last-child');
        const ready=()=>el('state').textContent==='Ready';
        const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
        async function waitFor(test,label) {
          const deadline=performance.now()+8000;
          while(performance.now()<deadline){ if(await test()) return; await pause(25); }
          throw Error(label + ': state=' + el('state').textContent);
        }
        const check=(test,label)=>{if(!test)throw Error(label);};
        const send=text=>{el('input').value=text;el('input').dispatchEvent(new Event('input'));el('send').click();};
        await waitFor(ready,'initial');
        check(el('mode').textContent==='Loopback','mode');
        check(!el('voice').checked && !el('autoSend').checked,'voice and autosend off');
        send('complete');
        await waitFor(()=>last().querySelector('p')?.textContent==='First','incremental first');
        check(el('state').textContent==='Replying','replying state at partial');
        await waitFor(ready,'complete ready');
        check(last().querySelector('p')?.textContent==='First second','complete text');
        send('truncated');
        await waitFor(ready,'truncated ready');
        check(last().querySelector('p')?.textContent==='Truncated','truncated text');
        check(last().querySelector('small')?.textContent.includes('length limit'),'truncation label');
        check(el('notice').textContent.includes('not kept'),'truncation notice');
        send('interrupted');
        await waitFor(ready,'interrupted ready');
        check(last().querySelector('p')?.textContent==='Partial','interrupted text');
        check(last().querySelector('small')?.textContent==='Incomplete','interrupted label');
        check(el('notice').textContent.includes('incomplete'),'interrupted notice');
        const count=document.querySelectorAll('.message').length;
        send('empty');
        await waitFor(ready,'empty ready');
        check(document.querySelectorAll('.message').length===count+1,'no empty assistant');
        check(el('notice').textContent.length>0,'empty notice');
        el('clear').click();
        send('reset');
        await waitFor(ready,'reset ready');
        check(last().querySelector('p')?.textContent==='Reset','reset output');
        check(!el('projectOption').hidden && getComputedStyle(el('projectOption')).display!=='none' && !el('projectContext').checked,'project context visible but not selected');
        send('normal before');
        await waitFor(ready,'normal before ready');
        el('projectContext').checked=true;
        send('Alpha roadmap');
        await waitFor(ready,'context ready');
        check(last().querySelector('p')?.textContent==='Context','context text');
        check(last().querySelector('small')?.textContent.includes('Not remembered'),'context label');
        check(!el('projectContext').checked,'one-shot selection reset');
        el('projectContext').checked=true;
        send('unmatched');
        await waitFor(ready,'no match ready');
        check(el('notice').textContent.includes('Nothing was sent'),'no match notice');
        send('normal after');
        await waitFor(ready,'normal after ready');
        check(last().querySelector('p')?.textContent==='After','normal after project');
        check(el('micState').textContent==='Mic off','microphone off');
        const fixture=window.__voiceFixture;
        check(fixture.isolated() && fixture.contexts===0,'synthetic audio installed');
        const gate=async name=>{const response=await fetch('/_fixture/'+name);check(response.ok,'fixture gate '+name);return (await response.json()).ok===true;};
        const release=async name=>check(await gate(name),'release '+name);
        const clear=()=>el('clear').click();
        const voiceOn=()=>{el('voice').checked=true;el('voice').dispatchEvent(new Event('change'));};
        const measure={};
        clear();voiceOn();const started=performance.now();
        const observeText=new MutationObserver(()=>{
          if(last().querySelector('p')?.textContent==='First sentence.') {
            measure.firstTextMs=Math.round(performance.now()-started);observeText.disconnect();
          }
        });
        observeText.observe(el('thread'),{subtree:true,childList:true,characterData:true});
        send('voice complete');
        await waitFor(()=>Number.isFinite(measure.firstTextMs),'first voice text');
        await waitFor(()=>fixture.starts===1,'first simulated playback');
        measure.firstSimulatedPlaybackMs=Math.round(fixture.startTimes[0]-started);
        check(last().querySelector('p')?.textContent==='First sentence.','speech starts before stream completion');
        check(!ready() && fixture.identities.join(',')==='1','first distinct piece pending');
        await release('stream-complete');
        await waitFor(()=>fixture.completedVoiceStream && last().querySelector('p')?.textContent==='First sentence. Final sentence.','stream completed while first piece active');
        check(!ready() && fixture.active && fixture.starts===1 && fixture.requests.length===1,'no overlap while first piece active');
        fixture.release();
        await waitFor(()=>fixture.starts===2,'second simulated playback');
        check(!ready() && fixture.identities.join(',')==='1,2' && fixture.active,'ready must await final distinct piece');
        fixture.release();
        await waitFor(ready,'voice complete');
        measure.readyObservedMs=Math.round(performance.now()-started);
        check(last().querySelector('p')?.textContent==='First sentence. Final sentence.','complete voice text');
        check(fixture.starts===2 && fixture.ended===2 && fixture.decodes===2,'ordered audio pieces drained');
        check(fixture.requests.join('|')==='First sentence.|Final sentence.','ordered HTTP TTS pieces');
        check(fixture.contexts===0,'voice context closed');
        clear();voiceOn();send('voice stop');
        await waitFor(()=>fixture.starts===3,'stop during playback');
        check(fixture.identities.join(',')==='1,2,3' && fixture.active,'stop correct distinct piece');
        el('stop').click();
        check(ready() && fixture.stops===1,'immediate synthetic stop: '+JSON.stringify(fixture)+' state='+el('state').textContent);
        check(last().querySelector('small')?.textContent==='Incomplete','partial labelled on stop');
        await release('stream-stop');
        await waitFor(async()=>fixture.lateEnded===1 && await gate('done-stream-stop'),'stop late callback and model completion');
        check(!fixture.lateError && fixture.requests.length===3 && fixture.starts===3 && fixture.contexts===0,'no late voice after stop');
        check(last().querySelector('p')?.textContent==='Stop here.','no late text after stop');
        clear();voiceOn();send('voice mute');
        await waitFor(async()=>fixture.requests.length===4 && await gate('seen-tts-pending'),'pending synthesis acknowledged by server');
        el('voice').checked=false;el('voice').dispatchEvent(new Event('change'));
        check(el('voice').disabled,'mute locks voice during text stream');
        await waitFor(()=>fixture.pendingFetch!==null,'client pending fetch settled');
        check(fixture.pendingFetch==='aborted','client synthesis fetch explicitly aborted');
        await release('tts-pending');
        await waitFor(()=>gate('done-tts-pending'),'pending synthesis released');
        await release('stream-mute');
        await waitFor(ready,'mute lets text complete');
        check(last().querySelector('p')?.textContent==='Pending. Final sentence.','mute does not cancel text');
        check(fixture.starts===3 && fixture.requests.length===4 && fixture.contexts===0,'no playback or new TTS after mute: '+JSON.stringify(fixture));
        clear();voiceOn();send('voice failure');
        await waitFor(()=>el('notice').textContent.includes('Voice unavailable'),'voice failure before stream end');
        await release('stream-failure');
        await waitFor(ready,'voice failure lets text complete');
        check(last().querySelector('p')?.textContent==='Failed. Final sentence.','voice failure does not cancel text');
        check(el('notice').textContent.includes('Voice unavailable'),'voice failure notice');
        check(fixture.requests.length===5 && fixture.starts===3 && fixture.contexts===0,'failure failed closed');
        check(el('micState').textContent==='Mic off','microphone off after all voice cases');
        return JSON.stringify(measure);
        """, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let value):
                print("WebKit fixture result:", value)
                guard let payload=value as? String, let data=payload.data(using:.utf8),
                      let times=try? JSONDecoder().decode(Timings.self,from:data),
                      times.firstTextMs.isFinite, times.firstSimulatedPlaybackMs.isFinite,
                      times.readyObservedMs.isFinite, times.firstTextMs>=0,
                      times.firstSimulatedPlaybackMs>=times.firstTextMs,
                      times.readyObservedMs>=times.firstSimulatedPlaybackMs else {exit(1)}
                exit(0)
            case .failure(let error):
                print("WebKit fixture failed:", error)
                exit(1)
            }
        }
    }
}

let app=NSApplication.shared
app.setActivationPolicy(.prohibited)
guard CommandLine.arguments.count == 2,
      let port = UInt16(CommandLine.arguments[1]), port != 0 else { exit(2) }
let h = Harness(port: port)
h.web.load(URLRequest(url:h.url))
DispatchQueue.main.asyncAfter(deadline: .now()+50) { print("WebKit fixture timeout"); exit(1) }
app.run()
