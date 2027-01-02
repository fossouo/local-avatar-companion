// Exercise the shipped application with simulated DOM/media, no browser or audio device.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate as tick} from 'node:timers/promises';
import vm from 'node:vm';
const full=process.argv.includes('--full');
const THREE=full ? await import('./vendor/three/build/three.module.js') : null;

const source=file=>readFileSync(new URL(file,import.meta.url));
class Element {
  children=[]; style={}; value=''; textContent=''; classList={toggle(){}};
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
  get childElementCount(){return this.children.length;}
  get firstElementChild(){return this.children[0]&&{remove:()=>{this.children.shift();}};}
  setAttribute(k,v){this[k]=v;}
  addEventListener(name,fn){this[name]=fn;}
  querySelector(){return this.span??=new Element();}
  focus(){}
}
const dom=Object.fromEntries(Array.from(source('web/index.html').toString().matchAll(/id="(\w+)"/g),m=>[m[1],new Element()]));
const document=Object.assign(new Element(),{
  documentElement:{style:{setProperty(k,v){this[k]=v;}}},
  hasFocus:()=>true,createElement:()=>new Element(),querySelector:()=>new Element(),getElementById:id=>dom[id]
});
dom.lang.value='en';
dom.input.form=new Element();
dom.head.clientWidth=490; dom.head.clientHeight=640;
const window=new Element();
window.devicePixelRatio=1;
const projectFixture=process.argv.includes('--project-context');
const modelMode=process.argv.includes('--model-fixture') || projectFixture;
const preferred=process.argv.includes('--preferred');
const initFail=process.argv.includes('--init-fail'), configError=process.argv.includes('--config-error');
const autoCancel=process.argv.includes('--auto-cancel');
const startHint=process.argv.includes('--start-hint'), noticeLang=process.argv.includes('--notice-lang');
const slowStart=process.argv.includes('--slow-start') || startHint, manualOnly=process.argv.includes('--manual-transcript');
const bodyTimeout=process.argv.includes('--body-timeout');
const enterRepeat=process.argv.includes('--enter-repeat'), lateGrant=process.argv.includes('--late-grant');
const recorderEnded=process.argv.includes('--recorder-ended'), noOnstop=process.argv.includes('--no-onstop');
const status503=process.argv.includes('--status-503'), busyHint=process.argv.includes('--busy-hint');
const inactiveEnd=process.argv.includes('--inactive-end');
const streamText=process.argv.includes('--stream'), streamVoice=process.argv.includes('--stream-voice');
// The reply body is a stream of JSON lines. By default one delta then the end; a test can
// supply its own chunks, or drive them by hand with 'manual' and feeder.push()/end().
const enc=new TextEncoder();
let script=null, feeder=null, chats=[], cancels=0, ttsFail=false, ttsHold=false, ttsPending=null, speaker;
const bytes=chunk=>typeof chunk==='string'?enc.encode(chunk):chunk;
function replyBody(signal) {
  if(hang==='body') return {getReader:()=>({cancel:async()=>{cancels++;},
    read:()=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))})};
  const ready=[], waiting=[];
  const give=item=>waiting.length?waiting.shift()(item):ready.push(item);
  if(script==='manual') feeder={push:chunk=>give({done:false,value:bytes(chunk)}),end:()=>give({done:true})};
  else {
    for(const chunk of script??['{"delta":"<img onerror=alert()>"}\n{"done":true,"truncated":false}\n']) give({done:false,value:bytes(chunk)});
    give({done:true});
  }
  return {getReader:()=>({cancel:async()=>{cancels++;},
    read:()=>ready.length?Promise.resolve(ready.shift()):new Promise(resolve=>waiting.push(resolve))})};
}
let hang=false, timers=[], start, mute=false;
const fire=ms=>timers.findLast(timer=>timer.ms===ms).fn();
let feedback=0,contexts=0, connectedMics=0, connectedMeters=0, plays=0, quiet=false, tests=[];
let micCalls=0,stops=0,choice='grant',grant,requests=[],frame,rendered,ended=0;
let recorder;
class Recorder {
  constructor(){recorder=this;}
  static isTypeSupported(){return true;}
  start(){this.state='recording';}
  stop(){
    this.state='inactive';
    if(mute) return;
    queueMicrotask(()=>{this.ondataavailable({data:new Blob(['synthetic'])});this.onstop();});
  }
}
class Audio {
  constructor(){contexts++;}
  resume(){
    if(choice==='blocked') return Promise.reject(Error());
    this.state='running';
    return Promise.resolve();
  }
  close(){contexts--;this.state='closed';return Promise.resolve();}
  createMediaStreamSource(){
    return {connect(a){connectedMics++;a.mic=true;return a;},disconnect(){connectedMics--;}};
  }
  decodeAudioData(){return Promise.resolve({});}
  createBufferSource(){return speaker={connect:a=>a, start(){plays++;},stop(){ended++;},disconnect(){}};}
  createAnalyser(){
    connectedMeters++;
    return {connect(){if(this.mic) feedback++;},
      disconnect(){connectedMeters--;},getFloatTimeDomainData(v){v.fill(this.mic ? .03 : .13);}};
  }
}
window.MediaRecorder=Recorder;
const context=vm.createContext({
  window,document,Blob,AbortSignal,AbortController,clearTimeout,console,TextDecoder,
  setTimeout:(fn,ms)=>{timers.push({fn,ms});return setTimeout(fn,ms);},
  requestAnimationFrame:cb=>{frame=cb;},matchMedia:()=>({matches:false}),
  MediaRecorder:Recorder,AudioContext:Audio,
  navigator:{mediaDevices:{async getUserMedia(opts) {
    micCalls++;
    assert.equal(opts.audio,true);assert.equal(opts.video,false);
    if(choice==='deny') throw Error();
    if(choice==='defer') await new Promise(resolve=>{grant=resolve;});
    return {getTracks:()=>[{stop(){stops++;}}]};
  }}},
  ResizeObserver:class {constructor(fn){this.fn=fn;} observe(){this.fn();}},
  async fetch(path,options){
    requests.push(path);
    if(path==='/head.json') return {json:()=>JSON.parse(source('web/head.json'))};
    if(path==='/head.bin') return {arrayBuffer:()=>Uint8Array.from(source('web/head.bin')).buffer};
    if(path==='/status' && initFail) throw Error('synthetic outage');
    if(path==='/status' && status503) return {ok:false,status:503,json:()=>({error:'Local engine busy. Try again shortly.'})};
    if(path==='/status') return {ok:true,json:()=>({mode:configError?'Configuration error':preferred?'Private LAN':modelMode?'Loopback':'Offline demo',stt:true,token:'fake',projectContextAvailable:projectFixture})};
    if(path==='/public-config' && slowStart) await new Promise(resolve=>{start=resolve;});
    if(path==='/public-config') return {ok:true,json:()=>({displayName:'Test Avatar',
      defaultLanguage:preferred?'fr':'en',preferredAutoSend:preferred,
      theme:{accent:'#abcdef',background:'#112233'},materials:{skin:'#ccddee',lips:'#556677',irises:'#123456'}})};
    assert.equal(options.headers['X-Avatar-Token'],'fake');
    if(path==='/tts') tests.push([options.headers['X-Language'], JSON.parse(options.body).text]);
    if(path==='/stt' && quiet) return {ok:false,json:()=>({error:'Audio too quiet. Move closer and try again.'})};
    if(path==='/chat') assert.ok(JSON.parse(options.body).text);
    if(hang==='abort') throw Object.assign(Error('synthetic abort, no timer'),{name:'AbortError'});
    if(path==='/tts' && ttsHold) return new Promise((resolve,reject)=>{ttsPending={resolve,reject,signal:options.signal};});
    if(path==='/tts' && ttsFail) return {ok:false,json:()=>({error:'Voice unavailable. Text is still available.'})};
    if(hang && hang!=='body') return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason)));
    if(path==='/chat') {
      const sent=JSON.parse(options.body);
      assert.equal(sent.stream,true);
      assert.deepEqual(Object.keys(sent).sort(),sent.projectContext===true?['history','projectContext','stream','text']:['history','stream','text']);
      chats.push(sent);
      return {ok:true,body:replyBody(options.signal)};
    }
    return {ok:true,json:()=>({text:'speech'}),arrayBuffer:()=>new ArrayBuffer(8)};
  }
});
class Renderer {
  setPixelRatio(){}
  setSize(){}
  render(scene,camera){rendered={face:scene.children[0].children[0],camera};}
}
let avatar;
if(full){
  const three=new vm.SyntheticModule(Object.keys(THREE),function(){
    for(const [key,value] of Object.entries(THREE)) this.setExport(key,key==='WebGLRenderer'?Renderer:value);
  },{context});
  avatar=new vm.SourceTextModule(source('web/avatar.js').toString(),{context});
  await avatar.link(name=>{assert.equal(name,'./three.module.js');return three;});
  await avatar.evaluate();
}
const app=new vm.SourceTextModule(source('web/app.js').toString(),{context,importModuleDynamically:async name=>{
  assert.equal(name,'./avatar.js'); if(!full) throw Error('No local assets'); return avatar;
}});
await app.link(()=>{throw Error();});
await app.evaluate();
await tick();
if(status503) {
  // A non-OK /status that still carries JSON must not be taken for a configuration.
  assert.equal(dom.state.textContent,'Unavailable');
  assert.equal(dom.mode.textContent,'Unavailable');
  assert.match(dom.notice.textContent,/Check your local server/);
  assert.match(dom.hint.textContent,/^Unavailable · Reload/);
  assert.equal(dom.input.disabled,true);
  assert.equal(dom.send.disabled,true);
  assert.equal(dom.talk.disabled,true);
  assert.equal(dom.thread.childElementCount,0);
  dom.input.value='hello';dom.input.oninput();dom.input.form.onsubmit({preventDefault(){}});await tick();
  assert.deepEqual(requests,['/status']);
  assert.equal(micCalls,0);
  console.log(JSON.stringify({ui:'pass',scenario:'status-503',DOM:'mock',requests}));
  process.exit(0);
}
if(startHint) {
  // While starting, the field is disabled: the hint must say so and invite nothing.
  assert.equal(dom.state.textContent,'Starting');
  assert.equal(dom.input.disabled,true);
  assert.equal(dom.talk.disabled,true);
  assert.match(dom.hint.textContent,/^Starting/);
  assert.doesNotMatch(dom.hint.textContent,/Type instead|Press once/);
  dom.lang.value='fr';dom.lang.onchange();
  assert.equal(dom.state.textContent,'Démarrage');
  assert.match(dom.hint.textContent,/^Démarrage/);
  assert.doesNotMatch(dom.hint.textContent,/Écrivez|Appuyez/);
  start();await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.hint.textContent,/^Press once to start/);
  assert.deepEqual(requests,['/status','/public-config']);
  assert.equal(micCalls,0);
  console.log(JSON.stringify({ui:'pass',scenario:'start-hint',DOM:'mock',requests}));
  process.exit(0);
}
if(slowStart) {
  // Clearing while the profile is still loading must not announce Ready early.
  assert.equal(dom.state.textContent,'Starting');
  assert.deepEqual(requests,['/status','/public-config']);
  dom.clear.onclick();
  assert.equal(dom.state.textContent,'Starting');
  assert.equal(dom.input.disabled,true);
  assert.equal(dom.send.disabled,true);
  assert.equal(dom.talk.disabled,true);
  assert.equal(dom.thread.childElementCount,0);
  start();await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(dom.input.disabled,false);
  assert.equal(dom.thread.childElementCount,1);
  assert.deepEqual(requests,['/status','/public-config']);
  assert.equal(micCalls,0);
  console.log(JSON.stringify({ui:'pass',scenario:'slow-start',DOM:'mock',requests}));
  process.exit(0);
}
if(initFail || configError) {
  // Clearing the conversation must not hide or contradict a failed start.
  // A failed /status never loads the profile, so the page keeps its initial language.
  const fr=preferred && !initFail;
  assert.equal(dom.lang.value,fr?'fr':'en');
  const word=fr?'Indisponible':'Unavailable', why=fr?/Vérifiez les réglages/:/Check your local server/;
  const reload=fr?/^Indisponible · Rechargez/:/^Unavailable · Reload/;
  assert.equal(dom.state.textContent,word);
  assert.match(dom.notice.textContent,why);
  assert.match(dom.hint.textContent,reload);
  assert.equal(dom.input.disabled,true);
  dom.clear.onclick();
  assert.equal(dom.state.textContent,word);
  assert.equal(dom.mode.textContent,word);
  assert.match(dom.notice.textContent,why);
  assert.match(dom.hint.textContent,reload);
  assert.equal(dom.thread.childElementCount,0);
  assert.equal(dom.send.disabled,true);
  assert.equal(dom.talk.disabled,true);
  assert.deepEqual(requests,initFail?['/status']:['/status','/public-config']);
  assert.equal(micCalls,0);
  console.log(JSON.stringify({ui:'pass',scenario:initFail?'init-fail':'config-error',preferred,DOM:'mock',requests}));
  process.exit(0);
}
assert.equal(dom.lang.value,preferred?'fr':'en');
assert.equal(dom.autoOption.hidden,!modelMode);
assert.equal(dom.autoSend.checked,preferred);
assert.equal(dom.micLevel.hidden,true);
assert.equal(contexts,0);
assert.equal(dom.mode.textContent,preferred?'Modèle sur le réseau privé':modelMode?'Loopback':'Offline demo');
if(preferred){
  assert.equal(dom.state.textContent,'Prêt');
  assert.equal(dom.testVoice.textContent,'Tester la voix');
  dom.lang.value='en';dom.lang.onchange();
}
assert.equal(dom.state.textContent,'Ready');
assert.equal(micCalls,0);
assert.equal(dom.displayName.textContent,'Test Avatar');
assert.equal(dom.thread.children[0].children[0].textContent,'Test Avatar');
assert.equal(document.documentElement.style['--accent'],'#abcdef');
assert.equal(document.documentElement.style['--background'],'#112233');
if(full) {
  frame(1000);
  const {face,camera}=rendered;
  assert.equal(face.material[0].color.getHexString(),'ccddee');
  assert.equal(face.geometry.index.count,35324*3);
  assert.equal(face.geometry.groups.length,10);
  assert.ok(face.geometry.attributes.normal.array.every(Number.isFinite));
  assert.ok(camera.right>.11 && camera.top>.14);
  assert.equal(face.morphTargetInfluences[3],0);
  frame(2100);frame(2210);
  assert.ok(face.morphTargetInfluences[0]>.9);
} else {
  assert.match(dom.visual.textContent,/3D unavailable/);
}
const click=()=>dom.talk.click({isTrusted:true});
const none=path=>assert.deepEqual(requests.filter(p=>p===path),[]);
const say=text=>{dom.input.value=text;dom.input.oninput();dom.input.form.onsubmit({preventDefault(){}});return tick();};
const feed=chunk=>{feeder.push(chunk);return tick();};
const last=()=>dom.thread.children.at(-1);
const END='{"done":true,"truncated":false}\n';
if(projectFixture) {
  assert.equal(dom.projectOption.hidden,false);
  assert.equal(dom.projectContext.checked,false);
  assert.equal(dom.projectContext.disabled,false);
  await say('normal');
  assert.equal(chats[0].projectContext,undefined);
  dom.projectContext.checked=true;
  await say('alpha plan');
  assert.equal(chats[1].projectContext,true);
  assert.deepEqual(chats[1].history,[]);
  assert.equal(dom.projectContext.checked,false);
  assert.match(dom.thread.children.at(-1).children.at(-1).textContent,/Not remembered/);
  await say('follow up');
  assert.equal(chats[2].projectContext,undefined);
  assert.deepEqual(chats[2].history.map(x=>x.content),['normal','<img onerror=alert()>']);
  dom.projectContext.checked=true;
  dom.clear.onclick();
  assert.equal(dom.projectContext.checked,false);
  await say('after clear');
  assert.deepEqual(chats[3].history,[]);
  assert.equal(chats[3].projectContext,undefined);
  assert.equal(micCalls,0);
  console.log(JSON.stringify({ui:'pass',scenario:'project-context',DOM:'mock',requests}));
  process.exit(0);
}
if(streamText) {
  // The reply appears while it is generated, and only completed turns are remembered.
  script='manual';
  await say('hello');
  assert.equal(dom.state.textContent,'Thinking');
  assert.equal(dom.thread.childElementCount,2);
  assert.deepEqual(chats[0],{text:'hello',stream:true,history:[]});
  await feed('{"delta":"Bon"}\n');
  assert.equal(dom.thread.childElementCount,3);
  assert.equal(last().children[1].textContent,'Bon');
  assert.equal(dom.state.textContent,'Replying');
  assert.equal(dom.stop.disabled,false);
  assert.equal(dom.input.disabled,true);
  assert.match(dom.hint.textContent,/^Working · Stop to cancel/);
  // One line cut inside a two-byte and inside a four-byte character.
  const line=enc.encode('{"delta":"jour é😀"}\n'), accent=line.indexOf(0xc3)+1, emoji=line.indexOf(0xf0)+2;
  await feed(line.slice(0,accent));
  assert.equal(last().children[1].textContent,'Bon');
  await feed(line.slice(accent,emoji));
  assert.equal(last().children[1].textContent,'Bon');
  await feed(line.slice(emoji));
  assert.equal(last().children[1].textContent,'Bonjour é😀');
  assert.equal(dom.state.textContent,'Replying');
  await feed('{"delta":" !"}\n'+END);
  assert.equal(last().children[1].textContent,'Bonjour é😀 !');
  assert.equal(last().children.length,2);
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(dom.notice.textContent,'');
  assert.equal(cancels,1);
  // The next turn carries the completed one, with fixed roles.
  script=null;
  await say('again');
  assert.deepEqual(chats[1].history,[{role:'user',content:'hello'},{role:'assistant',content:'Bonjour é😀 !'}]);
  assert.equal(dom.state.textContent,'Ready');
  // A failure after some text leaves it visible, labelled incomplete, and not remembered.
  for(const broken of [['{"delta":"Half"}\n','{"error":"x","incomplete":true}\n'],['{"delta":"Half"}\n'],
      ['{"delta":"Half"}\n{broken\n'],['{"delta":"Half"}\n{"done":true'],['{"delta":"Half"}\n{"other":1}\n']]) {
    script=broken;
    await say('fails');
    assert.equal(dom.state.textContent,'Ready');
    assert.equal(last().children[1].textContent,'Half');
    assert.equal(last().children[2].textContent,'Incomplete');
    assert.match(dom.notice.textContent,/^Reply interrupted: the text shown is incomplete/);
  }
  dom.lang.value='fr';dom.lang.onchange();
  assert.match(dom.notice.textContent,/^Réponse interrompue : le texte affiché est incomplet/);
  dom.lang.value='en';dom.lang.onchange();
  // A reply with no visible text is not a turn: the next turn works and carries no blank entry.
  script=['{"delta":" "}\n{"delta":"\\n\\t"}\n'+END];
  await say('blank');
  script=null;
  await say('after blank');
  assert.equal(last().children[1].textContent,'<img onerror=alert()>');
  assert.deepEqual(chats.at(-1).history.map(turn=>turn.content),['hello','Bonjour é😀 !','again','<img onerror=alert()>']);
  for(const blank of [[END],['{"delta":""}\n'+END],['{"delta":" "}\n{"delta":"\\n\\t"}\n'+END]]) {
    const size=dom.thread.childElementCount;
    script=blank;
    await say('empty');
    assert.equal(dom.thread.childElementCount,size+1);
    assert.equal(last().className,'message you');
    assert.match(dom.notice.textContent,/^The model returned no text\. Nothing was added to the session memory/);
    assert.equal(dom.state.textContent,'Ready');
  }
  dom.lang.value='fr';dom.lang.onchange();
  assert.match(dom.notice.textContent,/^Le modèle n’a renvoyé aucun texte/);
  dom.lang.value='en';dom.lang.onchange();
  // A reply that did not end normally says which limit or why, and is not remembered as a turn.
  const model=['Cut at the model’s length limit',/^Reply cut at the model’s length limit\. It is not kept in the session memory/];
  const local=['Cut at the 1,200-character limit',/^Reply cut at the 1,200-character limit\. It is not kept in the session memory/];
  const other=['Ended early by the model',/^The model ended this reply early for another reason\. It may be incomplete and is not kept/];
  for(const [end,[label,note]] of [['"truncated":true,"reason":"length"',model],['"truncated":true,"reason":"limit"',local],
      ['"truncated":true,"reason":"other"',other],['"truncated":true',other],['"truncated":true,"reason":"<b>"',other],
      ['"truncated":true,"reason":5',other]]) {
    script=['{"delta":"Long"}\n{"done":true,'+end+'}\n'];
    await say('long');
    assert.equal(chats.at(-1).history.length,6);
    assert.ok(chats.at(-1).history.every(turn=>turn.content!=='Long' && turn.content.trim()));
    assert.equal(last().children[1].textContent,'Long');
    assert.equal(last().children.length,3);
    assert.equal(last().children[2].textContent,label);
    assert.match(dom.notice.textContent,note);
    assert.equal(dom.state.textContent,'Ready');
  }
  dom.lang.value='fr';dom.lang.onchange();
  assert.match(dom.notice.textContent,/^Le modèle a terminé cette réponse plus tôt pour une autre raison/);
  dom.lang.value='en';dom.lang.onchange();
  // Bounded: three turns at most, oldest dropped first, and a byte budget.
  script=null;
  await say('four');await say('five');
  assert.ok(chats.slice(-2).every(sent=>sent.history.every(turn=>turn.content!=='Long')));
  assert.deepEqual(chats.at(-1).history.map(turn=>turn.role),['user','assistant','user','assistant','user','assistant']);
  assert.equal(chats.at(-1).history[0].content,'again');
  script=['{"delta":"'+'é'.repeat(1200)+'"}\n'+END];
  await say('big');await say('big');await say('big');
  script=null;
  await say('after');
  assert.equal(dom.thread.childElementCount,40);
  assert.equal(dom.notice.textContent,'');
  assert.deepEqual(chats.slice(-4).map(sent=>sent.text),['big','big','big','after']);
  assert.ok(enc.encode(JSON.stringify(chats.at(-1).history)).length<=5000);
  assert.equal(chats.at(-1).history.length,4);
  // Stop during generation: immediate, labelled, nothing shown or sent afterwards.
  script='manual';
  await say('stop me');
  await feed('{"delta":"Par"}\n');
  const known=chats.at(-1).history, count=requests.length, size=dom.thread.childElementCount, bubble=last();
  dom.stop.onclick();
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(bubble.children[2].textContent,'Incomplete');
  await feed('{"delta":"tial, late"}\n'+END);
  assert.equal(bubble.children[1].textContent,'Par');
  assert.equal(bubble.children.length,3);
  assert.equal(dom.thread.childElementCount,size);
  assert.equal(requests.length,count);
  assert.equal(dom.notice.textContent,'');
  await say('silent');
  dom.stop.onclick();
  await feed('{"delta":"late"}\n'+END);
  assert.equal(last().className,'message you');
  script=null;
  await say('next');
  assert.deepEqual(chats.at(-1).history,known);
  // Clear and leaving the page both empty the session context.
  dom.clear.onclick();
  await say('fresh');
  assert.deepEqual(chats.at(-1).history,[]);
  await say('kept');
  assert.equal(chats.at(-1).history.length,2);
  // Leaving the page forgets the visible conversation and the draft too, so a page restored
  // from the back/forward cache shows nothing old; restoring it sends and starts nothing.
  dom.input.value='unsent draft';dom.input.oninput();
  const quietBefore=requests.length;
  window.pagehide({persisted:true});
  assert.equal(dom.thread.childElementCount,1);
  assert.match(dom.thread.children[0].children[1].textContent,/^Type a message to try the offline demo/);
  assert.equal(dom.input.value,'');
  dom.input.value='restored draft';
  window.pageshow({persisted:true});
  assert.equal(dom.input.value,'');
  assert.equal(dom.thread.childElementCount,1);
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(dom.notice.textContent,'');
  assert.equal(dom.send.disabled,true);
  await tick();
  assert.equal(requests.length,quietBefore);
  // An ordinary first display is left alone.
  dom.input.value='typed';
  window.pageshow({persisted:false});
  assert.equal(dom.input.value,'typed');
  dom.input.value='';dom.input.oninput();
  // A reply still arriving when the page is left is dropped with the rest.
  script='manual';
  await say('leaving');
  await feed('{"delta":"Half"}\n');
  window.pagehide({persisted:true});
  await feed('{"delta":" late"}\n'+END);
  assert.equal(dom.thread.childElementCount,1);
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(dom.notice.textContent,'');
  script=null;
  await say('reopened');
  assert.deepEqual(chats.at(-1).history,[]);
  none('/tts');none('/stt');
  assert.equal(micCalls,0);
  assert.equal(contexts,0);
  console.log(JSON.stringify({ui:'pass',scenario:'stream',DOM:'mock',chatPosts:chats.length,ttsPosts:0}));
  process.exit(0);
}
if(streamVoice) {
  // Voice follows the text sentence by sentence, in order, and stops at once.
  const said=()=>tests.map(([,text])=>text);
  const over=()=>{speaker.onended();return tick();};
  dom.voice.checked=true;dom.voice.onchange();
  script='manual';
  await say('speak');
  await feed('{"delta":"First sentence. Sec"}\n');
  assert.deepEqual(said(),['First sentence.']);
  assert.equal(plays,1);
  assert.equal(dom.state.textContent,'Speaking');
  assert.equal(last().children[1].textContent,'First sentence. Sec');
  await feed('{"delta":"ond one! Third"}\n');
  assert.deepEqual(said(),['First sentence.']);
  await over();
  assert.deepEqual(said(),['First sentence.','Second one!']);
  assert.equal(plays,2);
  await feed(END);
  assert.equal(dom.state.textContent,'Speaking');
  assert.deepEqual(said(),['First sentence.','Second one!']);
  await over();
  assert.deepEqual(said(),['First sentence.','Second one!','Third']);
  assert.equal(dom.state.textContent,'Speaking');
  await over();
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(plays,3);
  assert.equal(ended,0);
  assert.equal(contexts,0);
  assert.equal(connectedMeters,0);
  // Stop during generation and playback: silence now, no further synthesis, no late text.
  await say('stop');
  await feed('{"delta":"One. Two. Thr"}\n');
  assert.equal(plays,4);
  assert.equal(said().length,4);
  dom.stop.onclick();
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(ended,1);
  await feed('{"delta":"ee."}\n'+END);
  assert.equal(said().length,4);
  assert.equal(plays,4);
  assert.equal(last().children[1].textContent,'One. Two. Thr');
  assert.equal(last().children[2].textContent,'Incomplete');
  assert.equal(contexts,0);
  assert.equal(connectedMeters,0);
  // A long sentence is voiced in pieces the synthesis contract accepts.
  script=['{"delta":"'+'word '.repeat(50)+'"}\n'+END];
  await say('long');
  assert.equal(said().length,5);
  assert.ok(said().at(-1).length<=160);
  await over();
  assert.equal(said().length,6);
  assert.equal(said().slice(4).join(' '),'word '.repeat(50).trim());
  await over();
  assert.equal(dom.state.textContent,'Ready');
  // Turning voice off mid-reply silences it and keeps the text arriving.
  script='manual';
  await say('mute');
  await feed('{"delta":"One. "}\n');
  assert.equal(dom.state.textContent,'Speaking');
  dom.voice.checked=false;dom.voice.onchange();
  assert.equal(dom.voice.disabled,true,'mute during playback locks voice immediately');
  assert.equal(ended,2);
  await tick();
  assert.equal(dom.state.textContent,'Replying');
  await feed('{"delta":"More text."}\n'+END);
  assert.equal(said().length,7);
  assert.equal(last().children[1].textContent,'One. More text.');
  assert.equal(last().children.length,2);
  assert.equal(dom.state.textContent,'Ready');
  // A voice failure stops the voice, says so, and the text still completes.
  dom.voice.checked=true;dom.voice.onchange();
  ttsFail=true;
  await say('voiceless');
  await feed('{"delta":"One. Two."}\n');
  assert.match(dom.notice.textContent,/^Voice unavailable/);
  assert.equal(dom.state.textContent,'Replying');
  assert.equal(said().length,8);
  await feed('{"delta":" Three."}\n'+END);
  assert.equal(said().length,8);
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(last().children[1].textContent,'One. Two. Three.');
  assert.equal(last().children.length,2);
  assert.match(dom.notice.textContent,/^Voice unavailable/);
  // A synthesis still pending when voice is turned off ends silently, whatever its outcome:
  // no late notice, no playback, and the text is left alone.
  ttsFail=false;ttsHold=true;
  const refused={ok:false,json:()=>({error:'Voice unavailable. Text is still available.'})};
  const audio={ok:true,arrayBuffer:()=>new ArrayBuffer(8)};
  for(const outcome of [held=>held.reject(Error('synthetic late failure')),held=>held.resolve(refused),
      held=>held.resolve(audio),()=>fire(32000)]) {
    dom.voice.checked=true;dom.voice.onchange();
    const played=plays;
    ttsPending=null;
    await say('late voice');
    await feed('{"delta":"One. "}\n');
    assert.ok(ttsPending);
    assert.equal(dom.notice.textContent,'');
    dom.voice.checked=false;dom.voice.onchange();
    // While synthesis is still pending, the user must not be offered a re-enable
    // control that cannot take effect during this reply. Restore it only on Ready.
    assert.equal(dom.voice.disabled,true,'mute must lock voice control synchronously');
    assert.equal(dom.voice.checked,false);
    outcome(ttsPending);
    await tick();
    assert.equal(dom.notice.textContent,'');
    assert.equal(dom.state.textContent,'Replying');
    assert.equal(ttsPending.signal.aborted,true);
    assert.equal(dom.voice.disabled,true,'late synthesis outcome cannot re-enable voice');
    await feed('{"delta":"More text."}\n'+END);
    assert.equal(last().children[1].textContent,'One. More text.');
    assert.equal(last().children.length,2);
    assert.equal(dom.state.textContent,'Ready');
    assert.equal(dom.voice.disabled,false,'next reply can enable voice again');
    assert.equal(dom.notice.textContent,'');
    assert.equal(plays,played);
  }
  // With voice still on, the same late failure is reported and the text still completes.
  dom.voice.checked=true;dom.voice.onchange();
  ttsPending=null;
  await say('voice on');
  await feed('{"delta":"One. "}\n');
  ttsPending.resolve(refused);
  await tick();
  assert.match(dom.notice.textContent,/^Voice unavailable/);
  await feed('{"delta":"More text."}\n'+END);
  assert.equal(last().children[1].textContent,'One. More text.');
  assert.equal(dom.state.textContent,'Ready');
  // A text truncation and a synthesis failure on the same reply must both stay visible,
  // regardless of which terminal event arrives first. No fragment enters the memory.
  dom.clear.onclick();
  dom.voice.checked=false;dom.voice.onchange();
  script=['{"delta":"Completed answer."}\n'+END];
  await say('completed');
  const known=[{role:'user',content:'completed'},{role:'assistant',content:'Completed answer.'}];
  const voiceEn=/Voice unavailable\. Text is still available\./;
  const voiceFr=/Voix indisponible\. Le texte reste disponible\./;
  for(const [why,en,fr] of [
      ['length',/Reply cut at the model’s length limit\. It is not kept in the session memory\./,/Réponse coupée à la limite de longueur du modèle\. Elle n’est pas gardée dans la mémoire de session\./],
      ['limit',/Reply cut at the 1,200-character limit\. It is not kept in the session memory\./,/Réponse coupée à la limite de 1 200 caractères\. Elle n’est pas gardée dans la mémoire de session\./],
      ['other',/The model ended this reply early for another reason\. It may be incomplete and is not kept in the session memory\./,/Le modèle a terminé cette réponse plus tôt pour une autre raison\. Elle peut être incomplète et n’est pas gardée dans la mémoire de session\./]
    ]) {
    for(const early of [false,true]) {
      dom.voice.checked=true;dom.voice.onchange();
      script='manual';ttsPending=null;
      await say('dual-failure');
      assert.deepEqual(chats.at(-1).history,known);
      await feed('{"delta":"Partial answer. "}\n');
      assert.ok(ttsPending);
      if(early) {ttsPending.resolve(refused);await tick();}
      await feed(JSON.stringify({done:true,truncated:true,reason:why})+'\n');
      if(!early) {ttsPending.resolve(refused);await tick();}
      assert.equal(dom.state.textContent,'Ready');
      assert.equal(last().children[1].textContent,'Partial answer. ');
      assert.equal(last().children.length,3);
      assert.match(dom.notice.textContent,en,'text truncation explanation must survive a late voice failure');
      assert.match(dom.notice.textContent,voiceEn,'voice failure explanation must survive a late text truncation');
      dom.lang.value='fr';dom.lang.onchange();
      assert.match(dom.notice.textContent,fr);assert.match(dom.notice.textContent,voiceFr);
      dom.lang.value='en';dom.lang.onchange();
      assert.match(dom.notice.textContent,en);assert.match(dom.notice.textContent,voiceEn);
    }
  }
  // Incomplete model stream after speech error: same dual notice, and context unchanged.
  dom.voice.checked=true;dom.voice.onchange();script='manual';ttsPending=null;
  await say('interrupted');
  assert.deepEqual(chats.at(-1).history,known);
  await feed('{"delta":"Interrupted answer."}\n');
  ttsPending.resolve(refused);await tick();
  await feed('{"error":"local failure","incomplete":true}\n');
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(last().children[2].textContent,'Incomplete');
  assert.match(dom.notice.textContent,/Reply interrupted: the text shown is incomplete\./);
  assert.match(dom.notice.textContent,voiceEn);
  // A successful next reply clears stale notices, and Clear forgets both old explanations and history.
  ttsHold=false;dom.voice.checked=false;dom.voice.onchange();script=null;
  await say('next');
  assert.deepEqual(chats.at(-1).history,known);
  assert.equal(dom.notice.textContent,'');
  dom.clear.onclick();
  assert.equal(dom.notice.textContent,'');
  await say('after clear');
  assert.deepEqual(chats.at(-1).history,[]);
  none('/stt');
  assert.equal(micCalls,0);
  assert.equal(contexts,0);
  assert.equal(connectedMeters,0);
  assert.equal(feedback,0);
  console.log(JSON.stringify({ui:'pass',scenario:'stream-voice',DOM:'mock',ttsPosts:said().length,plays,audioStops:ended}));
  process.exit(0);
}
if(enterRepeat) {
  // A held Enter repeating into the freshly focused transcript is not a decision to send.
  assert.ok(modelMode && !preferred);
  dom.input.form.requestSubmit=()=>dom.input.form.onsubmit({preventDefault(){}});
  let prevented=0;
  const enter=repeat=>{dom.input.onkeydown({key:'Enter',repeat,preventDefault(){prevented++;}});return tick();};
  await click();await click();await tick();
  assert.equal(dom.input.value,'speech');
  assert.match(dom.hint.textContent,/Transcript ready/);
  await enter(true);await enter(true);await enter(true);
  none('/chat');
  assert.equal(prevented,3);
  assert.equal(dom.input.value,'speech');
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.hint.textContent,/Transcript ready/);
  await enter(false);
  assert.equal(requests.filter(p=>p==='/chat').length,1);
  console.log(JSON.stringify({ui:'pass',scenario:'enter-repeat',DOM:'mock',chatPostsBeforeFreshEnter:0,chatPosts:1}));
  process.exit(0);
}
if(lateGrant) {
  // Focus lost while the permission is pending cancels the request, even if focus is back before the grant.
  choice='defer';const waiting=click();await tick();
  assert.equal(dom.micState.textContent,'Mic pending');
  window.blur();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,/^Microphone request cancelled because this window was no longer in front/);
  assert.equal(document.hasFocus(),true);
  grant();await waiting;await tick();
  assert.equal(stops,1);
  assert.equal(recorder,undefined);
  assert.equal(dom.micState.textContent,'Mic off');
  assert.equal(dom.micLevel.hidden,true);
  assert.equal(connectedMics,0);
  assert.equal(contexts,0);
  none('/stt');none('/chat');
  choice='grant';await click();
  assert.equal(dom.micState.textContent,'Mic on');
  dom.stop.onclick();
  assert.equal(stops,micCalls);
  console.log(JSON.stringify({ui:'pass',scenario:'late-grant',DOM:'mock',syntheticMicRequests:micCalls,sttPosts:0,chatPosts:0}));
  process.exit(0);
}
if(recorderEnded) {
  // A recorder that stops by itself is not a Finish: nothing is transcribed or sent.
  await click();
  assert.equal(dom.micState.textContent,'Mic on');
  recorder.state='inactive';recorder.onstop();await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,/^Recording stopped unexpectedly/);
  dom.lang.value='fr';dom.lang.onchange();
  assert.match(dom.notice.textContent,/^L’enregistrement s’est arrêté/);
  dom.lang.value='en';dom.lang.onchange();
  none('/stt');none('/chat');
  assert.equal(stops,micCalls);
  assert.equal(connectedMics,0);
  assert.equal(contexts,0);
  await click();await click();await tick();
  assert.equal(requests.filter(p=>p==='/stt').length,1);
  console.log(JSON.stringify({ui:'pass',scenario:'recorder-ended',DOM:'mock',sttPostsAfterUnexpectedStop:0,sttPostsAfterFinish:1}));
  process.exit(0);
}
if(inactiveEnd) {
  // A recorder already inactive before the end is requested was not ended by Finish or by the 15 s limit.
  const unexpected=/^Recording stopped unexpectedly/;
  const sent=()=>requests.filter(p=>p==='/stt' || p==='/chat').length;
  await click();
  assert.equal(dom.micState.textContent,'Mic on');
  recorder.state='inactive';
  fire(15000);await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,unexpected);
  assert.equal(sent(),0);
  recorder.onstop();await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(sent(),0);
  await click();
  recorder.state='inactive';
  await click();await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,unexpected);
  assert.equal(sent(),0);
  await click();
  recorder.state='inactive';recorder.onstop();await tick();
  assert.match(dom.notice.textContent,unexpected);
  assert.equal(sent(),0);
  assert.equal(stops,micCalls);
  assert.equal(connectedMics,0);
  assert.equal(contexts,0);
  // Controls: a normal Finish and the regular 15 s limit still transcribe.
  await click();await click();await tick();
  assert.equal(requests.filter(p=>p==='/stt').length,1);
  assert.equal(dom.state.textContent,'Ready');
  await click();
  fire(15000);await tick();
  assert.equal(requests.filter(p=>p==='/stt').length,2);
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(dom.notice.textContent,'');
  assert.equal(stops,micCalls);
  console.log(JSON.stringify({ui:'pass',scenario:'inactive-end',DOM:'mock',sentAfterInactiveEnd:0,sttPostsAfterControls:2}));
  process.exit(0);
}
if(noOnstop) {
  // A recorder that never reports its stop must not leave Transcribing hanging.
  mute=true;
  await click();await click();await tick();
  assert.equal(dom.state.textContent,'Transcribing');
  assert.equal(dom.stop.disabled,false);
  assert.equal(timers.at(-1).ms,5000);
  timers.at(-1).fn();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,/^Recording could not be finalised/);
  dom.lang.value='fr';dom.lang.onchange();
  assert.match(dom.notice.textContent,/^L’enregistrement n’a pas pu être finalisé/);
  dom.lang.value='en';dom.lang.onchange();
  recorder.onstop();await tick();
  assert.equal(dom.state.textContent,'Ready');
  none('/stt');none('/chat');
  assert.equal(stops,micCalls);
  assert.equal(connectedMics,0);
  assert.equal(contexts,0);
  mute=false;
  await click();await click();await tick();
  assert.equal(requests.filter(p=>p==='/stt').length,1);
  console.log(JSON.stringify({ui:'pass',scenario:'no-onstop',DOM:'mock',sttPostsAfterBound:0,sttPostsAfterFinish:1}));
  process.exit(0);
}
if(busyHint) {
  // While a task runs, Push to talk is disabled: the hint must point to Stop, not to an unavailable action.
  choice='defer';const waiting=click();await tick();
  assert.equal(dom.talk.disabled,true);
  assert.match(dom.hint.textContent,/^Waiting for microphone permission · Stop to cancel/);
  dom.stop.onclick();grant();await waiting;
  assert.match(dom.hint.textContent,/^Press once to start/);
  hang=true;
  const send=()=>{dom.input.value='hello';dom.input.oninput();dom.input.form.onsubmit({preventDefault(){}});return tick();};
  await send();
  assert.equal(dom.state.textContent,'Thinking');
  assert.equal(dom.talk.disabled,true);
  assert.equal(dom.stop.disabled,false);
  assert.match(dom.hint.textContent,/^Working · Stop to cancel/);
  dom.stop.onclick();
  const working=(name,hint)=>{
    assert.equal(dom.state.textContent,name);
    assert.equal(dom.talk.disabled,true);
    assert.equal(dom.stop.disabled,false);
    assert.match(dom.hint.textContent,hint);
    dom.stop.onclick();
  };
  choice='grant';
  await click();await click();await tick();
  working('Transcribing',/^Working · Stop to cancel/);
  dom.testVoice.click({isTrusted:true});await tick();
  working('Preparing voice',/^Working · Stop to cancel/);
  hang=false;
  dom.testVoice.click({isTrusted:true});await tick();
  working('Speaking',/^Working · Stop to cancel/);
  assert.equal(ended,1);
  assert.match(dom.hint.textContent,/^Press once to start/);
  hang=true;
  dom.lang.value='fr';dom.lang.onchange();
  await send();
  assert.match(dom.hint.textContent,/^En cours · Arrêter pour annuler/);
  dom.stop.onclick();
  await click();await click();await tick();
  working('Transcription',/^En cours · Arrêter pour annuler/);
  dom.testVoice.click({isTrusted:true});await tick();
  working('Préparation de la voix',/^En cours · Arrêter pour annuler/);
  hang=false;
  dom.testVoice.click({isTrusted:true});await tick();
  working('Lecture',/^En cours · Arrêter pour annuler/);
  hang=true;
  assert.match(dom.hint.textContent,/^Appuyez pour lancer/);
  choice='defer';const again=click();await tick();
  assert.match(dom.hint.textContent,/^En attente de l’autorisation du micro · Arrêter pour annuler/);
  dom.stop.onclick();grant();await again;
  assert.equal(stops,micCalls);
  console.log(JSON.stringify({ui:'pass',scenario:'busy-hint',DOM:'mock',syntheticMicRequests:micCalls}));
  process.exit(0);
}
if(noticeLang) {
  // Switching language keeps the reason of the last error or cancellation and re-renders it, with no new action.
  const before=()=>requests.length+':'+micCalls;
  const both=(en,fr)=>{
    const seen=before();
    assert.match(dom.notice.textContent,en);
    dom.lang.value='fr';dom.lang.onchange();
    assert.match(dom.notice.textContent,fr);
    dom.lang.value='en';dom.lang.onchange();
    assert.match(dom.notice.textContent,en);
    assert.equal(before(),seen);
    assert.equal(dom.state.textContent,'Ready');
  };
  await click();window.blur();
  both(/^Microphone turned off because/,/^Micro coupé, car/);
  document.hasFocus=()=>false;await click();document.hasFocus=()=>true;
  both(/^Microphone request cancelled because/,/^Demande de micro annulée, car/);
  choice='deny';await click();
  both(/^Microphone denied/,/^Micro refusé/);
  choice='blocked';await click();
  both(/^Microphone level unavailable/,/^Niveau du micro indisponible/);
  choice='grant';quiet=true;
  await click();await click();await tick();
  both(/^Audio too quiet/,/^Son trop faible/);
  choice='blocked';dom.testVoice.click({isTrusted:true});await tick();
  both(/^Audio blocked/,/^Audio bloqué/);
  choice='grant';
  await click();
  assert.equal(dom.micState.textContent,'Mic on');
  recorder.ondataavailable({data:{size:2000001}});await tick();
  both(/^Audio too large/,/^Audio trop long/);
  await click();
  assert.equal(dom.micState.textContent,'Mic on');
  recorder.onerror();await tick();
  both(/^Recording failed/,/^Échec de l’enregistrement/);
  assert.equal(dom.micState.textContent,'Mic off');
  quiet=false;hang=true;
  dom.input.value='hello';dom.input.oninput();dom.input.form.onsubmit({preventDefault(){}});await tick();
  fire(32000);await tick();
  both(/^Local request cancelled after 32 s\. Try again\.$/,/^Requête locale annulée après 32 s\. Réessayez\.$/);
  hang='abort';
  dom.input.value='hello';dom.input.oninput();dom.input.form.onsubmit({preventDefault(){}});await tick();
  both(/^Local request failed/,/^Échec de la requête locale/);
  hang=false;choice='defer';
  const waiting=click();await tick();
  fire(30000);
  both(/no answer within 30 s/,/aucune réponse en 30 s/);
  grant();await waiting;
  // An explicit Clear removes the reason for good; a later switch must not bring it back.
  dom.clear.onclick();
  assert.equal(dom.notice.textContent,'');
  dom.lang.value='fr';dom.lang.onchange();
  assert.equal(dom.notice.textContent,'');
  assert.equal(requests.filter(p=>p==='/chat').length,2);
  assert.equal(requests.filter(p=>p==='/stt').length,1);
  assert.equal(requests.filter(p=>p==='/tts').length,1);
  assert.equal(plays,0);
  assert.equal(stops,micCalls-1);
  assert.equal(connectedMics,0);
  assert.equal(contexts,0);
  console.log(JSON.stringify({ui:'pass',scenario:'notice-lang',DOM:'mock',syntheticMicRequests:micCalls,sttPosts:1,chatPosts:2}));
  process.exit(0);
}
if(bodyTimeout) {
  // Headers arrive but the body never does: the same 32 s timer cancels, and the notice must not claim "no reply".
  hang='body';
  const send=()=>{dom.input.value='hello';dom.input.oninput();dom.input.form.onsubmit({preventDefault(){}});return tick();};
  await send();
  assert.equal(dom.state.textContent,'Thinking');
  fire(32000);await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.equal(dom.notice.textContent,'Local request cancelled after 32 s. Try again.');
  dom.lang.value='fr';dom.lang.onchange();
  await send();
  fire(32000);await tick();
  assert.equal(dom.state.textContent,'Prêt');
  assert.equal(dom.notice.textContent,'Requête locale annulée après 32 s. Réessayez.');
  assert.equal(requests.filter(p=>p==='/chat').length,2);
  assert.equal(micCalls,0);
  assert.equal(contexts,0);
  console.log(JSON.stringify({ui:'pass',scenario:'body-timeout',DOM:'mock',chatPosts:2,syntheticMicRequests:micCalls}));
  process.exit(0);
}
if(manualOnly) {
  // Manual transcript alone: ready to review in both languages, nothing reaches /chat before Send.
  assert.ok(modelMode && !preferred);
  await click();await click();await tick();
  assert.equal(dom.input.value,'speech');
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.hint.textContent,/Transcript ready/);
  dom.lang.value='fr';dom.lang.onchange();
  assert.match(dom.hint.textContent,/Transcription prête/);
  dom.lang.value='en';dom.lang.onchange();
  dom.input.value='speech, edited';dom.input.oninput();
  assert.match(dom.hint.textContent,/Transcript ready/);
  dom.input.value='';dom.input.oninput();
  dom.input.value='typed';dom.input.oninput();
  assert.match(dom.hint.textContent,/Send or clear your draft/);
  assert.deepEqual(requests.filter(p=>p==='/chat'),[]);
  dom.input.form.onsubmit({preventDefault(){}});
  await tick();
  assert.equal(requests.filter(p=>p==='/chat').length,1);
  assert.doesNotMatch(dom.hint.textContent,/Transcript ready/);
  console.log(JSON.stringify({ui:'pass',scenario:'manual-transcript',DOM:'mock',syntheticMicRequests:micCalls,
    sttPosts:requests.filter(p=>p==='/stt').length,chatPostsBeforeSend:0}));
  process.exit(0);
}
if(autoCancel) {
  // Each automatic cancellation keeps its timing and effect, and now says why.
  const front=/Microphone request cancelled because this window was no longer in front/;
  const cut=/Microphone turned off because this window was no longer in front/;
  choice='defer';const waiting=click();await tick();
  fire(30000);
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,/30 s/);
  grant();await waiting;
  assert.equal(stops,1);
  choice='grant';document.hasFocus=()=>false;
  await click();
  assert.equal(micCalls,1);
  assert.match(dom.notice.textContent,front);
  document.hasFocus=()=>true;
  await click();
  assert.equal(dom.micState.textContent,'Mic on');
  assert.equal(dom.notice.textContent,'');
  document.hidden=true;document.visibilitychange();document.hidden=false;
  assert.equal(dom.micState.textContent,'Mic off');
  assert.match(dom.notice.textContent,cut);
  hang=true;
  const send=()=>{dom.input.value='hello';dom.input.oninput();dom.input.form.onsubmit({preventDefault(){}});return tick();};
  await send();
  assert.equal(dom.state.textContent,'Thinking');
  document.hidden=true;document.visibilitychange();document.hidden=false;
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,/window was hidden/);
  await send();
  fire(32000);await tick();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,/32 s/);
  hang='abort';
  await send();
  assert.equal(dom.state.textContent,'Ready');
  assert.match(dom.notice.textContent,/Local request failed/);
  hang=false;
  await send();
  dom.stop.onclick();
  assert.equal(dom.notice.textContent,'');
  window.blur();document.keydown({key:'Escape'});
  assert.equal(dom.notice.textContent,'');
  dom.lang.value='fr';dom.lang.onchange();
  await click();
  window.blur();
  assert.match(dom.notice.textContent,/^Micro coupé, car cette fenêtre n’était plus au premier plan/);
  document.hasFocus=()=>false;
  await click();
  assert.match(dom.notice.textContent,/^Demande de micro annulée, car cette fenêtre n’était plus au premier plan/);
  document.hasFocus=()=>true;
  assert.ok(!requests.includes('/stt'));
  assert.equal(requests.filter(p=>p==='/chat').length,4);
  assert.equal(stops,micCalls);
  assert.equal(connectedMics,0);
  assert.equal(connectedMeters,0);
  assert.equal(contexts,0);
  console.log(JSON.stringify({ui:'pass',scenario:'auto-cancel',modelMode,DOM:'mock',syntheticMicRequests:micCalls,
    sttPosts:0,chatPosts:4}));
  process.exit(0);
}
await dom.talk.click({isTrusted:false});
assert.equal(micCalls,0);
choice='blocked';await click();
assert.match(dom.notice.textContent,/level unavailable/);
assert.equal(micCalls,0);
assert.equal(contexts,0);
choice='deny';await click();
assert.match(dom.notice.textContent,/denied/);
choice='defer';const pending=click();await tick();
assert.equal(dom.micLevel.hidden,true);
dom.stop.onclick();grant();await pending;
assert.equal(stops,1);
choice='grant';await click();
assert.equal(dom.micState.textContent,'Mic on');
assert.equal(dom.autoSend.disabled,true);
assert.equal(dom.micLevel.hidden,false);
frame(2300);
assert.ok(dom.micLevel.value>0 && dom.micLevel.value<1);
assert.equal(connectedMics,1);
assert.equal(plays,0);
window.blur();await tick();
assert.match(dom.notice.textContent,/no longer in front/);
assert.equal(dom.micState.textContent,'Mic off');
assert.equal(dom.micLevel.hidden,true);
assert.equal(dom.micLevel.value,0);
assert.equal(connectedMics,0);
assert.equal(connectedMeters,0);
assert.equal(contexts,0);
assert.ok(!requests.includes('/stt'));
await click();dom.stop.onclick();await tick();
assert.ok(!requests.includes('/stt'));
await click();await click();await tick();
assert.equal(requests.filter(p=>p==='/stt').length,1);
if(modelMode && !preferred) {
  assert.equal(dom.input.value,'speech');
  assert.ok(!requests.includes('/chat'));
  assert.match(dom.hint.textContent,/Transcript ready/);
  dom.lang.value='fr';dom.lang.onchange();
  assert.match(dom.hint.textContent,/Transcription prête/);
  dom.lang.value='en';dom.lang.onchange();
  dom.input.value='speech, edited';dom.input.oninput();
  assert.match(dom.hint.textContent,/Transcript ready/);
  dom.input.value='';dom.input.oninput();
  dom.input.value='typed';dom.input.oninput();
  assert.match(dom.hint.textContent,/Send or clear your draft/);
  dom.input.value='speech';dom.input.oninput();
  assert.ok(!requests.includes('/chat'));
  dom.input.form.onsubmit({preventDefault(){}});
  await tick();
}
assert.equal(dom.thread.children.at(-1).children[1].textContent,'<img onerror=alert()>');
assert.equal(dom.state.textContent,'Ready');
assert.equal(requests.filter(p=>p==='/chat').length,1);
assert.equal(tests.length,0);
dom.voice.checked=true;
dom.input.value='hello';dom.input.oninput();
dom.input.form.onsubmit({preventDefault(){}});
await tick();
assert.equal(dom.state.textContent,'Speaking');
if(full){frame(2500);assert.ok(rendered.face.morphTargetInfluences[3]>.3);}
dom.stop.onclick();
assert.equal(ended,1);
assert.equal(dom.state.textContent,'Ready');
assert.equal(micCalls,5);
dom.voice.checked=false;dom.voice.onchange();
dom.lang.value='fr';dom.lang.onchange();
assert.equal(document.documentElement.lang,'fr');
assert.equal(dom.micState.textContent,'Micro coupé');
assert.equal(dom.testVoice.textContent,'Tester la voix');
const before=requests.length;
dom.testVoice.click({isTrusted:false});
assert.equal(requests.length,before);
dom.testVoice.click({isTrusted:true});
await tick();
assert.deepEqual(requests.slice(before),['/tts']);
assert.deepEqual(tests.at(-1),['fr','Ceci est un test de la voix locale.']);
assert.equal(dom.state.textContent,'Lecture');
assert.equal(micCalls,5);
assert.equal(dom.voice.checked,false);
dom.stop.onclick();
assert.equal(contexts,0);
if(modelMode){
  dom.autoSend.checked=!preferred;
  await click();await click();await tick();
  assert.equal(dom.input.value,preferred?'speech':'');
  if(preferred) assert.match(dom.hint.textContent,/Transcription prête/);
  assert.equal(requests.filter(p=>p==='/chat').length,preferred?2:3);
  dom.clear.onclick();
  dom.autoSend.checked=true;
}
quiet=true;
const count=requests.length;
await click();await click();await tick();
assert.deepEqual(requests.slice(count),['/stt']);
assert.match(dom.notice.textContent,/Son trop faible/);
assert.equal(dom.input.value,'');
assert.equal(dom.state.textContent,'Prêt');
assert.equal(dom.micLevel.hidden,true);
assert.equal(stops,micCalls-1);
assert.equal(connectedMics,0);
assert.equal(connectedMeters,0);
assert.equal(contexts,0);
assert.equal(feedback,0);
assert.equal(plays,2);
assert.equal(ended,2);
console.log(JSON.stringify({ui:'pass',modelMode,preferred,DOM:'mock',three:THREE?.REVISION??'absent',renderer:full?'stub':'absent',
  syntheticMicRequests:micCalls,sttPosts:requests.filter(p=>p==='/stt').length,audioStops:ended,geometryTested:full}));
