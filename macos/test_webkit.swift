import AppKit
import WebKit

@MainActor
final class Harness: NSObject, WKNavigationDelegate, WKUIDelegate {
    let web: WKWebView
    let url: URL

    init(port: UInt16) {
        url = URL(string: "http://127.0.0.1:\(port)/")!
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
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
          for(let i=0;i<200;i++){ if(test()) return; await pause(25); }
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
        return true;
        """, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let value):
                print("WebKit fixture result:", value)
                exit((value as? Bool) == true ? 0 : 1)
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
DispatchQueue.main.asyncAfter(deadline: .now()+35) { print("WebKit fixture timeout"); exit(1) }
app.run()
