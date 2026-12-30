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
const modelMode=process.argv.includes('--model-fixture');
const preferred=process.argv.includes('--preferred');
let feedback=0,contexts=0, connectedMics=0, connectedMeters=0, plays=0, quiet=false, tests=[];
let micCalls=0,stops=0,choice='grant',grant,requests=[],frame,rendered,ended=0;
class Recorder {
  static isTypeSupported(){return true;}
  start(){this.state='recording';}
  stop(){
    this.state='inactive';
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
  createBufferSource(){return {connect:a=>a, start(){plays++;},stop(){ended++;},disconnect(){}};}
  createAnalyser(){
    connectedMeters++;
    return {connect(){if(this.mic) feedback++;},
      disconnect(){connectedMeters--;},getFloatTimeDomainData(v){v.fill(this.mic ? .03 : .13);}};
  }
}
window.MediaRecorder=Recorder;
const context=vm.createContext({
  window,document,Blob,AbortSignal,AbortController,setTimeout,clearTimeout,console,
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
    if(path==='/status') return {json:()=>({mode:preferred?'Private LAN':modelMode?'Loopback':'Offline demo',stt:true,token:'fake'})};
    if(path==='/public-config') return {json:()=>({displayName:'Test Avatar',
      defaultLanguage:preferred?'fr':'en',preferredAutoSend:preferred,
      theme:{accent:'#abcdef',background:'#112233'},materials:{skin:'#ccddee',lips:'#556677',irises:'#123456'}})};
    assert.equal(options.headers['X-Avatar-Token'],'fake');
    if(path==='/tts') tests.push([options.headers['X-Language'], JSON.parse(options.body).text]);
    if(path==='/stt' && quiet) return {ok:false,json:()=>({error:'Audio too quiet. Move closer and try again.'})};
    if(path==='/chat') assert.ok(JSON.parse(options.body).text);
    return {ok:true,json:()=>({text:path==='/stt'?'speech':'<img onerror=alert()>'}),arrayBuffer:()=>new ArrayBuffer(8)};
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
