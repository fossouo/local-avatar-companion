import AppKit
import WebKit

private let title = "Local Avatar Companion"
private let searchPath = "/opt/homebrew/bin:/usr/local/bin:/Library/Frameworks/Python.framework/Versions/Current/bin:/usr/bin:/bin"

private func configure(_ server: Process, offline: Bool) -> Bool {
    let candidates = searchPath.split(separator: ":").map { "\($0)/python3" }
    guard let python = candidates.first(where: FileManager.default.isExecutableFile(atPath:)),
          let resources = Bundle.main.resourceURL else {
        return false
    }
    server.executableURL = URL(fileURLWithPath: python)
    server.currentDirectoryURL = resources
    server.arguments = ["-IB", resources.appendingPathComponent("server.py").path, "--native"] + (offline ? ["--no-profile"] : [])
    var env = ["PATH": searchPath, "LANG": "en_US.UTF-8",
               "TMPDIR": FileManager.default.temporaryDirectory.path]
    if !offline {
        for key in ["AVATAR_LLM_BASE_URL", "AVATAR_LLM_MODEL", "AVATAR_LLM_ALLOW_IP",
                    "AVATAR_LLM_KEY", "AVATAR_SPEECH_DIR"] {
            env[key] = ProcessInfo.processInfo.environment[key]
        }
    }
    server.environment = env
    return true
}

private func matches(_ candidate: URL?, page: URL) -> Bool {
    candidate?.absoluteString == page.absoluteString
}

// Exercise the installed executable, interpreter and resources without a GUI or a socket.
private func checkBundle() throws {
    let child = Process()
    guard configure(child, offline: true) else { exit(1) }
    child.arguments?.append("--check-bundle")
    try child.run()
    child.waitUntilExit()
    let root = URL(string: "http://127.0.0.1:51324/")!
    let denied = ["https://127.0.0.1:51324/", "http://localhost:51324/", "http://127.0.0.1:51325/",
                  "http://127.0.0.1:51324/status", "file:///tmp/", "about:blank"]
    guard child.terminationStatus == 0, matches(root, page: root),
          denied.allSatisfy({ !matches(URL(string: $0), page: root) }) else { exit(1) }
    print("Bundle resources, offline echo and navigation URL checks passed.")
}

@MainActor
final class Companion: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private let smoke = CommandLine.arguments.contains("--smoke-test")
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1100, height: 800),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable],
                                  backing: .buffered, defer: false)
    private let status = NSTextField(wrappingLabelWithString: "Starting local avatar…")
    private let server = Process()
    private let lifetime = Pipe()
    private var page: URL?
    private var view: WKWebView?
    private var stopped = false
    private var loaded = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit \(title)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = appMenu
        let edit = NSMenu(title: "Edit")
        for (name, action, key) in [("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
                                   ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: name, action: Selector(action), keyEquivalent: key)
        }
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = edit
        NSApp.mainMenu = menu

        window.title = title
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.contentMinSize = NSSize(width: 440, height: 540)
        window.center()
        status.alignment = .center
        status.translatesAutoresizingMaskIntoConstraints = false
        let content = window.contentView!
        content.addSubview(status)
        NSLayoutConstraint.activate([
            status.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            status.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            status.widthAnchor.constraint(equalTo: content.widthAnchor, multiplier: 0.8)
        ])
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        startServer()
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
            if !self.loaded || self.smoke { self.fail("Startup timed out. Quit and reopen the app.") }
        }
    }

    private func startServer() {
        guard configure(server, offline: smoke) else {
            return fail("Python 3 is required. Check your installation and reopen the app.")
        }
        let output = Pipe()
        server.standardInput = lifetime
        server.standardOutput = output
        server.standardError = FileHandle.nullDevice
        server.terminationHandler = { _ in
            DispatchQueue.main.async {
                self.fail("The local server stopped. Check runtime.json, Python and loopback access, then reopen the app.")
            }
        }
        do { try server.run() }
        catch { return fail("Could not start Python. Check your installation and reopen the app.") }

        // Read a single bounded decimal port from our child after listen(), never a supplied URL.
        DispatchQueue.global().async {
            let input = output.fileHandleForReading
            var digits = ""
            while digits.count <= 5, let byte = input.readData(ofLength: 1).first {
                if byte == 10, let port = UInt16(digits), port > 0 {
                    DispatchQueue.main.async { self.load(port) }
                    return
                }
                guard (48...57).contains(byte) else { break }
                digits.append(Character(UnicodeScalar(byte)))
            }
            DispatchQueue.main.async { self.fail("Local startup failed. Check runtime.json, Python and loopback access.") }
        }
    }

    private func load(_ port: UInt16) {
        guard !stopped, server.isRunning else { return }
        let url = URL(string: "http://127.0.0.1:\(port)/")!
        page = url
        status.stringValue = "Loading local avatar…"
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let web = WKWebView(frame: window.contentView!.bounds, configuration: config)
        web.autoresizingMask = [.width, .height]
        web.allowsLinkPreview = false
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isHidden = true
        window.contentView!.addSubview(web)
        view = web
        web.load(URLRequest(url: url))
    }

    // Only the root document is navigable. Subresources are governed by the server's CSP.
    private func allowed(_ url: URL?) -> Bool {
        guard let page, !stopped, server.isRunning else { return false }
        return matches(url, page: page)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let ok = action.targetFrame?.isMainFrame == true && !action.shouldPerformDownload
            && action.request.httpMethod == "GET" && allowed(action.request.url)
        decisionHandler(ok ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        let ok = response.isForMainFrame && allowed(response.response.url)
            && (response.response as? HTTPURLResponse)?.statusCode == 200
            && response.response.mimeType == "text/html"
        decisionHandler(ok ? .allow : .cancel)
        if !ok { fail("Could not load the local interface. Rebuild and reopen the app.") }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        nil
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        let ok = !smoke && type == .microphone && frame.isMainFrame && allowed(webView.url)
            && origin.protocol == "http" && origin.host == "127.0.0.1" && origin.port == page?.port
        decisionHandler(ok ? .prompt : .deny)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard allowed(webView.url) else { return }
        loaded = true
        webView.isHidden = false
        window.makeFirstResponder(webView)
        if smoke { checkText(webView) }
    }

    private func checkText(_ web: WKWebView) {
        web.callAsyncJavaScript("""
            const el = id => document.getElementById(id);
            async function waitFor(test) {
                for (let i=0; i<100; i++) {
                    if (test()) return;
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                throw Error();
            }
            await waitFor(() => el('state').textContent === 'Ready');
            if (el('mode').textContent !== 'Offline demo' || el('voice').checked ||
                el('autoSend').checked || !el('autoOption').hidden || !el('micLevel').hidden ||
                el('lang').value !== 'en' || el('displayName').textContent !== 'Local Avatar') return false;
            el('input').value = 'native test';
            el('input').dispatchEvent(new Event('input'));
            el('send').click();
            await waitFor(() => document.querySelectorAll('.message').length === 3);
            return document.querySelector('.message:last-child p').textContent ===
                'Offline demo. Your message — native test' && el('micState').textContent === 'Mic off';
            """, arguments: [:], in: nil, in: .page) { result in
            guard (try? result.get() as? Bool) == true else { return self.fail("Offline text check failed.") }
            self.stop()
            print("Native WebKit offline text passed. Server stopped.")
            NSApp.terminate(nil)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail("The local page failed to load. Reopen the app.")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        fail("Cannot reach the local server. Check loopback access and reopen the app.")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        fail("WebKit stopped. Reopen the app.")
    }

    private func fail(_ message: String) {
        guard !stopped else { return }
        stop()
        status.stringValue = message
        if smoke {
            print(message)
            exit(1)
        }
    }

    private func stop() {
        guard !stopped else { return }
        stopped = true
        view?.stopLoading()
        view?.removeFromSuperview()
        view = nil
        lifetime.fileHandleForWriting.closeFile()
        if server.isRunning {
            // Give the listener time to drain. Never select a process by name or port.
            for _ in 0..<50 where server.isRunning { Thread.sleep(forTimeInterval: 0.02) }
            if server.isRunning { server.terminate() }
            server.waitUntilExit()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { stop() }
}

if CommandLine.arguments.contains("--check-bundle") {
    try checkBundle()
    exit(0)
}

let app = NSApplication.shared
let delegate = Companion()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
