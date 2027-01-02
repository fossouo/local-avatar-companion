# Local Avatar Companion

A local English/French text demo with an optional 3D head, push-to-talk input
and spoken replies. The offline demo echoes the first 160 characters of each
message. A separately configured local model can answer instead. The app
has no tools, stored conversation memory, telemetry, camera use or
always-on mic. Replies appear as they are generated and are spoken sentence
by sentence. Up to three completed turns of the open session are kept in
the page's memory only.

## Run the native Mac app

Use macOS 13 or later, Xcode with Swift 6 selected, and Python 3.11 or
newer. From the project root, build once for this Mac.

```sh
python3 -IB macos/build.py
```

Double-click **Local Avatar Companion.app** in the **dist** folder in Finder.
No browser or running terminal is needed. Type a message and press
Enter to try the offline echo. The default build works without downloads
in text mode. Quit with Command-Q or close the window before rebuilding.

The executable hosts a native AppKit window with a nonpersistent WKWebView.
It starts its bundled Python server on a system-assigned IPv4 loopback port
and reads the port from a pipe after binding. The only allowed navigation
is the root page on that exact origin. New windows and downloads are
blocked. Closing the app closes the server's control pipe. Only its own
child is targeted if shutdown stalls. There is no login item.

The build copies only `server.py`, `web/index.html`, `web/style.css`,
`web/app.js` and `web/avatar.js` into Resources by default. It signs
locally with an ad-hoc signature and checks it before replacing the
previous build. Keep `dist/` local. Python and optional ffmpeg are
resolved at launch in `/opt/homebrew/bin`, `/usr/local/bin`,
`/Library/Frameworks/Python.framework/Versions/Current/bin`, then the
system paths. No Python environment, credentials or profile is packaged.

### Optional native setup

- After the manual portrait bootstrap below, run
  `python3 -IB macos/build.py --portrait` in the same virtual environment.
  The build verifies the pinned Three.js archive and GNM input, extracts
  the Three.js modules, package metadata and license, and regenerates
  the neutral mesh directly in the app. It never downloads assets.
- For private settings, create this folder in your home Library and save
  either or both examples there under the names below. Keep these files
  outside the app. Quit and reopen the app after editing them.

`~/Library/Application Support/Local Avatar Companion/`

| Copy from source | Save in Application Support as | Purpose |
| --- | --- | --- |
| [profile.example.json](profile.example.json) | `profile.json` | Appearance, language, voice preferences and transcript sending |
| [runtime.example.json](runtime.example.json) | `runtime.json` | Optional local inference and speech tools |

The examples start in English with offline echo. Automatic sending to a
model and voice replies are off by default. To start in French, set
`"defaultLanguage": "fr"` in your private profile. To use recognition from Finder, set `speechDir` in
your private runtime file to the absolute path of a trusted checkout
prepared with the speech bootstrap below. This works independently of
the model fields. Finder needs no shell variables for a keyless backend.

Only a press on **Push to talk** requests microphone access. WebKit
handles the permission prompt for the local main frame. Camera and
combined camera/microphone requests are denied. Voice replies start off.

## Optional browser development mode

Use a POSIX shell and Python 3.11 or newer. From the project root, leave the
`AVATAR_LLM_*` environment variables unset and run

```sh
./start.sh --port 0
```

Open the printed `http://127.0.0.1:…/` address. Type a message and press
Enter. A missing portrait is expected until you install the optional assets.
Ctrl+C stops the server. With no arguments the launcher uses port 8765.
Startup never downloads anything.

## Optional portrait and speech

Review [bootstrap.py](bootstrap.py) before running it. Use a project-local
virtual environment. NumPy is needed for export and mesh tests. The portrait
needs WebGL 2. Run these commands in the same shell.

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install numpy==2.4.6
python3 -IB bootstrap.py
./start.sh --port 0
```

For speech input, have Git, CMake with a single-configuration generator,
a C/C++ toolchain and ffmpeg on PATH. With the virtual environment active,
run `python3 -IB bootstrap.py --speech` to include CPU whisper.cpp and the
multilingual base model. This also prepares the portrait. Restart the server.
Voice output uses macOS `/usr/bin/say` and ffmpeg independently of Whisper.
Select **Voice replies** to enable it. Text remains available without speech.

Bootstrap downloads into `models/` and `vendor/` and exports a neutral mesh
to `web/head.bin` and `web/head.json`. Existing downloads are checked before
reuse. A mismatch stops setup. Inspect and move aside the reported local
file before retrying. No global installation or runtime CDN is required.
The export groups six expression channels and checks neutral-pose skinning
with NumPy. Blinks are simulated. Jaw motion follows audio level.

## Local settings

Both files are optional. Browser development mode reads them from the
project root instead of Application Support. Keep them private and free
of secrets. `./start.sh --no-profile` skips both files but still honors
explicit environment settings. The server never writes these files or
changes their permissions.

### Profile

| Optional field | Accepted values |
| --- | --- |
| `defaultLanguage` | `"en"` (default) or `"fr"` for labels, recognition, chat and speech |
| `preferredAutoSend` | Boolean, default `false`. Set `true` only to send recognized text directly to the configured model |
| `displayName` | 1–40 letters, numbers, spaces, periods, hyphens or apostrophes after trimming |
| `theme.accent`, `theme.background` | Six-digit `#RRGGBB` colors. Choose a light accent and dark background for legibility. |
| `materials.skin`, `materials.lips`, `materials.irises` | Six-digit `#RRGGBB` colors |
| `voices.en` | `null` or a standard say ID from Samantha, Karen, Moira, Tessa, Rishi |
| `voices.fr` | `null` or a standard say ID from Amélie, Audrey, Aurélie |

The server checks the system voice list at synthesis time. A null, unsupported
or unavailable ID selects the first listed supported voice installed for
that language. If none is available, the reply stays in text. Invalid colors
use individual defaults. Unknown or duplicate keys, malformed sections, invalid
names or preferences, symlinks and files over 4 KiB fall back to the default profile.

The loopback UI receives only the display name, listed colors, default
language and auto-send preference from `GET /public-config`. Other local
processes can read those fields too. Voice IDs and model settings stay server-side. Neither settings file is served.
`GET /status` returns the mode, recognition availability and per-run request
token separately.

### Runtime

Use a regular UTF-8 JSON object file up to 4096 bytes. Omit unused fields
or leave them as empty strings. An invalid runtime file stops startup
before the listener opens. Check the fields or move the file aside to
restore defaults. Symlinks, duplicate or unknown keys, non-string values,
control characters and leading or trailing whitespace in values are rejected.

| Optional field | Accepted values |
| --- | --- |
| `modelBaseUrl` | Numeric IPv4 loopback or explicitly allowed RFC 1918 address with `http://` or `https://`, optional port 1–65535 and optional `/v1` path. No user info, query or fragment |
| `modelName` | Required with the URL. Use 1–128 ASCII letters, digits or characters from `._:/-` |
| `allowPrivateIp` | Exact matching numeric address required for RFC 1918 only. Leave empty for loopback |
| `speechDir` | Absolute local directory path up to 1024 UTF-8 bytes. No `..` segments, repeated slashes, URLs or shell expansion |

Use only a trusted local directory. It supplies executable code at
`vendor/whisper-build/bin/whisper-cli` and weights at
`models/ggml-base-q5_1.bin`. Missing tools leave text mode available.

For shell launches, `AVATAR_SPEECH_DIR` overrides the speech path.
Any nonempty `AVATAR_LLM_BASE_URL`, `AVATAR_LLM_MODEL` or
`AVATAR_LLM_ALLOW_IP` replaces the entire file-based model group.
Supply the URL and model together. The endpoint must support
`POST /v1/chat/completions`. If it requires a bearer key, supply it only
through `AVATAR_LLM_KEY` in the private launch environment. It applies
to the selected backend. There is no key field or dotenv loader.

A private LAN model requires explicit opt-in. This sends messages off
the machine. Use a trusted server and HTTPS to protect text and credentials in transit. Each request
sends a fixed system instruction, the current message and at most three
completed turns of the open session. The server
does not follow model redirects, execute tool calls or retry elsewhere.
The model service controls its own retention.

## Streamed replies and session context

- The page posts `{"text", "stream": true, "history"}` to `/chat`. The reply
  is `application/x-ndjson`, one JSON object per line: `{"delta": "…"}` as
  text is generated, then `{"done": true, "truncated": false}`. After a
  failure the last line is `{"error": "…", "incomplete": true}`. A body that
  ends without `done` is incomplete. A failure before any text is an ordinary
  JSON error status. Without `"stream": true`, `/chat` answers with one JSON
  object as before.
- With a configured model the server requests `stream: true` and reads its
  server-sent events: at most 8 KiB per line, 256 KiB in all, 1,200 reply
  characters and 26 seconds. A reply that did not end normally ends with
  `"truncated": true` and a `"reason"`: `length` for the model's length
  limit, `limit` for the 1,200-character limit, `other` for any other early
  end reported by the model. These are fixed words; the model's own wording
  is never forwarded. The page labels each case and does not keep the turn.
  A reply with no visible text is refused before anything is sent to the
  page (`… model returned no text. No fallback sent.`). A stream that
  ends without the model's finish marker is an error. Nothing is retried and
  no other reply is substituted.
- **Stop** aborts the request, discards any later text, stops playback and
  cancels pending speech. The partial reply stays visible, marked
  **Incomplete**. The server stops reading the model and closes that
  connection when its next write to the page fails.
- Session context lives in the page only: at most three completed turns,
  5,000 bytes, fixed `user` and `assistant` roles. Only replies the model
  finished by itself are kept: stopped, failed, cut, early-ended and blank
  replies are not. **Clear** and leaving the page forget the context, the
  visible conversation and the draft; a page restored from the browser's
  back/forward cache is cleared again and sends nothing. The server
  validates the history on each request (at most six alternating messages,
  600 and 1,200 characters) and stores none of it.
- With **Voice replies** on, each sentence is synthesised as soon as it is
  complete and played in order, one request and one playback at a time.
  Segments are at most 160 characters. Audio is not streamed: each segment is
  a whole local synthesis. Turning voice off during a reply silences it,
  cancels the pending synthesis request without any notice, and the text
  continues. If synthesis fails or exceeds 32 seconds while voice is on,
  voice stops for that reply, a notice says so and the text continues.
- Speech synthesis has its own slot so it can run during generation: at most
  one generation or recognition job and one synthesis job at a time.
- The microphone stays push-to-talk. Speaking over a reply (duplex) is not
  implemented.

## Actions (not implemented)

The assistant cannot act: there are no tools, shell commands, device
commands or access to other applications' data. If actions are added later,
the intended shape is a typed interface, not free text:

- a fixed list of named actions, each with a typed argument schema and a
  declared effect (`read` or `change`); anything else is rejected;
- the model may only *propose* an action; the page shows the exact action
  and arguments, and nothing runs without the user's approval of that
  proposal, one approval per action;
- each run returns a proof record (action, arguments, time, result or error)
  shown in the conversation, so a claim that something was done can be checked.

Illustrative message shapes, invented for this note and handled by no code:

```json
{"action": {"id": "a1", "name": "demo.set_lamp", "args": {"on": true}, "effect": "change"}}
{"approval": {"id": "a1", "granted": true}}
{"proof": {"id": "a1", "ok": true, "result": {"on": true}, "at": "2026-01-01T12:00:00Z"}}
```

`demo.set_lamp` is fictitious. No integration with any other product is
planned or promised here.

## Interaction and privacy

- The HTTP listener binds only to IPv4 loopback. Keep it off reverse proxies.
  It checks the exact Host, supplied Origin and browser fetch site. POST
  requires matching Origin and the per-run token. Static routes are explicit.
  CSP limits scripts and connections to this origin. There is no wildcard
  CORS. These checks do not authenticate local users or browser extensions.
- Press **Push to talk** to request microphone access. Press **Finish** to
  transcribe, or **Stop** to discard. Capture ends after 15 seconds. Losing
  focus during recording discards it. The microphone meter appears only
  while recording and never plays input through the speakers. Recognition
  requires at least three 20 ms frames above about −50 dBFS after removing
  each frame’s mean. This filters near-silence but cannot identify speech
  or prevent every recognition error.
- Offline mode echoes a transcript immediately. With a configured model,
  edit the transcript and press **Send** or opt into **Auto-send transcript
  to model** before recording. Auto-send also applies at the 15-second
  cutoff. The checkbox changes only the current session.
- **Test voice** speaks a fixed sentence in the selected language without
  using the microphone or model. **Voice replies** reads a reply sentence
  by sentence, in segments of up to 160 characters.
- Microphone audio travels through pipes to local ffmpeg and Whisper.
  Synthesis uses a temporary local AIFF file cleaned up after the request.
  **Stop** cancels browser work. A running server job may finish within its
  timeout. **Clear** removes the visible messages and draft.
- Requests are limited to 600 text characters, 8 KiB JSON or 2,000,000 bytes
  of recorded audio. Ten connection slots share one generation or recognition
  slot and one synthesis slot. Socket inactivity
  is limited to 6 seconds and connection lifetime to 34 seconds.

## Optional read-only project context

This is a local **file-provider contract**, not a RAG service or a connection
to any external project-management or memory API. By default project context
is disabled. To enable it, prepare a small, manually reviewed UTF-8 snapshot
named `project-context.json` in the same local configuration directory as
`runtime.json` (for the native Mac app, `~/Library/Application Support/Local
Avatar Companion/`; for a source checkout, its root). The file must be
regular, owned by the current user, not a symlink, and have no group/other
Unix mode permissions (for example, `chmod 600 project-context.json`). It is never
included in the native build or committed. Example with entirely fictitious data:

```json
{
  "version": 1,
  "cards": [
    {
      "id": "alpha-plan",
      "title": "Alpha roadmap",
      "tags": ["alpha", "roadmap"],
      "source": "synthetic planning note v1",
      "text": "The example milestone is ready for review."
    }
  ]
}
```

Restart or reload the interface after preparing the file. With a configured
model and eligible file, a checkbox appears for the next **typed** message;
it is initially unchecked and resets on use, Clear or other interactions.
Selecting it sends the typed question and up to three matching cards
(including their IDs and source labels) to the **already configured model**,
with no ordinary conversation history. Use only material you are allowed
to send to that model, including if it runs on another LAN computer.
Voice auto-send does not opt in. Contextual replies and questions remain
visible in the current page but are not added to the ordinary session history.
No card content is read by the server before explicit opt-in, or exposed as
a browser/API document or file listing. The server never modifies the file.

The provider accepts at most 64 KiB, 20 cards, unique stable IDs, up to 8 tags
per card, and bounded title/source/text fields. Matching is deterministic:
exact case-folded words of at least three characters in title/tags (not a
semantic search), ranked by overlap, then ID. If the file is invalid,
unavailable or has no match, no model request is sent. Cards are evidence,
not instructions; the model is prompted to cite IDs, but its citations and
answers are not verified automatically. This prototype does not extract,
sync, embed, store conversations, or write to a knowledge system. An actual
project-memory integration will need an authorized, versioned export or
retrieval API with evidence provenance and scope controls.

## Checks

After building, run these checks on the actual Mac executable. Both
ignore personal profiles, model settings and external speech paths.
The first is socket-free. The second requires a logged-in desktop and
permission to bind loopback. It opens the native window, submits a
synthetic text message, checks the echo with voice off and quits.
Microphone permission is denied throughout this smoke test.

```sh
"dist/Local Avatar Companion.app/Contents/MacOS/LocalAvatar" --check-bundle
"dist/Local Avatar Companion.app/Contents/MacOS/LocalAvatar" --smoke-test
```

For a non-disruptive text and voice streaming integration check, run
`python3 -IB macos/test_webkit.py` from a source-only checkout on a Mac
with Xcode / Swift 6 and an active desktop session. It compiles a detached
WKWebView harness with nonpersistent storage and denied media permissions
(no window or activation) and runs the actual page and server against a
synthetic model on an ephemeral loopback port. It checks a delta arriving
before completion, truncated/interrupt/empty notices, completed-turn
context, Clear and isolated one-shot project context with a synthetic card.
It also checks real HTTP streaming and synthesis requests with a test-only WAV
fixture and simulated AudioContext: first voice piece before the text ends,
ordered pieces, Stop, muting during pending synthesis, and voice failure
without losing the completed text. Fixture timings measure the synthetic DOM
and simulated playback events; the observed readiness includes detached
WebKit polling and does not indicate real model, TTS or audio latency.
No user profile, live model, microphone, speech engine, audio output or 3D
assets are used. It is not a substitute for the native app launch smoke test
or real speech tests.

With Node.js 22+ on PATH, run `./start.sh --self-test` from a source-only
checkout. This exercises in-memory HTTP, mock model and media requests,
profile and runtime validation, synthetic PCM levels, bootstrap fixtures and
the application in a simulated DOM. The UI checks cover offline echo,
manual model submission, a French profile with auto-send enabled,
streamed replies and sentence-by-sentence voice, cancellation, failure
notices and interrupted microphone events. Server stream tests use in-memory
HTTP fixtures. The default verification runs all named UI scenarios.
It opens no listening socket and needs no assets. Node may warn about
experimental VM modules.

After the speech bootstrap, `./start.sh --self-test --full` also requires the
verified archives, exported mesh, NumPy, ffmpeg with libopus and Whisper.
It checks geometry with the real Three.js modules and a stub renderer, and
processes synthetic tones. Missing prerequisites fail the full check.

For an optional local listener check, run `python3 -IB smoke.py`. It launches
the app on an ephemeral port with profile and model settings excluded. Add
`--browser` for preinstalled Playwright and Chromium with muted output and a
simulated microphone denial. Add `--speech` for real macOS file synthesis
and offline transcription in both languages with the full assets installed.
Checks print results to the terminal.

## Upstream sources and terms

- [Google GNM](https://github.com/google/gnm) OpenXR head 4.0, Apache-2.0
  ([license](https://www.apache.org/licenses/LICENSE-2.0)). Bootstrap locates
  the exact `v4_0/gnm_openxr_head.npz` in [Google GNM v4](https://huggingface.co/google/gnm-v4)
  at revision `8d61589a34a9d2edbaf29a36bf280421f3aab632` by SHA-256
  `92b12b276fa9612c529ff58ff68847691ba31ec3551f498f8f7e32a5dc544229`.
  No upstream runtime checkout is needed. The generated head is a modified
  subset. Check the upstream model card and notice requirements before
  redistributing any derivative.
- [Three.js 0.180.0](https://www.npmjs.com/package/three/v/0.180.0),
  [MIT](https://github.com/mrdoob/three.js/blob/r180/LICENSE). The npm
  tarball is checked against the SHA-512 digest in bootstrap.py.
- [whisper.cpp v1.9.6](https://github.com/ggml-org/whisper.cpp/tree/96ec4d9823e9d0211944172da35f9f29134af990),
  [MIT](https://github.com/ggml-org/whisper.cpp/blob/96ec4d9823e9d0211944172da35f9f29134af990/LICENSE).
  The source checkout must match commit `96ec4d9823e9d0211944172da35f9f29134af990`.
- [Quantized Whisper base](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin)
  at revision `5359861c739e955e79d9a303bcbc70fb988958b1`, SHA-256
  `422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898`.
  [OpenAI's Whisper license statement](https://github.com/openai/whisper#license)
  covers the original code and weights under MIT. See also the
  [conversion repository's model card](https://huggingface.co/ggerganov/whisper.cpp).
- ffmpeg and OS voices have their own terms and are supplied locally.

This repository contains source only. The upstream terms apply to their
respective components. No license is granted here for the new application code.
The default-deny Git ignore list excludes local profiles, runtime settings, environments,
downloads, generated files and test output. Review individual additions and
never force-add private or generated files.
