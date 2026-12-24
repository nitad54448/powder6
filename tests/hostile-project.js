// A project file made by somebody else: nothing it holds may become markup of the page. Every text of a project, then
// every number that is shown, is replaced by a text that adds an element or an attribute where it is written unescaped as
// HTML; the project is opened and each view, run, help and dialog is looked at. Then the script policy of the page, which
// stops what an unescaped value could still do.
(async function(){
  'use strict';
  const iframe=document.getElementById('app'),out=document.getElementById('results'),results=[];
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  function check(ok,message){if(!ok)throw Error(message);}
  function record(name,extra){results.push({name,pass:true,...extra});out.textContent=JSON.stringify(results,null,2);}
  try{
    const w=iframe.contentWindow,deadline=Date.now()+20000;
    while(!w.RV || !w.RV.state || !w.RV.state.S.sgReady || !w.RV.state.S.tables){if(Date.now()>deadline)throw Error('Startup timed out');await wait(30);}
    const RV=w.RV,St=RV.state,S=St.S,q=s=>w.document.querySelector(s),all=s=>[...w.document.querySelectorAll(s)],errors=[];
    w.addEventListener('error',e=>errors.push(e.message));w.addEventListener('unhandledrejection',e=>errors.push('unhandled: '+(e.reason && e.reason.message || e.reason)));
    const frame=()=>new Promise(r=>w.requestAnimationFrame(()=>w.requestAnimationFrame(r))),shown=e=>!!e.offsetParent && !e.disabled;
    function change(el,value){el.value=value;['input','change'].forEach(t=>el.dispatchEvent(new w.Event(t,{bubbles:true})));}
    async function until(ok,what){const end=Date.now()+15000;while(!ok()){if(Date.now()>end)throw Error('Timed out waiting for '+what+': '+q('#status-msg').textContent);await wait(15);}}
    await RV.cmd.defaultPresetsReady();

    // ---- everything the page writes as HTML: which altered values it held, and which of them came through as markup
    const written=new Set(),leaks=[],P=w.Element.prototype,inner=Object.getOwnPropertyDescriptor(P,'innerHTML'),insert=P.insertAdjacentHTML;
    let serial=0;const names={},bad=what=>{names[++serial]=what;return '"\' bad='+serial+' <x-bad id='+serial+'>';};
    function look(root,html){
      for(const m of html.matchAll(/x-bad id=(\d+)/g))written.add(names[m[1]]);
      if(html.includes('x-bad'))root.querySelectorAll('x-bad,[bad]').forEach(e=>{leaks.push(names[e.getAttribute('bad') || e.id]+' in '+root.cloneNode(false).outerHTML.slice(0,90)+': '+html.slice(Math.max(0,html.indexOf('<x-bad')-80)).slice(0,140));});
    }
    Object.defineProperty(P,'innerHTML',{configurable:true,get:inner.get,set(v){inner.set.call(this,v);look(this,String(v));}});
    P.insertAdjacentHTML=function(where,v){insert.call(this,where,v);look(this.parentNode || this,String(v));};

    // ---- a project with some of everything
    const phase=(name,sg,cell,atoms)=>{const p=St.makePhase({name,sg:St.resolveSG(sg),cell,atoms});St.addPhase(p);return p;};
    St.setCalculation('rietveld');
    const one=phase('One',1,{a:4.2,b:4.6,c:5.1,alpha:83,beta:94,gamma:101},[{label:'Si1',type:'Si',x:.13,y:.21,z:.32},{label:'Ox1',type:'O',x:.63,y:.41,z:.72}]),two=phase('Two',221,{a:3.9},[{label:'Ti1',type:'Ti',x:0,y:0,z:0}]);
    one.constraints=[{kind:'hold',component:'x',atoms:['Si1']}];one.provenance={kind:'cf',label:'Charge flipping',dataset:'Pattern A',sourceDatasetId:1,sourcePhase:'p1',time:new Date().toISOString()};
    const tth=Array.from({length:161},(_,i)=>10+i*.5),sets=St.insertDatasets(['Pattern A','Pattern B'].map(name=>St.makeDataset({name,tth,y:Array(161).fill(100),inst:{bkgN:2,lambda2:0,ratio:0,resolutionType:'simple_pvoigt'}})),{estimate:false,selectAll:true}),[ds,other]=sets;
    St.setPhaseIn(sets,two,false);sets.forEach((d,i)=>{d.p[one.key+'.scale']=.002;d.p.bkg0=10;d.y=w.RVCore.evaluate(St.problemFor([d]),0).ycalc.map((v,k)=>v+Math.sin(k*(i+3))*.2);});
    const only=async(method,name)=>{St.setCalculation(method);sets.forEach(d=>Object.keys(d.fit).forEach(n=>d.fit[n]=n===name));};
    St.setSetting('maxIter',3);St.setLimit('p1.a',4,5);
    await only('rietveld','p1.a');St.store('fitmode','global');RV.bus.emit('fitmode');St.setShared('p1.a',true);await RV.cmd.fit();
    St.store('fitmode','single');RV.bus.emit('fitmode');St.selectIds([ds.id]);await only('wppf','bkg0');await RV.cmd.fit();
    St.selectPhase(one.key);q('#tab-structure').click();await until(()=>RV.solve.state.ints && !S.busy,'the intensities');
    change(q('#sv-formula-cf'),'SiO');change(q('#sv-cf-trials'),'1');await frame();
    const Orig=w.Worker;let worker=null;
    w.Worker=function(url){if(!/charge_flipping_worker|wyckoff_worker/.test(String(url)))return new Orig(url);return worker={jobs:[],terminate(){},postMessage(job){this.jobs.push(job);}};};
    const answer=(type,results)=>worker.onmessage({data:{type,results}});
    q('#sv-cf-run').click();await until(()=>worker && worker.jobs.length,'the charge-flipping worker');
    {const {gridSize,cell,symLambda,weakFraction}=worker.jobs[0];
      answer('cf-result',{bestR:.12,bestIter:9,rHistory:[1,.4,.12],gridSize,cell,symLambda,weakFraction,backend:'cpu',map:new w.Float32Array(gridSize**3).map((_,i)=>Math.sin(i*.01))});
      answer('cf-structure',{sites:[{rank:1,x:.1,y:.2,z:.3,height:10,relative:1,charge:10,chargeRel:1},{rank:2,x:.6,y:.4,z:.7,height:6,relative:.6,charge:5,chargeRel:.5}],symmetryCorrelation:.98,hand:1,rawPeakCount:2});}
    q('#sv-wy-run').click();await until(()=>worker.jobs.some(j=>j.type==='wyckoff-search'),'the Wyckoff worker');
    const site=(element,x)=>({element,wyckoff:'1a',multiplicity:1,x,y:.2,z:.3});
    answer('wy-structure',{stopped:true,zStopped:{skipped:[3],cut:[2]},solutions:[{z:1,assignment:'Si 1a, O 1a',refinement:{R:.05},stopped:false,sites:[site('Si',.1),site('O',.4)]},{z:2,assignment:'Si 1a, Si 1a',refinement:{R:.07},stopped:true,sites:[site('Si',.1),site('Si',.6)]}]});
    w.Worker=Orig;await until(()=>!S.busy && !q('#solve [data-sv="sgt"]').disabled,'the end of the searches');
    q('#solve [data-sv="sgt"]').click();await until(()=>RV.solve.state.sgt && !S.busy,'the space-group test');
    S.parameterLinks=[{id:'link-1',source:{datasetId:ds.id,name:'bkg0'},target:{datasetId:other.id,name:'bkg0'},factor:1,offset:0}];
    const kinds=RV.fitHistory.exportData(true).records.map(r=>r.kind).join(' ');
    check(kinds==='fit fit cf wy' && !RV.solve.state.sgt.error,'The project to alter is not complete: '+kinds+' / '+(RV.solve.state.sgt.error || ''));
    const packed=await RV.project.pack(),mapped=await RV.project.pack({density:true});

    // ---- the file with some of its values altered, opened as a file is, and every place that shows it
    async function open(alter,file,entries){
      const zip=await w.JSZip.loadAsync(file || packed),doc=JSON.parse(await zip.file('project.json').async('string'));
      zip.file('project.json',alter(doc));if(entries)await entries(zip);
      const opened=RV.cmd.openProject(await RV.project.unpack(await zip.generateAsync({type:'arraybuffer'})));
      await until(()=>q('#dlg').open,'the question');q('#dlg .btns .primary').click();await opened;await frame();
    }
    const helped=new Set();
    async function unfold(){
      await until(()=>!S.busy,'the extraction');await frame();all('#work details:not([open])').filter(d=>d.offsetParent).forEach(d=>{d.open=true;});await frame();
      for(const e of all('#work [data-help-html]').filter(shown)){const h=e.dataset.helpHtml;if(!h.includes('x-bad') || helped.has(h))continue;helped.add(h);e.dispatchEvent(new w.PointerEvent('pointerover',{bubbles:true}));await frame();}
    }
    async function each(select){for(const v of [...q(select).options].map(o=>o.value)){change(q(select),v);await unfold();}}
    async function views(){
      for(const id of all('#result-tabs [role=tab],#command-tabs [role=tab]').map(t=>t.id)){
        q('#'+id).click();await unfold();
        if(/^tab-result-/.test(id))await each('#result-run-select');
        else if(id==='tab-structure-results')for(const kind of ['sgt','cf','wy']){RV.layout.structureResult(kind);await unfold();if(kind!=='sgt')await each('#structure-run-select');}
        else if(id==='tab-history')for(const m of ['rietveld','wppf']){q('[data-history-method="'+m+'"]').click();await unfold();await each('[data-history-run]');}
        else if(id==='tab-phases')for(const p of S.phases){St.selectPhase(p.key);await unfold();}
        else if(id==='tab-datasets')for(const d of S.datasets){q('[data-inspect-dataset="'+d.id+'"]').click();await unfold();}
      }
      RV.solve.reportSelected();
    }
    let opened=0;
    async function dialogs(){
      for(const [tab,buttons] of [['datasets',['#ds-inst','#ds-bkg','#ds-resolution','[data-edit-dataset]','[data-remove-dataset]','#ds-phases','[data-rs-helper]','[data-add-link]']],
        ['phases',['[data-edit-phase]','[data-remove-phase]','[data-act="sg-convert"]','[data-act="atom"]','[data-act="fragment"]','[data-act="model-to-datasets"]','[data-act="model-from-dataset"]','[data-phase-assign]','[data-restraints-edit]']]]){
        q('#tab-'+tab).click();St.selectPhase('p1');q('[data-inspect-dataset="'+ds.id+'"]').click();await unfold();
        for(const b of buttons){const e=all('#work '+b).find(shown);if(!e)continue;e.click();await frame();if(q('#dlg').open){opened++;q('#dlg').oncancel({preventDefault(){}});await frame();}}
      }
      // the altered formula of the page is refused for charge flipping; a Wyckoff solution has its own
      for(const kind of ['cf','wy']){const asked=RV.solve.exportTo(kind);await frame();if(q('#dlg').open){opened++;q('#dlg').oncancel({preventDefault(){}});}else check(kind==='cf','The dialog of a Wyckoff solution did not open: '+q('#status-msg').textContent);await asked;}
      // a peak of a Fourier map names the atom next to it (maps do not support the anomalous corrections)
      St.byId(ds.id).inst.anomalousEnabled=false;q('#tab-structure').click();await unfold();RV.fourier.state.opts.type='obs';await until(()=>{RV.fourier.run();return RV.fourier.state.result;},'the Fourier map');q('#tab-structure-results').click();RV.layout.structureResult('fo');await unfold();
      const peak=q('[data-fo-add]');check(peak,'No Fourier peak: '+q('#sv-fo-status').textContent);peak.click();await frame();check(q('#dlg').open && q('#dlg').textContent.includes('from "'),'The dialog of a peak does not name an atom: '+q('#dlg').textContent.slice(0,200));opened++;q('#dlg').oncancel({preventDefault(){}});
    }

    // 1. texts: names, labels, notes, messages, sources, the error of a run, the lines of the Log
    const TEXT=/^(name|dsName|phaseName|label|dataset|note|msg|source|formula|assignment|interpolation|element|wyckoff|wyck|laue|symbol|sgSymbol|err|backend|effectiveAlgorithm|stamp)$/,LABELS=['Si1','Ox1','Ti1'];
    const alter=(doc,test)=>(function walk(o,at){Object.keys(o).forEach(k=>{if(o[k] && typeof o[k]==='object')walk(o[k],Array.isArray(o)?at:k);else if(test(k,o[k],at))o[k]=bad(at+'.'+k);});return doc;})(doc,'project');
    await open(doc=>{
      alter(doc,(k,v)=>k==='err' || typeof v==='string' && TEXT.test(k) && !LABELS.includes(v) && !(k==='name' && /^(p\d+\.|bkg|zero)/.test(v)));
      // the label of an atom is part of the names of its parameters: altered everywhere at once
      return LABELS.reduce((text,l)=>text.replaceAll(l,JSON.stringify(bad('atom label')).slice(1,-1)),JSON.stringify(doc));
    });
    await views();await dialogs();
    check(!leaks.length,leaks.length+' leaks: '+leaks.slice(0,6).join('\n'));
    record('no text of a project becomes markup in a view, a run, a help or a dialog',{shown:[...written],dialogs:opened});

    // 2. numbers: the counts of a fit and of a search, and the wavelength
    written.clear();
    await open(doc=>JSON.stringify(alter(doc,(k,v,at)=>typeof v==='number' && at!=='pre' && /^(n|nVar|nInt|dof|iter|lambda1|trials|trialsDone|bestTrial|seconds|seed|rank|multiplicity|rawPeakCount|gridSize|truncatedTo|missingCount)$/.test(k))));
    await views();
    check(!leaks.length,leaks.length+' leaks: '+leaks.slice(0,6).join('\n'));
    record('a text in place of a number does not become markup either',{shown:[...written]});

    // 3. a run of History that cannot be read says so where it is shown; the project and its other runs are not affected
    await open(doc=>{const fit=doc.fitHistory.records.find(r=>r.kind==='fit' && r.method==='rietveld');doc.fitHistory.models[fit.model].forEach(p=>Object.assign(p,{number:999,symbol:'X 1',hall:'X 1'}));return JSON.stringify(doc);});
    const result=()=>all('#pane-solve [data-res-part="summary"]').filter(e=>e.offsetParent).map(e=>e.textContent).join(' | '),fits=m=>RV.fitHistory.list(m,'fit');let files=0;const link=w.HTMLAnchorElement.prototype.click;w.HTMLAnchorElement.prototype.click=function(){if(this.download)files++;else link.call(this);};
    St.setCalculation('rietveld');q('#tab-result-rietveld').click();await unfold();
    check(fits('rietveld').length && /This run cannot be read: /.test(result()),'The page does not say that the run cannot be read: '+result().slice(0,300));
    for(const kind of ['csv','report']){RV.results.save(kind);check(/This run cannot be read: /.test(q('#status-msg').textContent),'Saving '+kind+' of a run that cannot be read: '+q('#status-msg').textContent);}
    RV.pdf.report();check(/The report could not be written: /.test(q('#status-msg').textContent) && !files,'The PDF of a run that cannot be read: '+q('#status-msg').textContent);
    q('#tab-result-wppf').click();await unfold();check(fits('wppf').length && /Rwp/.test(result()) && !/This run cannot be read/.test(result()),'The other runs are not shown either: '+result().slice(0,300));
    w.HTMLAnchorElement.prototype.click=link;
    record('a run of History that cannot be read says so, and the others are shown');

    // 4. a density map whose values are not numbers
    await open(doc=>JSON.stringify(doc),mapped,async zip=>{const f=Object.values(zip.files).find(f=>!f.dir && /^density\//.test(f.name)),n=(await f.async('uint8array')).length/4;zip.file(f.name,new w.Uint8Array(w.Float32Array.from({length:n},(_,i)=>[NaN,Infinity,-Infinity][i%3]).buffer));});
    RV.layout.structureResult('cf');await unfold();const note=q('#sv-density-note').textContent;
    check(!q('#sv-cf-density').hidden && / voxels · \d+ triangles/.test(note) && q('#sv-cf-sites table'),'A density map without numbers: '+note);
    record('a density map whose values are not numbers does not disturb the page',{note:note.slice(0,120)});

    // 5. the second barrier: the page runs its own script files only
    const stopped=new Promise(r=>w.document.addEventListener('securitypolicyviolation',e=>r(e.violatedDirective),{once:true})),host=w.document.createElement('div');
    w.document.body.append(host);host.innerHTML='<img src="missing.png" onerror="window.ran=true">';
    const directive=await Promise.race([stopped,wait(5000)]);
    check(/^script-src/.test(directive) && !w.ran,'A script in markup can run: '+directive+' '+w.ran);host.remove();
    record('the page does not run a script brought by markup',{directive});
    check(!errors.length,'Uncaught errors: '+[...new Set(errors)].join('\n'));
    record('no uncaught error came up on the way');
    window.browserTestResult={ok:true,results};
  }catch(e){out.textContent=JSON.stringify({ok:false,failure:e.stack||e.message},null,2);window.browserTestResult={ok:false,failure:e.stack||e.message,results};}
})();
