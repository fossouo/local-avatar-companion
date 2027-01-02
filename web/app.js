const el = id => document.getElementById(id);
const input=el('input'), talk=el('talk'), stop=el('stop'), voice=el('voice'), lang=el('lang');
const thread=el('thread'), notice=el('notice');
const autoSend=el('autoSend'), testVoice=el('testVoice'), micLevel=el('micLevel'), projectContext=el('projectContext');
let config, state='Starting', job, draw, portraitFailed=false, review=false, failed=false;
const t=(en,fr)=>lang.value==='fr'?fr:en;
const modelMode=()=>['Loopback','Private LAN'].includes(config?.mode);
const french={
  'Starting':'Démarrage','Ready':'Prêt','Listening':'À l’écoute','Unavailable':'Indisponible',
  'Permission requested':'Autorisation demandée','Transcribing':'Transcription',
  'Thinking':'Réflexion','Replying':'Réponse en cours','Preparing voice':'Préparation de la voix','Speaking':'Lecture',
  'Loopback':'Modèle sur ce Mac','Private LAN':'Modèle sur le réseau privé',
  'Offline demo':'Démo hors ligne','Configuration error':'Erreur de configuration',
  'Audio too quiet. Move closer and try again.':'Son trop faible. Rapprochez-vous du micro et réessayez.',
  'Could not recognize speech. Try again or type.':'Parole non reconnue. Réessayez ou écrivez.',
  'Voice unavailable. Text is still available.':'Voix indisponible. Le texte reste disponible.',
  'Local engine busy. Try again shortly.':'Moteur local occupé. Réessayez dans un instant.',
  'Project context unavailable or invalid. Nothing was sent.':'Contexte projet indisponible ou invalide. Rien n’a été envoyé.',
  'No matching project context. Nothing was sent.':'Aucun contexte projet correspondant. Rien n’a été envoyé.'
};
const translated=value=>t(value,french[value]??value);
// The notice keeps how to render its reason, so a language switch can re-render it.
let cause=null;
function explain(render) {
  cause=render;
  notice.textContent=render?render():'';
}
function labels() {
  document.documentElement.lang=lang.value;
  el('mode').textContent=translated(config.mode);
  el('clear').textContent=t('Clear','Effacer');
  el('languageLabel').textContent=t('Language','Langue');
  el('voiceLabel').textContent=t('Voice replies','Réponses vocales');
  el('autoLabel').textContent=t('Auto-send transcript to model','Envoyer automatiquement la transcription au modèle');
  el('projectLabel').textContent=t('Use matching local project cards for this typed message (sent to the configured model, not remembered)',
    'Utiliser les fiches projet locales correspondantes pour ce message écrit (envoyées au modèle configuré, non mémorisées)');
  testVoice.textContent=t('Test voice','Tester la voix');
  el('stopLabel').textContent=t('Stop','Arrêter');
  el('privacy').textContent=t('Local Avatar Companion · No tools · Session memory only, nothing stored',
    'Local Avatar Companion · Sans outils · Mémoire de session seule, rien n’est stocké');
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
  if(!input.value.trim()) review=false;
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
  projectContext.disabled=!idle || !modelMode() || config?.projectContextAvailable!==true;
  testVoice.disabled=!idle;
  micLevel.hidden=!live;
  if(!live) micLevel.value=0;
  el('micState').classList.toggle('on',live);
  el('micState').textContent=live?t('Mic on','Micro actif'):next==='Permission requested'?
    t('Mic pending','En attente'):t('Mic off','Micro coupé');
  el('hint').textContent=live?t('Finish to transcribe · Stop to discard','Terminer pour transcrire · Arrêter pour annuler'):
    state==='Starting'?t('Starting · Please wait','Démarrage · Veuillez patienter'):
    state==='Unavailable'?t('Unavailable · Reload after checking your settings','Indisponible · Rechargez après avoir vérifié vos réglages'):
    state==='Permission requested'?t('Waiting for microphone permission · Stop to cancel','En attente de l’autorisation du micro · Arrêter pour annuler'):
    !idle?t('Working · Stop to cancel','En cours · Arrêter pour annuler'):
    review?t('Transcript ready · Review or edit it, then press Send','Transcription prête · Relisez ou corrigez, puis appuyez sur Envoyer'):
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
  return block;
}
function flag(block,en,fr) {
  const note=document.createElement('small');
  note.textContent=t(en,fr);
  block.append(note);
}
// Session context: completed turns only, held in this page's memory and never stored.
// Cleared by Clear and when the page goes away. The server validates and keeps none of it.
let turns=[];
function remember(user,reply) {
  turns.push({role:'user',content:user},{role:'assistant',content:reply});
  while(turns.length>6 || new Blob([JSON.stringify(turns)]).size>5000) turns.splice(0,2);
}
function welcome() {
  thread.replaceChildren();
  if (config?.mode==='Offline demo') {
    message(lang.value==='fr'?'En mode démo, je répète le début de votre message.':
      'Type a message to try the offline demo. I’ll echo the first 160 characters.');
  } else if (config) {
    message(t('Your message and up to three completed turns of this session go to the configured model. Nothing is stored; Clear forgets them. Review transcripts before sending unless auto-send is on.',
      'Votre message et jusqu’à trois échanges terminés de cette session sont envoyés au modèle configuré. Rien n’est stocké ; Effacer les oublie. Vérifiez la transcription avant l’envoi, sauf si l’envoi automatique est activé.'));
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
// Explains a cancellation the user did not ask for; evaluated before the state resets.
const away=(was=state)=>()=>was==='Permission requested'?
  t('Microphone request cancelled because this window was no longer in front. Nothing was recorded.',
    'Demande de micro annulée, car cette fenêtre n’était plus au premier plan. Rien n’a été enregistré.'):
  was==='Listening'?
  t('Microphone turned off because this window was no longer in front. Recording discarded, nothing was sent.',
    'Micro coupé, car cette fenêtre n’était plus au premier plan. Enregistrement abandonné, rien n’a été envoyé.'):
  t('Stopped because this window was hidden.','Arrêté, car cette fenêtre a été masquée.');
function finish(task=job,why=null) {
  if (!task || task!==job) return;
  job=null;
  task.abort.abort();
  task.speech?.abort();
  // A reply that did not reach its end stays visible but is labelled, and is not remembered.
  if(task.bubble && !task.settled) flag(task.bubble,'Incomplete','Incomplet');
  task.queue=[];
  clearTimeout(task.timer);
  if (task.recorder?.state==='recording') task.recorder.stop();
  releaseMic(task);
  if(task.source) {
    task.source.onended=null;
    if(task.playing) task.source.stop();
  }
  task.source?.disconnect();
  task.analyser?.disconnect();
  task.ended?.();
  task.chunks=[];
  task.ctx?.close().catch(()=>{});
  show('Ready');
  if(why) explain(why);
}
function begin(next) {
  explain(null);
  projectContext.checked=false;
  job={abort:new AbortController(), chunks:[], queue:[], unsaid:''};
  if (voice.checked || next==='Permission requested' || next==='Preparing voice') {
    try {
      job.ctx=new AudioContext();
      job.ready=job.ctx.resume().then(()=>true,()=>false);
    } catch { /* Text remains usable. */ }
  }
  show(next);
  return job;
}
function reason(task,error,control=task.abort) {
  const late=control.late;
  return ()=>error instanceof LocalError?t(error.message,error.fr):late?
    t('Local request cancelled after 32 s. Try again.','Requête locale annulée après 32 s. Réessayez.'):
    t('Local request failed. Check the server and try again.',
    'Échec de la requête locale. Vérifiez le serveur et réessayez.');
}
// Text generation and synthesis may finish independently. Preserve both outcomes
// in a stable order and retain their renderers for a later language switch.
function explainOutcome(task) {
  const reasons=[task.textProblem,task.voiceProblem].filter(Boolean);
  explain(()=>reasons.map(render=>render()).join(' '));
}
function fail(task,error) {
  if (task!==job) return;
  task.textProblem=reason(task,error);
  explainOutcome(task);
  finish(task);
}
class LocalError extends Error {
  constructor(en,fr) {super(en);this.fr=fr;}
}
async function post(task,path,data,mime='application/json',control=task.abort) {
  // The flag only records that this timer fired, so the notice can say so.
  const timeout=setTimeout(()=>{control.late=true;control.abort();},32000);
  try {
    const response=await fetch(path,{method:'POST',signal:control.signal,
      headers:{'X-Avatar-Token':config.token,'X-Language':lang.value,'Content-Type':mime},
      body:mime==='application/json'?JSON.stringify({text:data}):data});
    if(!response.ok) {
      const error=(await response.json()).error;
      throw new LocalError(error,french[error]??'Requête locale impossible. Vérifiez les réglages et réessayez.');
    }
    return path==='/tts'?await response.arrayBuffer():(await response.json()).text;
  } finally {clearTimeout(timeout);}
}
const cut=()=>new LocalError('Reply interrupted: the text shown is incomplete.',
  'Réponse interrompue : le texte affiché est incomplet.');
// Reads the reply as it is generated: one JSON object per line, ended by "done" or "error".
// Returns null if the task was stopped; nothing is shown after that point.
async function converse(task,text,onDelta) {
  const timeout=setTimeout(()=>{task.abort.late=true;task.abort.abort();},32000);
  try {
    const response=await fetch('/chat',{method:'POST',signal:task.abort.signal,
      headers:{'X-Avatar-Token':config.token,'X-Language':lang.value,'Content-Type':'application/json'},
      body:JSON.stringify(task.projectContext?{text,stream:true,history:[],projectContext:true}:{text,stream:true,history:turns})});
    if(!response.ok) {
      const error=(await response.json()).error;
      throw new LocalError(error,french[error]??'Requête locale impossible. Vérifiez les réglages et réessayez.');
    }
    const reader=response.body.getReader(), decoder=new TextDecoder();
    let pending='';
    try {
      for(;;) {
        const {done,value}=await reader.read();
        if(task!==job) return null;
        pending+=done?decoder.decode():decoder.decode(value,{stream:true});
        const lines=pending.split('\n');
        pending=lines.pop();
        for(const line of lines) {
          if(!line.trim()) continue;
          let event;
          try {event=JSON.parse(line);} catch {throw cut();}
          if(typeof event?.delta==='string') onDelta(event.delta);
          else if(event?.done!==true) throw cut();
          // A reply with no visible text is not a turn: say so, show and remember nothing.
          else if(!task.reply.trim()) throw new LocalError('The model returned no text. Nothing was added to the session memory. Try again.',
            'Le modèle n’a renvoyé aucun texte. Rien n’a été ajouté à la mémoire de session. Réessayez.');
          else return {why:event.truncated!==true?'stop':['length','limit'].includes(event.reason)?event.reason:'other'};
        }
        if(done) throw cut();
      }
    } finally {reader.cancel().catch(()=>{});}
  } finally {clearTimeout(timeout);}
}
// How a reply that did not end normally is labelled and explained, by the server's fixed word.
const endings={
  length:['Cut at the model’s length limit','Coupé à la limite de longueur du modèle',
    'Reply cut at the model’s length limit. It is not kept in the session memory.',
    'Réponse coupée à la limite de longueur du modèle. Elle n’est pas gardée dans la mémoire de session.'],
  limit:['Cut at the 1,200-character limit','Coupé à la limite de 1 200 caractères',
    'Reply cut at the 1,200-character limit. It is not kept in the session memory.',
    'Réponse coupée à la limite de 1 200 caractères. Elle n’est pas gardée dans la mémoire de session.'],
  other:['Ended early by the model','Terminé plus tôt par le modèle',
    'The model ended this reply early for another reason. It may be incomplete and is not kept in the session memory.',
    'Le modèle a terminé cette réponse plus tôt pour une autre raison. Elle peut être incomplète et n’est pas gardée dans la mémoire de session.']
};
// What the task is doing right now, for the state label and the portrait.
const mood=task=>task.playing?'Speaking':task.streaming?'Replying':'Preparing voice';
async function respond(task,text,useProjectContext=false) {
  task.projectContext=useProjectContext;
  message(text,true);
  show('Thinking');
  task.reply='';
  task.voice=voice.checked;
  task.streaming=true;
  const result=await converse(task,text,delta=>{
    task.reply+=delta;
    if(!task.reply.trim()) return;
    task.bubble??=message('');
    task.bubble.children[1].textContent=task.reply;
    thread.scrollTop=thread.scrollHeight;
    task.unsaid+=delta;
    voiced(task);
    if(state!==mood(task)) show(mood(task));
  });
  if(!result || task!==job) return;
  task.streaming=false;
  task.settled=true;
  // Only a reply the model finished by itself is a completed turn.
  if(result.why==='stop') {
    if(task.projectContext) flag(task.bubble,'Project context requested · Not remembered','Contexte projet demandé · Non mémorisé');
    else remember(text,task.reply);
  }
  else {
    const [en,fr,note,remarque]=endings[result.why];
    flag(task.bubble,en,fr);
    task.textProblem=()=>t(note,remarque);
    explainOutcome(task);
  }
  voiced(task,true);
  if(task.voice) {
    show(mood(task));
    await new Promise(resolve=>{task.drained=resolve; if(!task.pumping && !task.queue.length) resolve();});
  }
  if(task===job) finish(task);
}
// Voice follows the text sentence by sentence: a segment is queued as soon as its sentence is
// complete. The local synthesis contract is one short sentence per request (160 characters).
function boundary(text,final) {
  const end=/[.!?…]+|\n/.exec(text);
  let n=end?end.index+end[0].length:final?text.length:0;
  if((n||text.length)>160) n=text.lastIndexOf(' ',160)+1||160;
  return n;
}
function voiced(task,final=false) {
  if(!task.voice) return;
  for(let n; (n=boundary(task.unsaid,final))>0;) {
    const segment=task.unsaid.slice(0,n).trim();
    task.unsaid=task.unsaid.slice(n);
    if(/[\p{L}\p{N}]/u.test(segment)) task.queue.push(segment);
  }
  pump(task);
}
// One synthesis request and one playback at a time, strictly in order. A voice failure
// stops the voice and says so; the text keeps arriving. Each synthesis request has its own
// cancellation, so ending the voice (or its 32 s limit) never cancels the text.
async function pump(task) {
  if(task.pumping || task!==job) return;
  task.pumping=true;
  let control;
  try {
    await task.ready;
    while(task===job && task.voice && task.queue.length) {
      control=task.speech=new AbortController();
      const audio=await post(task,'/tts',task.queue.shift(),'application/json',control);
      if(task!==job || !task.voice) return;
      await playback(task,audio);
    }
  } catch(error) {
    // Voice turned off meanwhile: whatever happened to that request no longer matters.
    if(task!==job || !task.voice) return;
    task.voice=false;
    task.queue=[];
    task.voiceProblem=reason(task,error,control);
    explainOutcome(task);
  } finally {
    task.pumping=false;
    if(task===job) task.drained?.();
  }
}
async function playback(task,audio) {
  const ctx=task.ctx;
  if(ctx?.state!=='running') throw new LocalError('Audio blocked. Allow local playback or turn voice off.',
    'Audio bloqué. Autorisez la lecture locale ou désactivez la voix.');
  const buffer=await ctx.decodeAudioData(audio);
  if(task!==job || !task.voice) return;
  const source=task.source=ctx.createBufferSource();
  const analyser=task.analyser=ctx.createAnalyser();
  analyser.fftSize=1024;
  task.samples=new Float32Array(analyser.fftSize);
  source.buffer=buffer;
  source.connect(analyser).connect(ctx.destination);
  await new Promise(resolve=>{
    task.ended=source.onended=resolve;
    source.start();
    task.playing=true;
    show(mood(task));
  });
  if(task!==job) return;
  task.playing=false;
  source.disconnect();
  analyser.disconnect();
  task.source=task.analyser=task.ended=null;
  show(mood(task));
}
// Turning voice off mid-reply silences it at once and keeps the text arriving.
function mute(task) {
  task.voice=false;
  task.queue=[];
  task.speech?.abort();
  if(task.source) {
    task.source.onended=null;
    if(task.playing) task.source.stop();
  }
  task.ended?.();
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
      review=true;
      finish(task);
      input.focus();
    }
  } catch(e) {fail(task,e);}
}
const stopped=()=>new LocalError('Recording stopped unexpectedly. Nothing was sent. Try again.',
  'L’enregistrement s’est arrêté de façon inattendue. Rien n’a été envoyé. Réessayez.');
function endCapture(task) {
  if(task!==job || state!=='Listening') return;
  // A recorder already inactive was not ended by this request: discard it like any unexpected stop.
  if(task.recorder.state!=='recording') return fail(task,stopped());
  show('Transcribing');
  task.ending=true;
  clearTimeout(task.timer);
  // Bounds the wait for the recorder's stop event, so Transcribing cannot hang.
  task.timer=setTimeout(()=>fail(task,new LocalError('Recording could not be finalised. Nothing was sent. Try again.',
    'L’enregistrement n’a pas pu être finalisé. Rien n’a été envoyé. Réessayez.')),5000);
  task.recorder.stop();
  releaseMic(task);
}
testVoice.addEventListener('click',event=>{
  if(!event.isTrusted || testVoice.disabled || job || document.hidden) return;
  const task=begin('Preparing voice');
  task.voice=true;
  task.queue.push(t('This is a local voice test.','Ceci est un test de la voix locale.'));
  pump(task).then(()=>finish(task));
});
talk.addEventListener('click',async event=>{
  if(!event.isTrusted || talk.disabled) return;
  if(state==='Listening') return endCapture(job);
  if(job || document.hidden) return;
  const task=begin('Permission requested');
  task.timer=setTimeout(()=>finish(task,()=>t('Microphone request cancelled: no answer within 30 s. Try again or type.',
    'Demande de micro annulée : aucune réponse en 30 s. Réessayez ou écrivez.')),30000);
  try {
    const ready=await task.ready;
    if(task!==job) return;
    if(document.hidden || !document.hasFocus()) return finish(task,away());
    if(!ready) return fail(task,new LocalError(
      'Microphone level unavailable. Try again.','Niveau du micro indisponible. Réessayez.'));
    const stream=await navigator.mediaDevices.getUserMedia({audio:true,video:false});
    if(task!==job) return release(stream);
    if(document.hidden || !document.hasFocus()) {
      release(stream);
      return finish(task,away());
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
      if(bytes>2000000) return fail(task,new LocalError('Audio too large. Try a shorter phrase.','Audio trop long. Essayez une phrase plus courte.'));
      task.chunks.push(data);
    };
    // Only Finish or the 15 s limit ends a capture; a recorder that stops by itself is discarded.
    rec.onstop=()=>task.ending?recorded(task):fail(task,stopped());
    rec.onerror=()=>fail(task,new LocalError('Recording failed. Try typing instead.','Échec de l’enregistrement. Écrivez un message.'));
    rec.start(500);
    task.timer=setTimeout(()=>endCapture(task),15000);
    show('Listening');
  } catch {
    fail(task,new LocalError('Microphone denied or unavailable. You can still type.','Micro refusé ou indisponible. Vous pouvez écrire.'));
  }
});
// Stops any work and forgets the session: context, visible conversation and draft.
// It sends nothing and starts nothing.
function forget() {
  finish(); input.value='';
  projectContext.checked=false;
  turns=[];
  if(failed) return unavailable();
  explain(null);
  if(state==='Starting') return;
  welcome();
  show('Ready');
}
el('clear').onclick=forget;
stop.onclick=()=>finish();
voice.onchange=()=>{
  if (!voice.checked && job?.streaming) {
    mute(job);
    // Lock the unchecked control now, even when paused synthesis will not
    // produce another state transition. Voice may be enabled for the next reply.
    show(state);
  } else if (!voice.checked && ['Speaking','Preparing voice'].includes(state)) finish();
  else show(state);
};
// A page kept by the browser and shown again (back/forward cache) must not show an old
// conversation or draft: forget on the way out, and again if it is restored.
window.addEventListener('pagehide',forget);
window.addEventListener('pageshow',event=>{if(event.persisted) forget();});
window.addEventListener('blur',()=>{if(['Permission requested','Listening'].includes(state)) finish(job,away());});
document.addEventListener('visibilitychange',()=>{if(document.hidden) finish(job,away());});
lang.onchange=()=>{
  labels();
  explain(cause);
  if(thread.childElementCount===1) welcome();
  show(state);
};
input.oninput=()=>show(state);
input.onkeydown=e=>{
  if(e.key==='Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    // A held key repeating into the freshly focused field is not a decision to send.
    if(!e.repeat && !el('send').disabled) input.form.requestSubmit();
  }
};
input.form.onsubmit=e=>{
  e.preventDefault();
  if(job || el('send').disabled) return;
  const text=input.value.trim();
  const useProjectContext=!projectContext.disabled && projectContext.checked===true;
  input.value='';
  const task=begin('Thinking');
  respond(task,text,useProjectContext).catch(e=>fail(task,e));
};
document.addEventListener('keydown',e=>{if(e.key==='Escape') finish();});
function unavailable() {
  failed=true;
  el('mode').textContent=translated('Unavailable');
  explain(()=>t('Check your local server and model settings, then reload.',
    'Vérifiez les réglages du serveur local et du modèle, puis rechargez.'));
  show('Unavailable');
}
async function init() {
  show('Starting');
  try {
    // An error status is a failed start, even when its body is valid JSON.
    const load=async path=>{
      const response=await fetch(path,{signal:AbortSignal.timeout(6000)});
      if(!response.ok) throw Error();
      return response.json();
    };
    config=await load('/status');
    const profile=await load('/public-config');
    el('displayName').textContent=profile.displayName;
    for(const key of ['accent','background']) {
      document.documentElement.style.setProperty('--'+key,profile.theme[key]);
    }
    lang.value=profile.defaultLanguage==='fr'?'fr':'en';
    el('autoOption').hidden=!modelMode();
    el('projectOption').hidden=!modelMode() || config.projectContextAvailable!==true;
    projectContext.checked=false;
    autoSend.checked=modelMode() && profile.preferredAutoSend===true;
    labels();
    if(config.mode==='Configuration error') throw Error();
    welcome();
    show('Ready');
    loadPortrait(profile.materials);
  } catch {
    unavailable();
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
