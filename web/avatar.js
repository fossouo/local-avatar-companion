import * as T from './three.module.js';

export async function portrait(canvas, colors) {
  const [info, bytes] = await Promise.all([
    fetch('/head.json').then(r => r.json()), fetch('/head.bin').then(r => r.arrayBuffer())
  ]);
  if (bytes.byteLength !== info.bytes || T.REVISION !== '180') throw Error('Asset mismatch');
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, .01, 3);
  camera.position.z = 1;
  const renderer = new T.WebGLRenderer({canvas, alpha: true, antialias: true, powerPreference: 'low-power'});
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.7));
  const size = info.vertices * 3;
  const channels = Object.keys(info.channels);
  const vectors = i => new T.BufferAttribute(new Float32Array(bytes, i * size * 4, size), 3);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', vectors(0));
  geometry.setIndex(new T.BufferAttribute(new Uint16Array(bytes, (1+channels.length)*size*4), 1));
  geometry.computeVertexNormals();
  geometry.morphTargetsRelative = true;
  geometry.morphAttributes.position = channels.map((key,i) => vectors(i+1));
  // Relative normals let moving lips and eyelids catch the same light as the face.
  geometry.morphAttributes.normal = geometry.morphAttributes.position.map(delta => {
    const target = new T.BufferGeometry();
    target.setIndex(geometry.index);
    const pos = geometry.attributes.position.clone();
    for (let j=0; j<size; j++) pos.array[j] += delta.array[j];
    target.setAttribute('position', pos);
    target.computeVertexNormals();
    const normal = target.attributes.normal;
    for (let j=0; j<size; j++) normal.array[j] -= geometry.attributes.normal.array[j];
    return normal;
  });
  const enamel = (color, shine=34, specular=0x333333, emissive=0) =>
    new T.MeshPhongMaterial({color, shininess:shine, specular, emissive});
  const dark = enamel(0x252a30, 6, 0x101010);
  const lips = enamel(colors.lips);
  const materials = {
    skin:enamel(colors.skin, 36, 0x505050), upper_lip:lips, lower_lip:lips,
    gums:dark, mouth_sock:dark, tongue:dark, teeth:enamel(0xdddddd),
    scleras:enamel(0xd1d7de,70), irises:enamel(colors.irises,55,0xaabbcc),
    pupils:enamel(0x0d1115,80,0xadc2d4)
  };
  let start=0;
  const palette=[];
  for (const [name,count] of Object.entries(info.groups)) {
    if (materials[name]) geometry.addGroup(start, count*3, palette.push(materials[name])-1);
    start += count*3;
  }
  const face = new T.Mesh(geometry,palette);
  face.position.set(0,-.285,-.04);
  const pivot = new T.Group();
  scene.add(pivot);
  pivot.add(face);
  scene.add(new T.HemisphereLight(0xffffff,0x454c57,1.05));
  function light(color, strength, x,y,z) {
    const source = new T.DirectionalLight(color,strength);
    source.position.set(x,y,z);
    scene.add(source);
  }
  light(0xfff8ef,2.1,-.6,.8,1);
  light(0xabc8df,4,1,.35,-.65);
  light(0x889eb2,3.8,-1,.3,-.6);
  light(0xacb9c9,.6,.7,-.2,1);
  new ResizeObserver(() => {
    const {clientWidth:w,clientHeight:h} = canvas;
    if (!w || !h) return;
    const span = Math.max(.39, .235*h/w);
    camera.top = .43*span;
    camera.bottom = -.57*span;
    camera.right = span*w/h/2;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
    renderer.setSize(w,h,false);
  }).observe(canvas);

  let lastBlink=-1, nextBlink=2, jaw=0, brow=0;
  return (t,state,level,reduced) => {
    if (t>nextBlink) {lastBlink=t; nextBlink=t+3+Math.random()*2;}
    const listening=state==='Listening', thinking=state==='Thinking';
    const voice=state==='Speaking' ? level : 0;
    jaw += (voice-jaw)*(voice>jaw ? .72 : .38);
    brow += ((listening ? .42 : thinking ? .28 : .09)-brow)*.18;
    const blink = !reduced && t-lastBlink<.23 ? Math.sin((t-lastBlink)*Math.PI/.23) : 0;
    const mix={blink, brow, smile:0, jaw:jaw*.72, round:jaw*(.22+.16*Math.sin(16*t)), lower:jaw*.2};
    channels.forEach((name,i) => face.morphTargetInfluences[i]=mix[name]);
    const drift = reduced ? 0 : 1;
    pivot.rotation.set(drift*.015*Math.sin(t), drift*.04*Math.sin(.7*t), 0);
    pivot.position.y = drift*.0015*Math.sin(1.5*t);
    renderer.render(scene,camera);
  };
}
