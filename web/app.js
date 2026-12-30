const el = id => document.getElementById(id);
const input=el('input'), talk=el('talk'), stop=el('stop'), voice=el('voice'), lang=el('lang');
const thread=el('thread'), notice=el('notice');
const autoSend=el('autoSend'), testVoice=el('testVoice'), micLevel=el('micLevel');
let config, state='Starting', job, draw, portraitFailed=false;
const t=(en,fr)=>lang.value==='fr'?fr:en;
const modelMode=()=>['Loopback','Private LAN'].includes(config?.mode);
const french={
  'Starting':'Démarrage','Ready':'Prêt','Listening':'À l’écoute','Unavailable':'Indisponible',
  'Permission requested':'Autorisation demandée','Transcribing':'Transcription',
  'Thinking':'Réflexion','Preparing voice':'Préparation de la voix','Speaking':'Lecture',
  'Loopback':'Modèle sur ce Mac','Private LAN':'Modèle sur le réseau privé',
  'Offline demo':'Démo hors ligne','Configuration error':'Erreur de configuration',
  'Audio too quiet. Move closer and try again.':'Son trop faible. Rapprochez-vous du micro et réessayez.',
  'Could not recognize speech. Try again or type.':'Parole non reconnue. Réessayez ou écrivez.',
  'Voice unavailable. Text is still available.':'Voix indisponible. Le texte reste disponible.',
  'Local engine busy. Try again shortly.':'Moteur local occupé. Réessayez dans un instant.'
};
const translated=value=>t(value,french[value]??value);
function labels() {
  document.documentElement.lang=lang.value;
  el('mode').textContent=translated(config.mode);
  el('clear').textContent=t('Clear','Effacer');
  el('languageLabel').textContent=t('Language','Langue');
  el('voiceLabel').textContent=t('Voice replies','Réponses vocales');
  el('autoLabel').textContent=t('Auto-send transcript to model','Envoyer automatiquement la transcription au modèle');
  testVoice.textContent=t('Test voice','Tester la voix');
  el('stopLabel').textContent=t('Stop','Arrêter');
  el('privacy').textContent=t('Local Avatar Companion · No tools or conversation memory',
    'Local Avatar Companion · Sans outils ni mémoire de conversation');
  input.placeholder=t('Type a message…','Écrivez un message…');
  el('send').title=t('Send message','Envoyer le message');
  el('send').setAttribute('aria-label',el('send').title);
  el('portrait').setAttribute('aria-label',t('Synthetic 3D avatar','Avatar 3D synthétique'));
  micLevel.setAttribute('aria-label',t('Microphone level','Niveau du micro'));
  el('visual').textContent=portraitFailed?t('3D unavailable · Text mode ready','3D indisponible · Mode texte prêt'):
    t('Loading 3D portrait…','Chargement du portrait 3D…');
}
let clock=0;
const supported = window.MediaRecorder && navigator.mediaDevices?.getUserMedia &&
  ['audio/webm;codecs=opus','audio/mp4'].find(m => MediaRecorder.isTypeSupported(m));

function show(next) {
  state=next;
  el('state').textContent=translated(next);
  const idle=state==='Ready', live=state==='Listening';
  const enabled=idle && config && config.mode!=='Configuration error';
  el('send').disabled=!enabled || !input.value.trim();
  input.disabled=!idle;
  lang.disabled=!idle;
  talk.disabled=!(enabled && config.stt && supported && !input.value.trim()) && !live;
  talk.setAttribute('aria-pressed',String(live));
  talk.querySelector('span').textContent=live?t('Finish','Terminer'):t('Push to talk','Appuyer pour parler');
  stop.disabled=!job;
  voice.disabled=!idle && !voice.checked;
  autoSend.disabled=!idle || !modelMode() || !config.stt || !supported;
  testVoice.disabled=!idle;
  micLevel.hidden=!live;
  if(!live) micLevel.value=0;
  el('micState').classList.toggle('on',live);
  el('micState').textContent=live?t('Mic on','Micro actif'):next==='Permission requested'?
    t('Mic pending','En attente'):t('Mic off','Micro coupé');
  el('hint').textContent=live?t('Finish to transcribe · Stop to discard','Terminer pour transcrire · Arrêter pour annuler'):
    !supported || !config?.stt?t('Voice input unavailable · Type instead','Micro indisponible · Écrivez un message'):
    input.value.trim()?t('Send or clear your draft to use voice','Envoyez ou effacez votre brouillon'):
    t('Press once to start, again to finish · 15s max','Appuyez pour lancer puis terminer · 15 s max');
}

function message(text, user=false) {
  const block=document.createElement('div');
  block.className=user?'message you':'message';
  const title=document.createElement('b'), body=document.createElement('p');
  title.textContent=user?t('You','Vous'):el('displayName').textContent;
  body.textContent=text;
  block.append(title,body);
  thread.append(block);
  if (thread.childElementCount>40) thread.firstElementChild.remove();
  thread.scrollTop=thread.scrollHeight;
}
function welcome() {
  thread.replaceChildren();
  if (config?.mode==='Offline demo') {
    message(lang.value==='fr'?'En mode démo, je répète le début de votre message.':
      'Type a message to try the offline demo. I’ll echo the first 160 characters.');
  } else if (config) {
    message(t('Only your current message goes to the configured model. Review transcripts before sending unless auto-send is on.',
      'Seul le message en cours est envoyé au modèle configuré. Vérifiez la transcription avant l’envoi, sauf si l’envoi automatique est activé.'));
  }
}
function release(stream) {
  stream?.getTracks().forEach(track=>track.stop());
}
function releaseMic(task) {
  task.micSource?.disconnect();
  task.micAnalyser?.disconnect();
  task.micSource=task.micAnalyser=null;
  release(task.stream);
  task.stream=null;
}
function finish(task=job) {
  if (!task || task!==job) return;
  job=null;
  task.abort.abort();
  clearTimeout(task.timer);
  if (task.recorder?.state==='recording') task.recorder.stop();
  releaseMic(task);
  if(task.source) {
    task.source.onended=null;
    if(task.playing) task.source.stop();
  }
  task.source?.disconnect();
  task.analyser?.disconnect();
  task.chunks=[];
  task.ctx?.close().catch(()=>{});
  show('Ready');
}
function begin(next) {
  notice.textContent='';
  job={abort:new AbortController(), chunks:[]};
  if (voice.checked || next==='Permission requested' || next==='Preparing voice') {
    try {
      job.ctx=new AudioContext();
      job.ready=job.ctx.resume().then(()=>true,()=>false);
    } catch { /* Text remains usable. */ }
  }
  show(next);
  return job;
}
function fail(task,error) {
  if (task!==job) return;
  notice.textContent=error instanceof LocalError?error.message:t('Local request failed. Check the server and try again.',
    'Échec de la requête locale. Vérifiez le serveur et réessayez.');
  finish(task);
}
class LocalError extends Error {}
async function post(task,path,data,mime='application/json') {
  const timeout=setTimeout(()=>task.abort.abort(),32000);
  try {
    const response=await fetch(path,{method:'POST',signal:task.abort.signal,
      headers:{'X-Avatar-Token':config.token,'X-Language':lang.value,'Content-Type':mime},
      body:mime==='application/json'?JSON.stringify({text:data}):data});
    if(!response.ok) {
      const error=(await response.json()).error;
      throw new LocalError(t(error,french[error]??'Requête locale impossible. Vérifiez les réglages et réessayez.'));
    }
    return path==='/tts'?await response.arrayBuffer():(await response.json()).text;
  } finally {clearTimeout(timeout);}
}
async function respond(task,text) {
  message(text,true);
  show('Thinking');
  const reply=await post(task,'/chat',text);
  if(task!==job) return;
  message(reply);
  if(!voice.checked) return finish(task);
  await play(task,config.mode==='Offline demo'?text:reply);
}
async function play(task,text) {
  show('Preparing voice');
  const audio=await post(task,'/tts',text);
  if(task!==job) return;
  const ctx=task.ctx;
  if(ctx?.state!=='running') throw new LocalError(t('Audio blocked. Allow local playback or turn voice off.',
    'Audio bloqué. Autorisez la lecture locale ou désactivez la voix.'));
  const buffer=await ctx.decodeAudioData(audio);
  if(task!==job) return;
  const source=task.source=ctx.createBufferSource();
  const analyser=task.analyser=ctx.createAnalyser();
  analyser.fftSize=1024;
  task.samples=new Float32Array(analyser.fftSize);
  source.buffer=buffer;
  source.connect(analyser).connect(ctx.destination);
  source.onended=()=>finish(task);
  source.start();
  task.playing=true;
  show('Speaking');
}
async function recorded(task) {
  releaseMic(task);
  if(task!==job) return;
  clearTimeout(task.timer);
  show('Transcribing');
  try {
    const blob=new Blob(task.chunks,{type:supported});
    task.chunks=[];
    const text=await post(task,'/stt',blob,supported);
    if(task!==job) return;
    if(config.mode==='Offline demo' || (modelMode() && autoSend.checked)) await respond(task,text);
    else {
      input.value=text;
      finish(task);
      input.focus();
    }
  } catch(e) {fail(task,e);}
}
function endCapture(task) {
  if(task!==job || state!=='Listening') return;
  show('Transcribing');
  task.recorder.stop();
  releaseMic(task);
}
testVoice.addEventListener('click',event=>{
  if(!event.isTrusted || testVoice.disabled || job || document.hidden) return;
  const task=begin('Preparing voice');
  play(task,t('This is a local voice test.','Ceci est un test de la voix locale.')).catch(e=>fail(task,e));
});
talk.addEventListener('click',async event=>{
  if(!event.isTrusted || talk.disabled) return;
  if(state==='Listening') return endCapture(job);
  if(job || document.hidden) return;
  const task=begin('Permission requested');
  task.timer=setTimeout(()=>finish(task),30000);
  try {
    const ready=await task.ready;
    if(task!==job) return;
    if(document.hidden || !document.hasFocus()) return finish(task);
    if(!ready) return fail(task,new LocalError(
      t('Microphone level unavailable. Try again.','Niveau du micro indisponible. Réessayez.')));
    const stream=await navigator.mediaDevices.getUserMedia({audio:true,video:false});
    if(task!==job) return release(stream);
    if(document.hidden || !document.hasFocus()) {
      release(stream);
      return finish(task);
    }
    task.stream=stream;
    clearTimeout(task.timer);
    // Analysis only. Never connect this graph to the audio output.
    task.micSource=task.ctx.createMediaStreamSource(stream);
    task.micAnalyser=task.ctx.createAnalyser();
    task.micAnalyser.fftSize=1024;
    task.micSamples=new Float32Array(task.micAnalyser.fftSize);
    task.micSource.connect(task.micAnalyser);
    const rec=task.recorder=new MediaRecorder(stream,{mimeType:supported,audioBitsPerSecond:64000});
    let bytes=0;
    rec.ondataavailable=({data})=>{
      if(task!==job) return;
      bytes+=data.size;
      if(bytes>2000000) return fail(task,new LocalError(t('Audio too large. Try a shorter phrase.','Audio trop long. Essayez une phrase plus courte.')));
      task.chunks.push(data);
    };
    rec.onstop=()=>recorded(task);
    rec.onerror=()=>fail(task,new LocalError(t('Recording failed. Try typing instead.','Échec de l’enregistrement. Écrivez un message.')));
    rec.start(500);
    task.timer=setTimeout(()=>endCapture(task),15000);
    show('Listening');
  } catch {
    fail(task,new LocalError(t('Microphone denied or unavailable. You can still type.','Micro refusé ou indisponible. Vous pouvez écrire.')));
  }
});
el('clear').onclick=()=>{
  finish(); input.value=''; notice.textContent=''; welcome();
  if(config) show('Ready');
};
stop.onclick=()=>finish();
voice.onchange=()=>{
  if (!voice.checked && ['Speaking','Preparing voice'].includes(state)) finish();
  else show(state);
};
window.addEventListener('pagehide',()=>finish());
window.addEventListener('blur',()=>{if(state==='Listening') finish();});
document.addEventListener('visibilitychange',()=>{if(document.hidden) finish();});
lang.onchange=()=>{
  labels();
  notice.textContent='';
  if(thread.childElementCount===1) welcome();
  show(state);
};
input.oninput=()=>show(state);
input.onkeydown=e=>{
  if(e.key==='Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if(!el('send').disabled) input.form.requestSubmit();
  }
};
input.form.onsubmit=e=>{
  e.preventDefault();
  if(job || el('send').disabled) return;
  const text=input.value.trim();
  input.value='';
  const task=begin('Thinking');
  respond(task,text).catch(e=>fail(task,e));
};
document.addEventListener('keydown',e=>{if(e.key==='Escape') finish();});
async function init() {
  show('Starting');
  try {
    config=await (await fetch('/status',{signal:AbortSignal.timeout(6000)})).json();
    const profile=await (await fetch('/public-config',{signal:AbortSignal.timeout(6000)})).json();
    el('displayName').textContent=profile.displayName;
    for(const key of ['accent','background']) {
      document.documentElement.style.setProperty('--'+key,profile.theme[key]);
    }
    lang.value=profile.defaultLanguage==='fr'?'fr':'en';
    el('autoOption').hidden=!modelMode();
    autoSend.checked=modelMode() && profile.preferredAutoSend===true;
    labels();
    if(config.mode==='Configuration error') throw Error();
    welcome();
    show('Ready');
    loadPortrait(profile.materials);
  } catch {
    el('mode').textContent=translated('Unavailable');
    notice.textContent=t('Check your local server and model settings, then reload.',
      'Vérifiez les réglages du serveur local et du modèle, puis rechargez.');
    show('Unavailable');
  }
}
init();

const reduced=matchMedia('(prefers-reduced-motion: reduce)');
const bars=Array.from({length:25},()=>{
  const bar=document.createElement('i');
  document.querySelector('.meter').append(bar);
  return bar;
});
function animate(ms) {
  requestAnimationFrame(animate);
  if(document.hidden || ms-clock < (state==='Speaking'?32:49)) return;
  clock=ms;
  const live=state==='Listening';
  const analyser=live?job.micAnalyser:job?.analyser;
  let level=0;
  if(analyser) {
    const samples=live?job.micSamples:job.samples;
    analyser.getFloatTimeDomainData(samples);
    let sum=0;
    for(const v of samples) sum+=v*v;
    level=Math.min(1,Math.sqrt(sum/samples.length)*(live?15:6));
    if(live) micLevel.value=level;
  }
  const t=ms/1000;
  bars.forEach((bar,i)=>{
    const pulse=live || reduced.matches?0:Math.sin(4*t+i*.8);
    bar.style.height=(4+(1-Math.abs(i-12)/13)*((live?0:7)+21*level)*(1+pulse*.5))+'px';
  });
  draw?.(t,state,level,reduced.matches);
}
async function loadPortrait(materials) {
  try {
    const {portrait}=await import('./avatar.js');
    draw=await portrait(el('head'),materials);
    el('visual').hidden=true;
  } catch {
    portraitFailed=true;
    labels();
  }
}
requestAnimationFrame(animate);
