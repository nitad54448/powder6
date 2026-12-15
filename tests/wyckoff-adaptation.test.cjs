const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const test=require('node:test');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
const context=vm.createContext({console});
vm.runInContext(read('js/wyckoff_limits.js'),context);
vm.runInContext(read('js/swarm_wyckoff.js'),context);
const shader=read('swarm_reflection.wgsl');
const settings={stepMin:.001,stepMax:.25,stepInit:.04,targetAccept:.4,stepAdapt:.1};
function inject(options=settings,source=shader){return context.swInject(source,32,0,4,1,null,options);}
test('GPU adaptation uses the supplied bounds and Robbins-Monro factors',()=>{
  const result=inject();
  const value=name=>Number(result.match(new RegExp('const '+name+': f32 = ([^;]+);'))[1]);
  assert.equal(value('STEP_MIN'),settings.stepMin);
  assert.equal(value('STEP_MAX'),settings.stepMax);
  assert.ok(Math.abs(value('STEP_UP')-Math.exp(.06))<1e-9);
  assert.ok(Math.abs(value('STEP_DOWN')-Math.exp(-.04))<1e-9);
});
test('invalid adaptation bounds, targets and float overflows fail before compilation',()=>{
  for(const change of [{stepMin:0},{stepMax:.0001},{stepInit:1},{targetAccept:0},{targetAccept:1},{stepAdapt:-1},{stepAdapt:1e9},{stepMin:NaN}])
    assert.throws(()=>inject({...settings,...change}),/adaptation/);
});
test('a stale shader cannot silently retain its own adaptation settings',()=>{
  assert.throws(()=>inject(settings,shader.replace('//__STEP_UP__','')),/STEP_UP marker/);
});

const {WY_LIMITS,wyckoffRestartCount}=require('../js/wyckoff_limits.js');
test('restart counts above ten are preserved; missing counts use the shared default',()=>{
  for(const n of [1,4,10,20,37,1000,Number.MAX_SAFE_INTEGER]){
    assert.equal(wyckoffRestartCount(n),n);assert.equal(wyckoffRestartCount(String(n)),n);
  }
  for(const missing of [undefined,null,'','  '])assert.equal(wyckoffRestartCount(missing),WY_LIMITS.defaults.restarts);
});
test('invalid restart counts fail before GPU setup instead of being rounded or clamped',async()=>{
  for(const invalid of [0,-1,2.5,NaN,Infinity,'invalid','20 extra',true,{},Number.MAX_SAFE_INTEGER+1]){
    assert.throws(()=>wyckoffRestartCount(invalid),/Restarts must be a positive whole number/);
    await assert.rejects(context.runWyckoffSearch({restarts:invalid}),/Restarts must be a positive whole number/);
  }
});
test('the worker forwards the exact restart count and validates before requesting a GPU',async()=>{
  let requests=0,destroyed=0;
  const device={destroy(){destroyed++;}},worker=vm.createContext({console,navigator:{gpu:{async requestAdapter(){requests++;return {async requestDevice(){return device;}};}}}});
  // the real script order: the worker imports the swarm module, which carries the seeded stream
  vm.runInContext(read('js/wyckoff_limits.js'),worker);
  vm.runInContext(read('js/swarm_wyckoff.js'),worker);
  vm.runInContext(read('js/wyckoff_worker.js'),worker);
  worker.wyRunWithDevice=async(device,cell,symops,job)=>({sites:[],restarts:job.swarmRestarts});
  for(const n of [1,20,37]){
    const result=await worker.runWyckoffFromIntensities({},[],{targetComposition:'C',swarmRestarts:n});
    assert.equal(result.restarts,n);
  }
  assert.equal(requests,3);assert.equal(destroyed,3);
  const result=await worker.runWyckoffFromIntensities({},[],{targetComposition:'C',swarmRestarts:2.5});
  assert.match(result.error,/Restarts must be a positive whole number/);assert.equal(requests,3);
});
test('the seeded stream repeats exactly, differs with another seed, and is dropped without a seed',()=>{
  // swGaussian() is the real consumer of the stream (initial coordinates, restarts and exchanges come from the same
  // one), so drawing deviates is what proves the seed reaches the search rather than only being stored.
  const draw=seed=>{context.swSetSeed(seed);const out=[];for(let i=0;i<6;i++)out.push(context.swGaussian());return out;};
  assert.deepEqual(draw(7),draw(7),'the same seed must repeat the stream');
  assert.notDeepEqual(draw(7),draw(8),'a different seed must give a different stream');
  const stream=a=>{const r=context.swRng(a),out=[];for(let i=0;i<4;i++)out.push(r());return out;};
  assert.deepEqual(stream(99),stream(99));
  for(const [seed,expected] of [[0,0],[1,1],[12345,12345],[4294967295,4294967295]]){
    context.swSetSeed(seed);assert.equal(context.swSeed(),expected);
  }
  for(const bad of [null,undefined,-1,2.5,NaN,Infinity,4294967296,'7',{}]){context.swSetSeed(bad);assert.equal(context.swSeed(),null,'not a 32-bit unsigned seed: '+String(bad));}
});
test('the worker seeds the search from the job and reports it; a job without a seed stays unseeded',async()=>{
  const device={destroy(){}},worker=vm.createContext({console,navigator:{gpu:{async requestAdapter(){return {async requestDevice(){return device;}};}}}});
  vm.runInContext(read('js/wyckoff_limits.js'),worker);
  vm.runInContext(read('js/swarm_wyckoff.js'),worker);
  vm.runInContext(read('js/wyckoff_worker.js'),worker);
  worker.wyRunWithDevice=async()=>({sites:[],seed:worker.swSeed()});
  assert.equal((await worker.runWyckoffFromIntensities({},[],{targetComposition:'C',swarmRestarts:1,seed:424242})).seed,424242);
  assert.equal((await worker.runWyckoffFromIntensities({},[],{targetComposition:'C',swarmRestarts:1})).seed,null);
  assert.equal((await worker.runWyckoffFromIntensities({},[],{targetComposition:'C',swarmRestarts:1,seed:'424242'})).seed,null,'a seed that is not a number is not used');
});

// Coordination filter, fixed-point waves, and the constraint Helper.
const WA=require('../js/wyckoff_assign.js');
const DR=require('../js/distance_rules.js');
const SG=require('../sg/all.json').space_groups;
function enumerate(num,demand,rules){
  const st=SG[num].settings[0],windows=DR.parse(rules,WY_LIMITS.geometries).windows;
  return WA.enumerateAssignments(st.wyckoff,demand,{coordination:WA.coordinationFromWindows(windows),symOps:st.sym_ops});
}
test('an "at least N" coordination is not filtered as an exact count; an exact odd count still is',()=>{
  const rutile=[{element:'TI',count:2,z:22},{element:'O',count:4,z:8}],stishovite=[{element:'SI',count:2,z:14},{element:'O',count:4,z:8}];
  for(const rule of ['Ti O 5+ 1.9/2.1','Ti O 3+ 1.9/2.1','Ti O 6 1.9/2.1']){
    const en=enumerate('136',rutile,rule);
    assert.ok(!en.error,rule+': '+en.error);
    assert.ok(en.assignments.some(a=>a.sites.some(s=>s.element==='TI' && s.w.multiplicity===2)),rule+' keeps Ti on 2a/2b');
  }
  assert.ok(!enumerate('136',stishovite,'Si O 4+ 1.6/1.9').error,'Si O 4+ admits six-coordinate Si on an inversion centre');
  assert.match(enumerate('136',stishovite,'Si O 4 1.6/1.9').error,/tetrahedral/,'an exact 4 for Si is still a tetrahedron');
  assert.match(enumerate('136',rutile,'Ti O 5 1.9/2.1').error,/odd number/);
  // a declared shape excludes even with "or more"
  assert.match(enumerate('136',stishovite,'Si O 4+ 1.6/1.9 tetrahedron').error,/tetrahedral/);
  // several rules on one centre: the exact odd count is the one kept, whatever the order
  for(const text of ['Ti O 5 1.9/2.1\nTi Ti 2+ 2.8/3.2','Ti Ti 2+ 2.8/3.2\nTi O 5 1.9/2.1']){
    const c=WA.coordinationFromWindows(DR.parse(text,WY_LIMITS.geometries).windows);
    assert.deepEqual({...c.TI},{count:5,geometry:null,mode:'exact'});
  }
});
test('a wave of fixed points only (NaCl, CaF2) is scored, not refused as a kernel fault',()=>{
  for(const demand of [[{element:'NA',count:4,z:11},{element:'CL',count:4,z:17}],[{element:'CA',count:4,z:20},{element:'F',count:8,z:9}]]){
    const st=SG['225'].settings[0],en=WA.enumerateAssignments(st.wyckoff,demand,{symOps:st.sym_ops});
    const kept=WA.dedupeEquivalentAssignments(en.assignments,st.wyckoff,st.sym_ops).assignments;
    assert.equal(kept.length,1);
    assert.ok(kept[0].sites.every(s=>WA.wyckoffFreedom(s.w)===0),'every site is a fixed point');
  }
  const same=new Float32Array(64).fill(0.8125),refl={nGroups:10,nRefl:12};
  assert.deepEqual({...context.swCheckSpread(same,64,false,refl)},{lo:0.8125,hi:0.8125,finite:64});
  assert.throws(()=>context.swCheckSpread(same,64,true,refl),/Every chain scored exactly/);
  assert.throws(()=>context.swCheckSpread(new Float32Array(64).fill(-Infinity),64,false,refl),/no finite fitness/);
});
test('a run over several Z is stopped when Stop cut a search short or left a Z out, whichever Z ranks first',()=>{
  const w=vm.createContext({console});
  vm.runInContext(read('js/wyckoff_limits.js'),w);vm.runInContext(read('js/swarm_wyckoff.js'),w);vm.runInContext(read('js/wyckoff_worker.js'),w);
  const plan=[2,4,6].map(Z=>({Z})),run=(i,cut)=>JSON.parse(JSON.stringify(w.wyZStopped(plan,i,cut)));
  // Z = 2 complete, Z = 4 cut short in its generations, the loop ends: stopped, though the complete Z = 2 ranks first
  assert.deepEqual(run(2,[4]),{stopped:true,skipped:[6],cut:[4]});
  // Z = 4 rejected (no legal structure) without a stop, Stop during the refinement of the last Z: nothing was stopped
  assert.deepEqual(run(-1,[]),{stopped:false,skipped:[],cut:[]});
  // Stop between Z = 2 and Z = 4: both left out
  assert.deepEqual(run(1,[]),{stopped:true,skipped:[4,6],cut:[]});
  // the last Z cut short, nothing left out
  assert.deepEqual(run(-1,[6]),{stopped:true,skipped:[],cut:[6]});
  // and the worker's run flag is this summary, fed by the loop over Z
  const src=read('js/wyckoff_worker.js');
  for(const s of ['if (wyckoffStopRequested) { zStopIndex = idx; break; }','if (out.stopped) zCut.push(Z);','zStop = wyZStopped(zPlan, zStopIndex, zCut)','stopped: zStop.stopped,','wyNoStructure(zPlan, zStopIndex, zCut, zFailures, hardError)'])assert.ok(src.includes(s),'missing in the worker: '+s);
  // every Z the worker gives up on is announced, so the page drops its live best
  assert.equal(src.split("postBoth({ type: 'wy-zrejected', z: Z })").length-1,3,'a rejection site does not announce wy-zrejected');
  assert.ok(src.includes("if (!out.stopped) postBoth({ type: 'wy-zrejected', z: Z });"),'a search Stop cut short is announced as judged');
  // no structure at all: blamed on Stop only when it stopped something, the reasons kept, a hard error not a verdict
  const none=(i,cut,fails,hard)=>JSON.parse(JSON.stringify(w.wyNoStructure(plan,i,cut,fails,hard)));
  const fail=[{Z:2,why:'no legal structure'},{Z:4,why:'no legal structure'},{Z:6,why:'no legal structure'}];
  assert.deepEqual(none(-1,[],fail),{error:'None of the 3 candidate values of Z produced a structure. Z = 2: no legal structure; Z = 4: no legal structure; Z = 6: no legal structure.',rejected:true});
  assert.deepEqual(none(-1,[],fail.slice(0,1)),{error:'Z = 2: no legal structure',rejected:true});
  // Stop cut a search short or left a Z out: not a verdict, so the page may keep what it was shown of a cut-short Z
  assert.deepEqual(none(1,[],fail.slice(0,1)),{error:'Stopped before any value of Z gave a structure that passes the final checks (Z = 2: no legal structure).',rejected:false});
  assert.deepEqual(none(-1,[2],[]),{error:'Stopped before any value of Z gave a structure that passes the final checks.',rejected:false});
  assert.deepEqual(none(-1,[],fail.slice(0,1),new Error('device lost')),{error:'device lost',rejected:false});
});
// The wyckoff-search page stops the real (WebGPU) search in its generations and in its quench; CI has no GPU, so
// this checks the order of the code that decides it: the flag is taken after the generations, before the quench.
test('a full-search wave is marked not fully searched by a stop in its generations, not by one in its quench',()=>{
  const src=read('js/swarm_wyckoff.js'),at=s=>{const i=src.indexOf(s);assert.ok(i>0,'missing: '+s);return i;};
  const cut=at('const searchCut = stopped;'),quench=at('await quench(waves[wi].ids);'),push=at("if (wave.stage === 'search') pushResults(wave.ids, searchCut);");
  assert.ok(cut<quench && quench<push,'searchCut must be taken before the quench and used by pushResults');
  const poll='if (o.shouldStop && o.shouldStop()) { stopped = true; break; }',genPoll=src.lastIndexOf(poll,cut);
  assert.ok(genPoll>at('async function quench('),'the last stop poll before searchCut is the generation loop');
  assert.doesNotMatch(src.slice(genPoll+poll.length,cut),/shouldStop|stopped = true/,'nothing between the generations and searchCut may set stopped');
  // a stop no poll saw ends the run at the end of a wave, but not after the last one: that run is complete
  assert.ok(src.indexOf('if (!stopped && wi < waves.length - 1 && o.shouldStop && o.shouldStop()) stopped = true;',push)>push,'the end-of-wave poll is missing or also runs after the last wave');
});
test('the Helper writes a nearest-distance rule from a molecule only when it holds both ways round',()=>{
  const h=vm.createContext({console});
  h.RV={state:{S:{}},ui:{esc:x=>x,parseNum:Number},solve:{},bus:{on(){}}};
  for(const f of ['js/wyckoff_limits.js','js/distance_rules.js','js/molecule_rules.js','js/rietveld/rv_wyhelper.js'])vm.runInContext(read(f),h);
  // CH3CH2-O-CH2CH2-OH, heavy atoms: every O has a C, the methyl C has no O
  const chain='6\nchain\nC 0 0 0\nC 1.25 0.85 0\nO 2.5 0 0\nC 3.75 0.85 0\nC 5.0 0 0\nO 6.25 0.85 0';
  const r=h.RV.wyHelper.moleculeRules(chain,'chain.xyz',['C','O']);
  assert.doesNotMatch(r.text,/^O C -/m,'"O C -" would also demand an O near every C');
  assert.match(r.note,/not every C of the molecule has a O neighbour/);
  // CH3-O-CH2-OH: every C has an O and every O has a C, with unequal counts: the rule is written
  const both='4\nboth\nC 0 0 0\nO 1.25 0.85 0\nC 2.5 0 0\nO 3.75 0.85 0';
  assert.match(h.RV.wyHelper.moleculeRules(both,'both.xyz',['C','O']).text,/^O C - /m);
});
test('a stopped run ranks fully searched candidates, and fully searched Z picks, before screened-only ones',()=>{
  const results=[{cc:.97,screenedOnly:true},{cc:.80},{cc:.99,screenedOnly:true},{cc:.85,screenedOnly:false}];
  assert.deepEqual(results.slice().sort(context.swResultOrder).map(r=>r.cc),[.85,.80,.99,.97]);
  const w=vm.createContext({console});
  vm.runInContext(read('js/wyckoff_limits.js'),w);vm.runInContext(read('js/swarm_wyckoff.js'),w);vm.runInContext(read('js/wyckoff_worker.js'),w);
  const sols=[{z:2,screenedOnly:true,refinement:{R:.05}},{z:4,searchCC:.7},{z:6,refinement:{R:.20}},{z:8,screenedOnly:true,searchCC:.99}];
  assert.deepEqual(sols.slice().sort(w.wySolutionOrder).map(s=>s.z),[6,4,2,8],'a screening score never beats a searched one');
});
