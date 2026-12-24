/* Completed calculations are immutable checkpoints. Observation arrays are shared by
   dataKey; parameter/model records never contain copies of the powder patterns. The WPPF
   extraction a structure solution was made from (solution.I) is immutable too, and shared:
   one object for the solution on screen and for every run made from it. */
RV.fitHistory = (function () {
  'use strict';
  var St=RV.state,S=St.S,KINDS=['fit','cf','wy'],records=[],models={},data=Object.create(null),serial=1,method='lebail',busyView=false,active={},historySelected={};
  function clone(x){return JSON.parse(JSON.stringify(x,function(k,v){return ArrayBuffer.isView(v)?Array.from(v):v;}));}
  function bytes(x){return new TextEncoder().encode(JSON.stringify(x)).length;}
  // A copy of a structure solution without its density grids. The extraction stays the shared object, or becomes what
  // name gives for it (the key a file writes, see RV.project.extractionKeys).
  var GRIDS=['rho','bestRho','density','map','densityMap'];
  function solutionCopy(v,name){
    var out=JSON.parse(JSON.stringify(Object.assign({},v,{I:null}),function(k,x){var view=ArrayBuffer.isView(x);return (view || Array.isArray(x)) && GRIDS.indexOf(k)>=0?undefined:view?Array.from(x):x;}));
    out.I=name?name(v.I):v.I;return out;
  }
  function recordCopy(r,name){var out=clone(Object.assign({},r,{solution:null}));if(r.solution)out.solution=solutionCopy(r.solution,name);else delete out.solution;return out;}
  function phaseDoc(p){return {key:p.key,name:p.name,color:p.color,method:p.method,number:p.sg.number,symbol:p.sg.symbol,hall:p.sg.hall,axes:p.axes,profileType:p.profileType,separatedProfile:p.separatedProfile,broadening:p.broadening,poDir:p.poDir,constraints:p.constraints,restraints:RV.restraintsOf(p.restraints),atoms:p.atoms.map(function(a){return {label:a.label,type:a.type};}),v:p.v,fit:p.fit,provenance:p.provenance || null};}
  function observation(d){data[d.dataKey]={key:d.dataKey,tth:d.tth,y:d.y,sig:d.sig,weights:d.weights};return d.dataKey;}
  // The phases of the datasets as they are now. begin() takes them; they enter the table of models with the record, so
  // that nothing that runs meanwhile (the leave-page check) can drop them as unused.
  function modelOf(list){var keys=new Set();list.forEach(function(d){d.phases.forEach(function(k){keys.add(k);});});return clone(S.phases.filter(function(p){return keys.has(p.key);}).map(phaseDoc));}
  function storeModel(value){var json=JSON.stringify(value),key=Object.keys(models).find(function(k){return JSON.stringify(models[k])===json;});if(!key){key='model-'+serial++;models[key]=value;}return key;}
  function dataset(d){var atoms=St.atomicValues(d);return clone({id:d.id,dataKey:observation(d),name:d.name,color:d.color || null,inst:d.inst,phases:d.phases,p:Object.keys(d.p).reduce(function(o,n){o[n]=Number.isFinite(atoms[n])?atoms[n]:d.p[n];return o;},{}),step:d.step,fit:d.fit,esd:d.esd,stats:d.stats,ints:d.ints,apart:d.apart,sim:d.sim});}
  function options(){return clone({refinement:St.refinementOptions(),maxIter:S.settings.maxIter,tol:S.settings.tol,weight:S.settings.weight,shared:S.shared,limits:Object.keys(S.limits).reduce(function(o,k){o[k]=S.limits[k].map(function(v){return v===Infinity?'inf':v===-Infinity?'-inf':v;});return o;},{}),fitmode:St.load('fitmode') || 'single',disabledPhases:S.disabledPhases.slice(),parameterLinks:S.parameterLinks || []});}
  function begin(list,global){var ids=new Set(list.map(function(d){return d.id;})),sources=S.parameterLinks.filter(function(l){return ids.has(l.target.datasetId) && !ids.has(l.source.datasetId);}).map(function(l){return St.byId(l.source.datasetId);}).filter(function(d,i,a){return d && a.indexOf(d)===i;});return {dependencies:sources.map(dataset),method:S.calculation,time:new Date().toISOString(),model:modelOf(list.concat(sources)),options:options(),global:!!global,targets:list.map(function(d){return d.id;}),refined:list.map(function(d){return {id:d.id,names:St.fitNames(d)};})};}
  function complete(ticket,list,stopped){if(!ticket)return null;var included=list.filter(function(d){return d && d.stats && d.stats.ok!==false;});if(!included.length){gc();return null;}var r=Object.assign({},ticket,{model:storeModel(ticket.model),id:'run-'+serial++,kind:'fit',pinned:false,stopped:!!stopped,datasets:included.map(dataset)});r.bytes=recordBytes(r);records.push(r);active[r.method]={id:r.id};prune();RV.bus.emit('fitHistory');return r;}
  function solution(kind,value){var d=value && value.I && St.byId(value.I.dsId);if(!d)return null;var r=begin([d],false);r.model=storeModel(r.model);r.id='run-'+serial++;r.kind=kind;r.method='wppf';r.pinned=false;r.stopped=false;r.datasets=[dataset(d)];r.solution=solutionCopy(value);r.bytes=recordBytes(r);records.push(r);prune();RV.bus.emit('fitHistory');return r;}
  function gc(){var usedModels=new Set(records.map(function(r){return r.model;})),usedData=new Set();records.forEach(function(r){r.datasets.concat(r.dependencies || []).forEach(function(d){usedData.add(d.dataKey);});});S.datasets.forEach(function(d){usedData.add(d.dataKey);});Object.keys(models).forEach(function(k){if(!usedModels.has(k)){delete models[k];delete modelBytes[k];}});Object.keys(data).forEach(function(k){if(!usedData.has(k))delete data[k];});}
  // What a record takes by itself (r.bytes), the same whether it is kept or not. Its model and its extraction are shared:
  // they never change once stored, so each is measured once, and it is counted once in a set of records.
  function recordBytes(r){var own=Object.assign({},r,{bytes:undefined,pinned:undefined});if(r.solution)own.solution=Object.assign({},r.solution,{I:undefined});return bytes(own);}
  var modelBytes=Object.create(null),extractionBytes=new WeakMap();
  function modelSize(k){if(!(k in modelBytes))modelBytes[k]=bytes(models[k]);return modelBytes[k];}
  function extractionSize(I){
    var n=extractionBytes.get(I),pre=I.pre || {},Q=pre.Q || [],index=pre.index || [];
    if(n===undefined){n=bytes(Object.assign({},I,{pre:Object.assign({},pre,{Q:undefined,index:undefined})}))+Q.length*8+index.length*4;extractionBytes.set(I,n);}
    return n;
  }
  function sizeOf(list){
    var used=new Set(),extractions=new Set(),n=0;
    list.forEach(function(r){n+=r.bytes;used.add(r.model);if(r.solution)extractions.add(r.solution.I);});
    used.forEach(function(k){n+=modelSize(k);});extractions.forEach(function(I){n+=extractionSize(I);});
    return n;
  }
  function usage(){var observations=0;Object.keys(data).forEach(function(k){['tth','y','sig','weights'].forEach(function(f){if(data[k][f])observations+=data[k][f].length*8;});});return {history:sizeOf(records),observations:observations,count:records.length,pinned:records.filter(function(r){return r.pinned;}).length};}
  function isActive(r){return r.kind==='fit' && !!active[r.method] && active[r.method].id===r.id;}
  // the run of the live solution of its kind: that of the last search, or the one that Set or a project brought back
  function isLive(r){var v=r.kind!=='fit' && RV.solve?RV.solve.state[r.kind]:null;return !!v && v.historyId===r.id;}
  // Fits, charge-flipping and Wyckoff runs each have their own quota, in number (per method) and in size, so a structure
  // search never evicts a fit. In size a kind of search gets half of what the fits get: with the default budget all
  // three together stay below what a project file can hold (LIMITS in rv_project.js). The current fit of each method, the
  // last run of each kind of search and the run of its live solution are never evicted.
  function prune(){
    var budget=(S.settings.historyMB || 100)*1000000,limit=Math.max(1,S.settings.historyCount || 20),groups={},last={};
    records.forEach(function(r){last[r.kind]=r;if(r.pinned)return;var g=r.method+'|'+r.kind;(groups[g]=groups[g] || []).push(r);});
    function free(r){return !r.pinned && !isActive(r) && !isLive(r) && (r.kind==='fit' || r!==last[r.kind]);}
    var drop=new Set();Object.keys(groups).forEach(function(g){var list=groups[g],excess=list.length-limit;list.forEach(function(r){if(excess>0 && free(r)){drop.add(r);excess--;}});});
    KINDS.forEach(function(kind){
      var list=records.filter(function(r){return r.kind===kind && !drop.has(r);});
      while(sizeOf(list)>(kind==='fit'?budget:budget/2)){var r=list.find(free);if(!r)break;drop.add(r);list.splice(list.indexOf(r),1);}
    });
    if(drop.size)records=records.filter(function(r){return !drop.has(r);});
    gc();
  }
  // The limits applied again: they changed in Settings (one of them, or all by Reset settings), or an undo brought runs back. True when runs went.
  function applyLimits(){var n=records.length;prune();if(records.length===n)return false;RV.bus.emit('fitHistory');return true;}
  function find(id){return records.find(function(r){return r.id===id;}) || null;}
  function list(m,kind){return records.filter(function(r){return (!m || r.method===m) && (!kind || r.kind===kind);});}
  function keep(id,on){var r=find(id);if(!r)return;records=records.map(function(old){return old===r?Object.assign({},old,{pinned:!!on}):old;});prune();RV.bus.emit('fitHistory');}
  function historyDisplay(){var choices=list(method).slice().reverse(),r=choices.find(function(item){return item.id===historySelected[method];}) || choices[0];return r?[r]:[];}
  function historyPicker(){var chosen=historyDisplay()[0];return '<label class="history-picker">Run <select data-history-run aria-label="History run">'+(list(method).slice().reverse().map(function(r){return '<option value="'+r.id+'"'+(r.pinned?' data-kept="true"':'')+(chosen && chosen.id===r.id?' selected':'')+'>'+RV.ui.esc((r.pinned?'★ Kept · ':'')+new Date(r.time).toLocaleString()+' - '+(r.kind==='fit'?RVCore.METHOD_LABELS[r.method]:r.kind)+' - '+r.id)+'</option>';}).join('') || '<option>No completed run</option>')+'</select></label>';}
  // The current fit of a method: the last one, or the one Set brought back; null when it was undone, whatever was kept.
  function latest(m){var selected=active[m],r=selected && find(selected.id);if(!r)return null;return selected.datasetId?Object.assign({},r,{datasets:r.datasets.filter(function(d){return d.id===selected.datasetId;})}):r;}
  function observationFor(d){return data[d.dataKey] || S.datasets.find(function(x){return x.dataKey===d.dataKey;});}
  function materialize(r){var defs=models[r.model];if(!defs)throw new Error('The saved model is missing.');var doc={format:RV.project.FORMAT,version:RV.project.VERSION,calculation:r.method,phases:defs,settings:Object.assign({},S.settings,r.options.refinement,{weight:r.options.weight}),shared:r.options.shared,limits:r.options.limits,datasets:r.datasets.concat(r.dependencies || []).map(function(d){var raw=observationFor(d);if(!raw)throw new Error('Observations for '+d.name+' are missing.');return Object.assign({},d,{tth:raw.tth,y:raw.y,sig:raw.sig,weights:raw.weights,apart:Object.keys(d.apart || {})});})};return St.prepareProject(doc);}
  // Repeated UI events can render the same immutable run several times during a
  // method switch. Keep its evaluated patterns rather than solving WPPF again.
  var resultPlots=new WeakMap();
  function withResult(r,fn){
    if(!r || busyView)return fn();
    var pj=materialize(r),cache=resultPlots.get(r);
    if(!cache || cache.tables!==S.tables){cache={tables:S.tables,plots:new Map()};resultPlots.set(r,cache);}
    var before={calculation:S.calculation,datasets:S.datasets,phases:S.phases,sel:S.sel,focus:S.focus,phaseSel:S.phaseSel,settings:S.settings,shared:S.shared,limits:S.limits,parameterLinks:S.parameterLinks,disabledPhases:S.disabledPhases};
    busyView=true;
    try{
      S.calculation=r.method;S.phases=pj.phases;
      var all=r.datasets.concat(r.dependencies || []);
      S.datasets=pj.raws.map(function(raw,i){return Object.assign({},all[i],{tth:observationFor(all[i]).tth,y:observationFor(all[i]).y,sig:observationFor(all[i]).sig,weights:observationFor(all[i]).weights,calc:cache.plots.get(all[i].id) || null,mem:{},step:all[i].step});});
      S.sel=new Set(r.datasets.map(function(d){return d.id;}));S.focus=null;
      S.phaseSel=S.phases.some(function(p){return p.key===before.phaseSel;})?before.phaseSel:S.phases[0] && S.phases[0].key;
      S.settings=pj.settings;S.shared=pj.shared;S.limits=pj.limits;S.parameterLinks=r.options.parameterLinks || [];S.disabledPhases=r.options.disabledPhases || [];
      return fn();
    }finally{
      S.datasets.forEach(function(d){if(d.calc)cache.plots.set(d.id,d.calc);});
      Object.keys(before).forEach(function(k){S[k]=before[k];});busyView=false;
    }
  }
  /* The same content: the order of the fields does not count, and neither does the difference between a field that is
     missing, null or a number that is not finite (NaN is null in a record). */
  function same(a,b){
    function bare(v){return v===undefined || typeof v==='number' && !Number.isFinite(v)?null:v;}
    a=bare(a);b=bare(b);
    if(a===b)return true;
    if(!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b))return false;
    if(Array.isArray(a))return a.length===b.length && a.every(function(v,i){return same(v,b[i]);});
    return Object.keys(a).every(function(k){return same(a[k],b[k]);}) && Object.keys(b).every(function(k){return Object.prototype.hasOwnProperty.call(a,k) || bare(b[k])===null;});
  }
  // Whether the working setup is another than the one of the run r.
  function changed(r){
    if(!r)return false;
    function sorted(list){return (list || []).slice().sort();}
    // Le Bail and WPPF have no use for the atoms: a run of theirs keeps the values that Rietveld gave them (see dataset())
    function values(p){if(r.method==='rietveld')return p;var out={};Object.keys(p).forEach(function(n){if(RVCore.classify(n).kind!=='atom')out[n]=p[n];});return out;}
    if(r.options.weight!==S.settings.weight || !same(sorted(r.options.disabledPhases),sorted(S.disabledPhases)) || !same(r.options.parameterLinks || [],S.parameterLinks))return true;
    return (models[r.model] || []).some(function(p){var live=St.phaseByKey(p.key);return !live || !same(p,phaseDoc(live));}) ||
      r.datasets.some(function(old){var d=St.byId(old.id);return !d || d.dataKey!==old.dataKey || !same(old.inst,d.inst) || !same(values(old.p),values(d.p));});
  }
  /* The run r brings back its own phases into doc (see merged). What it does not hold stays as it is now: the other
     datasets, and the values of the other methods. For a phase that has other axes or another origin in the run than now
     (converted since) these values are changed: the cells go to the axes of the run, and the atoms are those of the run,
     because an origin is not recorded. Returns the names of the phases for which there were such values. */
  function rebase(r,chosen,doc){
    var own=new Map(chosen.concat(r.dependencies || []).map(function(d){return [d.id,d];})),CELL=['a','b','c','alpha','beta','gamma'];
    return models[r.model].filter(function(p){
      var live=St.phaseByKey(p.key),sg=St.resolveSG(p.number,p.hall),pre=p.key+'.',M=live && St.axesChange(live.axes,p.axes),n=0;
      if(!live || !sg || !M && !elsewhere(live,p,sg))return false;
      function mine(name){var c=RVCore.classify(name);return c.phase===p.key && (c.kind==='atom' || !!M && c.kind==='cell');}
      function put(o,from){   // o: the values of a dataset or of a method in it, from: where the atoms are
        var was=St.cellOf(live,o.p);if(!was)return;
        var cell=M && normaliseCell(SGConvert.transformCell(was,M),sg.system,sg.uniqueAxis),fit=o.fit || (o.fit={}),free=RVCore.cellParams(sg.system,sg.uniqueAxis),ticked=CELL.some(function(c){return fit[pre+c];});
        [o.p,o.mem || {}].forEach(function(m){Object.keys(m).forEach(function(k){if(mine(k))delete m[k];});});
        if(M)CELL.forEach(function(c){o.p[pre+c]=cell[c];fit[pre+c]=ticked && free.indexOf(c)>=0;});
        Object.keys(p.v).forEach(function(k){if(RVCore.classify(k).kind==='atom')o.p[k]=Number.isFinite(from[k])?from[k]:p.v[k];});
        o.esd={};o.stats=null;if(o.ints)o.ints=null;n++;
      }
      doc.datasets.forEach(function(d){
        var held=own.get(d.id);if(!held)put(d,p.v);
        Object.keys(d.calculations || {}).forEach(function(m){if(!held || m!==r.method)put(d.calculations[m],held?held.p:p.v);});
      });
      // the limits and links kept with the other methods are of the old cell and atoms too
      Object.keys(doc.calculationOptions).forEach(function(m){
        var c=doc.calculationOptions[m];if(!c || m===r.method)return;
        Object.keys(c.limits || {}).forEach(function(k){if(mine(k))delete c.limits[k];});
        c.parameterLinks=(c.parameterLinks || []).filter(function(l){return !mine(l.source.name) && !mine(l.target.name);});
      });
      return n>0;
    }).map(function(p){return p.name;});
  }
  // Whether the phase of a run (p) has another origin than now (live), in the same axes: at least half of the atoms with the
  // same labels are at other places. An atom moved by hand is no other origin.
  function elsewhere(live,p,sg){
    function at(v,label){return ['x','y','z'].map(function(c){return v[p.key+'.'+label+'.'+c];});}
    var cell=St.cellOf(live,live.v),both=live.atoms.filter(function(a){return at(p.v,a.label).every(Number.isFinite);}),moved=both.filter(function(a){return !St.samePlace(sg.ops,cell,at(p.v,a.label),at(live.v,a.label));});
    return both.length>0 && 2*moved.length>=both.length;
  }
  // The project as it is now, with the phases, the settings and the chosen datasets of the run r in it: what is there
  // already keeps its place in the lists, what is gone comes back at their end. The method is already that of the run.
  function merged(r,chosen){
    var doc=JSON.parse(St.projectJSON([],{metadataOnly:true,noHistory:true}));
    function put(list,news,id){var left=new Map(news.map(function(x){return [x[id],x];})),out=list.map(function(x){var n=left.get(x[id]);left.delete(x[id]);return n || x;});return out.concat(Array.from(left.values()));}
    doc.phases=put(doc.phases,clone(models[r.model]),'key');
    doc.datasets=put(doc.datasets,chosen.concat(r.dependencies || []).map(function(d){var live=St.byId(d.id);return Object.assign(clone(d),{calculations:live?clone(live.calculations || {}):{},apart:Object.keys(d.apart || {})});}),'id');
    // the observations are never changed: the arrays themselves, not copies
    doc.datasets.forEach(function(d){var raw=observationFor(d);['tth','y','sig','weights'].forEach(function(f){d[f]=raw[f];});});
    doc.parameterLinks=clone(r.options.parameterLinks || []);doc.disabledPhases=r.options.disabledPhases || [];
    doc.settings=Object.assign(doc.settings,r.options.refinement,{weight:r.options.weight});doc.settings.inst.bkgType=chosen[0].inst.bkgType;
    doc.shared=clone(r.options.shared);doc.limits=clone(r.options.limits);doc.calculationOptions[r.method]=clone(r.options);
    doc.fitHistory=Object.assign(exportData(true),{observations:Object.values(data)});
    return doc;
  }
  function restore(id,onlyId){if(S.busy)throw new Error('Wait for the running calculation.');var r=find(id);if(!r)throw new Error('Calculation no longer retained.');if(onlyId && r.global)throw new Error('Restore a global fit as a complete set.');var chosen=onlyId?r.datasets.filter(function(d){return d.id===onlyId;}):r.datasets;if(!chosen.length)throw new Error('No saved dataset.');
    // A record names its datasets by id; a live dataset with that id but other observations is another pattern, never replaced by the run.
    chosen.concat(r.dependencies || []).forEach(function(d){var live=St.byId(d.id);if(live && live.dataKey!==d.dataKey)throw new Error('This run belongs to '+d.name+', but its dataset number is now used by '+live.name+', another pattern: setting the run would replace it, so nothing was changed.');});
    materialize(r);
    // a structure run also takes the place of the live solution, which an undo has to bring back
    RV.history.take('Set calculation '+r.id,{undone:r.kind==='fit' || !RV.solve?null:RV.solve.putBack(r.kind,r.id)});
    var pj,rebased;try{St.setCalculation(r.method);var doc=merged(r,chosen);rebased=rebase(r,chosen,doc);pj=St.prepareProject(doc);}catch(e){RV.history.undo(true);throw e;}   // refused: as before Set
    pj.minNextId=S.nextId;pj.minNextPhase=S.nextPhase;pj.holdNotes=true;St.commitProject(pj);/* its notes in the words of a History restore, not those of an opened project */(pj.notes || []).forEach(function(w){RV.ui.log('Set calculation '+r.id+': '+w+'.','warn');});if(pj.notes && pj.notes.length)RV.ui.toast('Calculation '+r.id+' was set, but '+pj.notes.length+' of its settings '+(pj.notes.length===1?'was':'were')+' not usable and left out (see the Log).','warn');if(rebased.length)RV.ui.toast(rebased.join(', ')+(rebased.length===1?' has':' have')+' other axes or another origin in this run than before. For the other datasets and methods the cell was converted, and the atoms are those of the run: fit them again.','warn');St.selectIds(chosen.map(function(d){return d.id;}));St.store('fitmode',r.global?'global':'single');chosen.forEach(function(old){var d=St.byId(old.id);if(d)d.ints=clone(old.ints);});if(r.kind==='fit')active[r.method]={id:r.id,datasetId:onlyId || null};RV.bus.emit('fitmode');RV.bus.emit('stats');RV.bus.emit('params',{});RV.bus.emit('fitHistory');// after the events: the shown intensities are compared with the restored values (prepared and staleNote in RV.solve)
  if(r.kind!=='fit' && RV.solve && !RV.solve.adoptSolution(r.kind,solutionCopy(r.solution),r.id))RV.ui.toast('The solution is shown, but its phase or dataset is no longer in the project, so its intensities were not restored.','warn');return r;}
  // extraction: what to write for the extraction of a solution; without it the object itself
  function exportData(metadataOnly,extraction){S.datasets.forEach(observation);gc();return {active:clone(active),serial:serial,records:records.map(function(r){return recordCopy(r,extraction);}),models:clone(models),observations:Object.keys(data).map(function(k){var d=data[k],o={key:k};if(!metadataOnly)['tth','y','sig','weights'].forEach(function(f){o[f]=d[f]?Array.from(d[f]):null;});return o;})};}
  // the numbers of the runs and of their models come from one counter
  function numberOf(id){return +/\d+$/.exec(id)[0];}
  function importData(doc){modelBytes=Object.create(null);resultPlots=new WeakMap();historySelected={};active=clone(doc && doc.active || {});records=(doc && doc.records || []).map(function(r){return recordCopy(r);});models=clone(doc && doc.models || {});data=Object.create(null);(doc && doc.observations || []).forEach(function(d){data[d.key]={key:d.key,tth:ArrayBuffer.isView(d.tth)?d.tth:Float64Array.from(d.tth || []),y:ArrayBuffer.isView(d.y)?d.y:Float64Array.from(d.y || []),sig:d.sig?(ArrayBuffer.isView(d.sig)?d.sig:Float64Array.from(d.sig)):null,weights:d.weights?(ArrayBuffer.isView(d.weights)?d.weights:Float64Array.from(d.weights)):null};});serial=records.map(function(r){return r.id;}).concat(Object.keys(models)).reduce(function(n,id){return Math.max(n,1+numberOf(id));},doc && doc.serial || 1);S.datasets.forEach(observation);gc();
    if(doc && doc.dropped && doc.dropped.length && RV.ui)RV.ui.log('History: '+doc.dropped.length+' saved run(s) were left out because their observations are not in the project: '+doc.dropped.join(', ')+'.','warn');
    RV.bus.emit('fitHistory');}
  function undoSnapshot(){S.datasets.forEach(observation);return {active:clone(active),records:records.slice(),models:Object.assign({},models),observations:Object.values(data)};}
  /* Undo puts the fits back as they were at the restore point; a fit made since goes with the values it gave. The structure
     runs made since stay, and so do kept fits: no undone edit made them, and there is no redo to bring them back. Keep is
     not undone either. Run numbers are never given twice, so the historyId of a solution always means its own run. The
     limits are applied once the whole step is undone (RV.history): only then is it known which solution is live. */
  function undoTo(snap){
    var now=new Map(records.map(function(r){return [r.id,r];})),then=new Set(snap.records.map(function(r){return r.id;}));
    records=snap.records.map(function(r){return now.get(r.id) || r;}).concat(records.filter(function(r){return !then.has(r.id) && (r.kind!=='fit' || r.pinned);}));
    records.sort(function(a,b){return a.id.slice(4)-b.id.slice(4);});
    active=clone(snap.active);models=Object.assign({},snap.models,models);
    snap.observations.forEach(function(o){if(!data[o.key])data[o.key]=o;});
    S.datasets.forEach(observation);gc();RV.bus.emit('fitHistory');
  }
  function plain(x){return !!x && typeof x==='object' && !Array.isArray(x);}
  function texts(x){return Array.isArray(x) && x.every(function(v){return typeof v==='string';});}
  function validId(n){return Number.isSafeInteger(n) && n>0;}
  function validDataset(d){return plain(d) && validId(d.id) && typeof d.name==='string' && typeof d.dataKey==='string' && plain(d.inst) && plain(d.p) && texts(d.phases);}
  // Read from a file: a WPPF extraction, and a charge-flipping ('cf') or Wyckoff ('wy') solution. What the panels, the
  // report and Set need of them, which RV.solve always writes.
  function plains(x){return Array.isArray(x) && x.every(plain);}
  function text(x){return x==null || typeof x==='string';}
  function number(x){return x==null || Number.isFinite(x);}
  function placedSites(list){return plains(list) && list.every(function(s){return ['x','y','z'].every(function(c){return Number.isFinite(s[c]);});});}
  // the axes and the cell of a phase when a result was made from it (RV.state.axesIssue)
  function validMade(x){return St.validAxes(x.axes) && plain(x.cell) && ['a','b','c','alpha','beta','gamma'].every(function(c){return Number.isFinite(x.cell[c]);});}
  function validExtraction(I){
    return plain(I) && plain(I.sg) && validMade(I) && typeof I.phaseKey==='string' && validId(I.dsId) &&
      ['stamp','phaseName','dsName'].every(function(k){return typeof I[k]==='string';}) && plains(I.det) && plains(I.refl) && (I.pre==null || plain(I.pre));
  }
  function validSearch(s){return plain(s) && plains(s.trials) && plain(s.quality) && plains(s.quality.shells);}
  function validStop(r){return plain(r) && (typeof r.salvaged==='string' && !!r.salvaged || plain(r.zStopped) && Array.isArray(r.zStopped.skipped) && Array.isArray(r.zStopped.cut));}
  function validSolution(kind,v){
    return plain(v) && plain(v.o) && validExtraction(v.I) && text(v.formula) &&
      (kind==='cf'?plain(v.best) && placedSites(v.sites) && number(v.Z) && text(v.err) && plains(v.failed) && (v.structure==null || plain(v.structure)) && (v.unplaced===undefined || texts(v.unplaced)) && (v.search===undefined || validSearch(v.search)):
        validStop(v.results) && texts(v.log) && plains(v.sols) && !!v.sols.length && v.sols.every(function(s){return placedSites(s.sites) && number(s.z);}));
  }
  // the options of a run that the panels and Set read as they are; the others are checked when they are used
  function validOptions(o){
    return plain(o) && plain(o.refinement) && ['lm','pt'].includes(o.refinement.algorithm) && (o.disabledPhases==null || texts(o.disabledPhases)) &&
      (o.parameterLinks==null || Array.isArray(o.parameterLinks) && o.parameterLinks.every(St.validLink)) &&
      (o.limits==null || plain(o.limits) && Object.keys(o.limits).every(function(n){return Array.isArray(o.limits[n]);}));
  }
  function validRun(r,models){
    return plain(r) && typeof r.id==='string' && /^run-[0-9]{1,15}$/.test(r.id) && RVCore.METHODS.includes(r.method) && KINDS.includes(r.kind) && typeof r.model==='string' && Array.isArray(models[r.model]) &&
      Array.isArray(r.datasets) && !!r.datasets.length && r.datasets.every(validDataset) && Array.isArray(r.dependencies) && r.dependencies.every(validDataset) &&
      Array.isArray(r.refined) && r.refined.every(function(d){return plain(d) && texts(d.names);}) && validOptions(r.options) &&
      (r.kind==='fit'?r.solution===undefined:r.method==='wppf' && validSolution(r.kind,r.solution));
  }
  // The history of a project being read. `available` lists the dataKeys whose observations the project itself carries.
  // A record whose observations are nowhere is dropped (it could never be Set) and named in `dropped`.
  function validate(doc,available){
    if(!doc)return null;
    if(!plain(doc) || !Array.isArray(doc.records) || !plain(doc.models) || !Object.keys(doc.models).every(function(k){return /^model-[0-9]{1,15}$/.test(k);}) || !Array.isArray(doc.observations))throw new Error('Invalid calculation history.');
    var out=clone(Object.assign({},doc,{records:[],observations:[]})),keys=new Set(available || []),seen=new Set(),top=Object.keys(out.models).reduce(function(n,k){return Math.max(n,numberOf(k));},0);out.observations=doc.observations;out.dropped=[];
    out.observations.forEach(function(o){if(!o || typeof o.key!=='string')throw new Error('Invalid calculation history observations.');if(o.tth && o.y && o.tth.length && o.tth.length===o.y.length)keys.add(o.key);});
    doc.records.forEach(function(source){
      if(!validRun(source,out.models) || seen.has(source.id))throw new Error('Invalid calculation checkpoint'+(plain(source) && source.id?' '+source.id:'')+'.');
      var r=recordCopy(source);seen.add(r.id);top=Math.max(top,numberOf(r.id));
      r.pinned=r.pinned===true;r.global=r.global===true;r.stopped=r.stopped===true;r.bytes=recordBytes(r);
      if(r.datasets.concat(r.dependencies).every(function(d){return keys.has(d.dataKey);}))out.records.push(r);else out.dropped.push(r.id);
    });
    out.serial=Math.max(Number.isSafeInteger(out.serial) && out.serial<1e15?out.serial:1,top+1);
    // the current fit of each method: a fit of that method, of one of its datasets when one is named (Set dataset)
    var current=plain(out.active)?out.active:{};out.active={};
    RVCore.METHODS.forEach(function(m){
      var a=plain(current[m])?current[m]:{},r=out.records.find(function(r){return r.id===a.id && r.kind==='fit' && r.method===m;});
      if(r)out.active[m]=Object.assign({id:r.id},r.datasets.some(function(d){return d.id===a.datasetId;})?{datasetId:a.datasetId}:{});
    });
    return out;
  }
  // ---------------------------------------------------------------- full description of one run (shown in History and saved as a report)
  function num(v){if(typeof v==='boolean')return v?'yes':'no';if(typeof v!=='number')return v==null || v===''?'—':String(v);if(!Number.isFinite(v))return v===Infinity?'inf':v===-Infinity?'-inf':'—';if(Number.isInteger(v))return String(v);var a=Math.abs(v);return a!==0 && (a>=1e5 || a<1e-3)?v.toExponential(4):String(+v.toPrecision(6));}
  function pctOf(v){return Number.isFinite(v)?(v*100).toFixed(2)+' %':'—';}
  function runTitle(r){return r.kind==='fit'?RVCore.METHOD_LABELS[r.method]:r.kind==='cf'?'Charge flipping':r.kind==='wy'?'Wyckoff search':String(r.kind);}
  // A structure run is recorded only when it has a result. Charge flipping can fail after its map was made (placing it, a
  // crash after the best start): err then gives the reason, and the Note row of the run shows it.
  function runStatus(r){
    if(r.kind==='fit')return r.stopped?'Stopped':r.datasets.every(function(d){return d.stats && /^converged/.test(d.stats.msg);})?'Converged':'Completed';
    if(r.kind==='wy')return RV.solve.wyStatus(r.solution) || 'Completed';
    return r.solution.stopped?'Stopped':r.solution.err?'Ended with error':'Completed';
  }
  function phaseNames(r){var names={};(models[r.model] || []).forEach(function(p){names[p.key]=p.name;});return names;}
  function paramLabel(n,names){return String(n).replace(/^(p\d+)\./,function(m,k){return (names[k] || k)+' · ';});}
  // sizes are stored in µm and shown in nm, here as in the panels
  function valueLabel(n,names){return paramLabel(n,names)+(St.isSizeParam(n)?' (nm)':'');}
  function valueOf(n,v){return num(Number.isFinite(v)?St.toDisplay(n,v):v);}
  function scalars(o,skip){return Object.keys(o || {}).filter(function(k){var v=o[k];return (skip || []).indexOf(k)<0 && v!==null && typeof v!=='object' && typeof v!=='function';}).map(function(k){return [k,o[k]];});}
  function runSections(r){
    var names=phaseNames(r),o=r.options || {},ref=o.refinement || {},out=[];
    out.push({title:'Run',open:true,kv:[['Record',r.id],['Time',new Date(r.time).toLocaleString()],['Calculation',runTitle(r)+(r.kind!=='fit'?' (from '+RVCore.METHOD_LABELS[r.method]+' intensities)':'')],['Mode',r.global?'Global':'Individual'],['Status',runStatus(r)],['Kept',!!r.pinned],
      ['Datasets',r.datasets.map(function(d){return d.name;}).join(', ')],['Fixed parameter sources',(r.dependencies || []).map(function(d){return d.name;}).join(', ') || 'none'],['Max iterations',o.maxIter],['Min χ² change',o.tol],['Weighting',o.weight],['Fit mode setting',o.fitmode],
      ['Disabled phases',(o.disabledPhases || []).map(function(k){return names[k] || k;}).join(', ') || 'none'],['Parameter links',(o.parameterLinks || []).length],['Stored size',(r.bytes/1000).toFixed(1)+' kB'+(r.solution?', and '+(extractionSize(r.solution.I)/1000).toFixed(1)+' kB of WPPF intensities stored once for all the runs made from them':'')]].concat(scalars(ref).map(function(kv){return ['Refinement: '+kv[0],kv[1]];}))});
    var g=r.global && r.datasets[0] && r.datasets[0].stats && r.datasets[0].stats.globalSummary;
    if(g)out.push({title:'Global fit summary',open:true,kv:[['Points',g.n],['Refined variables',g.nVar],['Free intensities',g.nInt],['Degrees of freedom',g.dof],['χ²',g.chi2],['Reduced χ²',g.chi2red],['GOF',g.GOF],['Rp',pctOf(g.Rp)],['Rwp',pctOf(g.Rwp)],['Rexp',pctOf(g.Rexp)],['Iterations',g.iter],['Algorithm',g.algorithm],['Result',g.msg]]});
    var phases=models[r.model] || [];
    if(phases.length)out.push({title:'Phases ('+phases.length+')',head:['Phase','Space group','Method','Profile','Atoms','Restraints','Origin'],rows:phases.map(function(p){var rs=RV.restraintsOf(p.restraints),nr=typeof AtomRestraints!=='undefined' && AtomRestraints.hasRules(rs)?AtomRestraints.parse(rs.text).windows.length:0;return [p.name,p.symbol+' ('+p.number+')',p.method,p.profileType || '—',(p.atoms || []).map(function(a){return a.label+(a.type && a.type!==a.label.replace(/\d+$/,'')?' ('+a.type+')':'');}).join(', ') || 'none',nr,p.provenance?(p.provenance.label || p.provenance.kind)+(p.provenance.dataset?', '+p.provenance.dataset:''):'—'];})});
    if(r.solution)out=out.concat(solutionSections(r.kind,r.solution));
    var limits=o.limits || {},limitRows=Object.keys(limits).map(function(k){return [valueLabel(k,names),valueOf(k,limits[k][0]),valueOf(k,limits[k][1])];});
    if(limitRows.length)out.push({title:'Parameter limits ('+limitRows.length+')',head:['Parameter','Lower','Upper'],rows:limitRows});
    var shared=o.shared && typeof o.shared==='object'?Object.keys(o.shared).filter(function(k){return o.shared[k];}):[];
    if(shared.length)out.push({title:'Shared in global fits ('+shared.length+')',kv:[['Parameters',shared.map(function(k){return paramLabel(k,names);}).join(', ')]]});
    return out;
  }
  function datasetSections(r,d){
    var names=phaseNames(r),st=d.stats || {},out=[],refinedNames=((r.refined || []).find(function(x){return x.id===d.id;}) || {}).names || Object.keys(d.fit || {}).filter(function(n){return d.fit[n];});
    var refined=new Set(refinedNames),esd=d.esd || {};
    out.push({title:'Statistics',open:true,kv:[['Result',st.msg || (st.ok===false?'failed':'—')],['Calculation',st.calculation],['Points fitted',st.n],['Refined variables',st.nVar],['Free intensities',st.nInt],['Iterations',st.iter],['Rp',pctOf(st.Rp)],['Rwp',pctOf(st.Rwp)],['Rexp',pctOf(st.Rexp)],['(Rwp/Rexp)²',st.gof],['χ²',st.chi2],['Reduced χ²',st.chi2red],['Global reduced χ²',st.globalChi2red],
      ['Algorithm',st.effectiveAlgorithm || st.algorithm],['Max iterations',st.maxIter],['Min χ² change',st.tol],['Weighting',st.weight],['Covariance usable',st.covarianceOK],['Time',Number.isFinite(st.ms)?(st.ms/1000).toFixed(2)+' s':'—']]});
    if(st.phases && st.phases.length)out.push({title:'Phase agreement',open:true,head:['Phase','Method','R_Bragg','R_F','Reflections'],rows:st.phases.map(function(p){return [names[p.key] || p.key,p.method,p.method==='rietveld'?pctOf(p.RBragg):'—',p.method==='rietveld'?pctOf(p.RF):'—',p.nRefl];})});
    var warn=[].concat(st.fitWarnings || [],st.constraintWarnings || []).map(String);
    Object.keys(st.uncertaintyIssues || {}).forEach(function(k){var v=st.uncertaintyIssues[k];if(v)warn.push(paramLabel(k,names)+': '+(typeof v==='object'?JSON.stringify(v):v));});
    if(warn.length)out.push({title:'Warnings ('+warn.length+')',open:true,head:['Message'],rows:warn.map(function(w){return [w];})});
    var p=d.p || {},params=Object.keys(p).sort(function(a,b){return (refined.has(b)-refined.has(a));});
    out.push({title:'Parameters ('+refinedNames.length+' refined of '+params.length+')',open:true,head:['Parameter','Value','e.s.d.','Refined'],rows:params.map(function(n){return [valueLabel(n,names),valueOf(n,p[n]),Number.isFinite(esd[n])?valueOf(n,esd[n]):'—',refined.has(n)?'✓':''];})});
    var inst=d.inst || {},ikv=scalars(inst);
    if(Array.isArray(inst.bkgX))ikv.push(['Background anchors (2θ)',inst.bkgX.map(num).join(', ') || 'none']);
    if(Array.isArray(inst.bkgPoints) && inst.bkgPoints.length)out.push({title:'Chebyshev background point targets',head:['2theta (deg)','Intensity','Use'],rows:inst.bkgPoints.map(function(p){return [num(p.x),num(p.y),p.use?'yes':'no'];})});
    if(Array.isArray(inst.excl))ikv.push(['Excluded regions (2θ)',inst.excl.map(function(x){return num(x[0])+'–'+num(x[1]);}).join(', ') || 'none']);
    out.push({title:'Instrument and background',kv:ikv});
    var an=st.anomalousData;
    if(an)out.push({title:'Anomalous scattering',kv:[['Enabled',an.enabled],['Source',an.source],['Wavelength (A)',an.wavelength],['Energy (eV)',an.energyEV],['Interpolation',an.interpolation || 'none']],head:['Element','f′ (electrons)','f″ (electrons)'],rows:Object.keys(an.map || {}).sort().map(function(el){return [el,an.map[el][0],an.map[el][1]];})});
    return out;
  }
  function solutionSections(kind,v){
    var out=[],I=v.I,sg=I.sg,o=v.o;
    if(kind==='cf'){
      out.push({title:'Charge-flipping solution',open:true,kv:[['Phase',I.phaseName],['Dataset',I.dsName],['Space group',sg.symbol?sg.symbol+' ('+sg.number+')':'—'],['Intensities',v.n],['Input note',v.note],['Best R',v.best && v.best.bestR],['Random starts done',v.trialsDone+' of '+v.trials],['Failed starts',v.failed.map(function(x){return x.start+': '+x.error;}).join('; ') || 'none'],['Best start',v.bestTrial],['Grid',v.grid+'³'+(v.auto?' (auto)':'')],
        ['Cycles',o.iterations],['Threshold δ/σ',o.threshold],['Weak fraction',o.weakFraction],['Symmetry λ',o.symLambda],['Seed',v.seed!=null?v.seed:'—'],['Adaptive',!!v.search],['Symmetry correlation',v.structure && v.structure.symmetryCorrelation],['Formula unit',v.formula || '—'],['Z',v.Z],['Stopped',!!v.stopped],['Time',v.seconds+' s'],['Note',v.err || '—']]});
      if(v.sites && v.sites.length)out.push({title:'Sites ('+v.sites.length+')',open:true,head:['#','Element','Wyckoff','x','y','z','Mult.','Height (rel.)','Used'],rows:v.sites.map(function(s){return [s.rank,s.element || '—',s.wyck || '—',num(s.x),num(s.y),num(s.z),s.mult,num(s.relative),s.use?'✓':''];})});
      if(v.search && v.search.trials)out.push({title:'Random starts ('+v.search.trials.length+')',head:['Start','Seed','δ/σ','Weak fraction','Symmetry λ','CF R','Map correlation'],rows:v.search.trials.map(function(t){return [t.start,t.seed,t.threshold,t.weakFraction,t.symLambda,t.error || num(t.bestR),t.mapCorrelation==null?'not compared':num(t.mapCorrelation)];})});
    } else if(kind==='wy'){
      var sols=v.sols || [];
      out.push({title:'Wyckoff search',open:true,kv:[['Phase',I.phaseName],['Dataset',I.dsName],['Space group',sg.symbol?sg.symbol+' ('+sg.number+')':'—'],['Formula unit',v.formula],['Intensities',v.n],['Input note',v.note],['Particles',o.particles],['Iterations',o.iterations],['Restarts',o.restarts],['Seed',o.seed!=null?o.seed:'—'],['Density window',o.rhoMin!=null?o.rhoMin+'–'+o.rhoMax+' g/cm³':'—'],
        ['Distance constraints',(v.vc && v.vc.windows || []).length],['Chosen solution',sols.length?'Z = '+(sols[v.pick] || sols[0]).z:'—'],['Stopped',RV.solve.wyStopSummary(v) || 'no'],['Kept after',v.salvaged || '—'],['Time',v.seconds+' s']]});
      if(sols.length)out.push({title:'Solutions ('+sols.length+')',open:true,head:['Z','ρ (g/cm³)','wR(F²)','Search wR2','Assignment','Ranked'],rows:sols.map(function(s){return [s.z,num(s.rho),s.refinement && Number.isFinite(s.refinement.R)?pctOf(s.refinement.R):'not refined'+(s.refinement && s.refinement.skipped?' ('+s.refinement.skipped+')':''),Number.isFinite(s.searchCC)?pctOf(1-s.searchCC):'—',s.assignment || '—',s.ranked===false?'no':'yes'];})});
      sols.forEach(function(s){out.push({title:'Sites for Z = '+s.z+' ('+(s.sites || []).length+')',open:sols.length===1,head:['#','Element','Wyckoff','x','y','z','Mult.','Shortest contact (Å)'],rows:(s.sites || []).map(function(a,i){return [i+1,a.element,a.wyckoff || '—',num(a.x),num(a.y),num(a.z),a.multiplicity,num(a.shortestContact)];})});});
      if(v.log && v.log.length)out.push({title:'Search log ('+v.log.length+' lines)',pre:v.log.join('\n')});
    }
    return out;
  }
  function sectionHTML(s){
    var esc=RV.ui.esc,body;
    if(s.kv)body=(body || '')+'<dl class="sv-dl">'+s.kv.map(function(kv){return '<dt>'+esc(kv[0])+'</dt><dd>'+esc(num(kv[1]))+'</dd>';}).join('')+'</dl>';
    if(s.pre!=null)body=(body || '')+'<pre class="history-log">'+esc(s.pre)+'</pre>';
    if(s.head && s.rows && s.rows.length)body=(body || '')+'<div class="table-wrap"><table class="grid compact"><thead><tr>'+s.head.map(function(h){return '<th>'+esc(h)+'</th>';}).join('')+'</tr></thead><tbody>'+s.rows.map(function(row){return '<tr>'+row.map(function(c){return '<td>'+esc(num(c))+'</td>';}).join('')+'</tr>';}).join('')+'</tbody></table></div>';
    return '<details class="object-group"'+(s.open?' open':'')+'><summary>'+esc(s.title)+'</summary>'+body+'</details>';
  }
  // Dataset blocks are filled when opened: a batch can hold hundreds of datasets.
  function detailHTML(r){
    var esc=RV.ui.esc,one=r.datasets.length===1;
    return '<section class="history-detail"><h3>All information for this run</h3>'+runSections(r).map(sectionHTML).join('')+
      r.datasets.map(function(d,i){return '<details class="object-group history-dataset" data-history-detail="'+r.id+'" data-history-index="'+i+'"'+(one?' open':'')+'><summary>Dataset '+esc(d.name)+'</summary>'+(one?datasetSections(r,d).map(sectionHTML).join(''):'')+'</details>';}).join('')+'</section>';
  }
  function fillDataset(el){if(el.dataset.filled)return;var r=find(el.dataset.historyDetail),d=r && r.datasets[+el.dataset.historyIndex];if(!d)return;el.dataset.filled='1';if(el.children.length>1)return;el.insertAdjacentHTML('beforeend',datasetSections(r,d).map(sectionHTML).join(''));}
  function sectionText(s){var L=['','## '+s.title];if(s.kv)s.kv.forEach(function(kv){L.push(kv[0]+'\t'+num(kv[1]));});if(s.pre!=null)L.push(s.pre);if(s.head && s.rows && s.rows.length){L.push(s.head.join('\t'));s.rows.forEach(function(row){L.push(row.map(num).join('\t'));});}return L;}
  function runReport(r){
    var L=['# Powder 6 · '+runTitle(r)+' · '+r.id+' · '+new Date(r.time).toLocaleString()];
    runSections(r).forEach(function(s){L=L.concat(sectionText(s));});
    r.datasets.forEach(function(d){L.push('','# Dataset '+d.name);datasetSections(r,d).forEach(function(s){L=L.concat(sectionText(s));});});
    return L.join('\n')+'\n';
  }
  async function saveReport(id){
    var list=id?[find(id)].filter(Boolean):records.slice();
    if(!list.length){RV.ui.toast(id?'This run is no longer in History.':'No calculation in History to report.','info');return;}
    try{
      var text=list.map(runReport).join('\n\n'+'='.repeat(78)+'\n\n');
      var saved=await RV.ui.saveTextFile('powder6_history_'+(id || 'all')+'_'+RV.ui.fileStamp()+'.txt',text,'text/plain;charset=utf-8',{title:'Save History report',description:'Text report',pickerId:'powder6-history'});
      if(saved)RV.ui.toast('Saved the report of '+(list.length===1?'run '+list[0].id:list.length+' runs')+' as '+saved.name+'.','ok');
    }catch(x){RV.ui.toast('The History report could not be written: '+(x && x.message || x),'err');}
  }
  // The whole history with its results and observations, as JSON for reading elsewhere. Powder 6 reads
  // History back only as part of a project.
  async function saveHistory(){
    if(!records.length){RV.ui.toast('History is empty.','info');return;}
    try{
      var count=records.length,keys=RV.project.extractionKeys(),doc={format:'powder6-history',version:2,program:RV.version || '',saved:new Date().toISOString(),history:exportData(false,keys.of),extractions:{},reports:records.map(function(r){return {id:r.id,text:runReport(r)};})};
      keys.each(function(key,I){doc.extractions[key]=clone(I);});
      var saved=await RV.ui.saveTextFile('powder6_history_'+RV.ui.fileStamp()+'.json',JSON.stringify(doc),'application/json',{title:'Save History',description:'Powder 6 History JSON',pickerId:'powder6-history'});
      if(saved)RV.ui.toast('Saved '+count+' History record(s) with their results and observations as '+saved.name+'.','ok');
    }catch(x){RV.ui.toast('History could not be saved'+(x instanceof RangeError?': it is too large for one file. Delete or unkeep old runs, or save the project instead.':': '+(x && x.message || x)),'err');}
  }
  async function remove(id){
    var r=find(id);if(!r)return;
    if(isActive(r)){RV.ui.toast('Set another result before deleting the current calculation.','info');return;}
    var label=runTitle(r)+' · '+new Date(r.time).toLocaleString()+' · '+r.id;
    if(!(await RV.ui.confirm((r.pinned?'This run is kept (★). ':'')+'Delete '+label+' from History? Ctrl+Z undoes this.','Delete',true,'Delete run')))return;
    if(S.busy || !find(id) || isActive(find(id)))return;
    RV.history.take('delete '+label+' from History');
    records=records.filter(function(x){return x.id!==id;});gc();RV.bus.emit('fitHistory');
  }
  function renderUsage(){var u=usage(),mb=S.settings.historyMB;document.getElementById('fit-history-size').textContent=u.count+' records · '+(u.history/1000000).toFixed(2)+' MB · '+u.pinned+' kept · automatic budget '+mb+' MB for fits, '+mb/2+' MB each for charge flipping and Wyckoff searches';}
  function render(){var host=document.getElementById('fit-history-list');if(!host)return;host.setAttribute('aria-labelledby','history-tab-'+method);var esc=RV.ui.esc;renderUsage();document.querySelectorAll('[data-history-method]').forEach(function(b){var on=b.dataset.historyMethod===method;b.setAttribute('aria-selected',String(on));b.tabIndex=on?0:-1;b.id='history-tab-'+b.dataset.historyMethod;b.setAttribute('aria-controls','fit-history-list');});host.innerHTML=historyPicker()+(historyDisplay().map(function(r){var stats=r.datasets[0].stats,overall=r.global && stats && stats.globalSummary,metric=overall || (r.datasets.length===1?stats:null),pct=function(v){return Number.isFinite(v)?(v*100).toFixed(2)+'%':'—';},of=r.kind==='fit'?'':'WPPF fit ';/* a structure run has no residuals of its own: these are of the fit it started from */return '<details class="history-run'+(r.pinned?' kept':'')+'" open><summary>'+(r.pinned?'<span class="kept-badge">★ Kept</span>':'')+'<time>'+esc(new Date(r.time).toLocaleString())+'</time><b>'+esc(r.kind==='fit'?RVCore.METHOD_LABELS[r.method]:r.kind==='cf'?'Charge flipping':'Wyckoff')+'</b><span>'+r.datasets.length+' dataset(s) · '+(r.global?'Global':'Individual')+'</span><span>'+(metric?of+'Rp '+pct(metric.Rp)+' · Rwp '+pct(metric.Rwp):'Per-dataset results')+'</span><span>'+runStatus(r)+'</span></summary><div class="buttons"><button title="Restore this run into the working setup without fitting" data-history-set="'+r.id+'">Set</button><button title="'+(r.pinned?'Allow automatic removal of this run':'Protect this run from automatic removal without changing the working setup')+'" aria-pressed="'+!!r.pinned+'" data-history-pin="'+r.id+'">'+(r.pinned?'Unkeep':'Keep')+'</button><button data-history-delete="'+r.id+'">Delete</button><button title="Save everything listed for this run as a text report" data-history-report="'+r.id+'">Save run report</button></div><p class="hint">'+esc(r.options.refinement.algorithm.toUpperCase())+' · '+(r.bytes/1000).toFixed(1)+' kB · '+esc((r.refined || []).map(function(d){return d.names.join(', ');}).filter(function(s,i,a){return a.indexOf(s)===i;}).join('; '))+'</p>'+((r.dependencies || []).length?'<p class="hint">Set also restores fixed parameter sources: '+esc(r.dependencies.map(function(d){return d.name;}).join(', '))+'.</p>':'')+'<div class="table-wrap"><table class="grid compact"><thead><tr><th>Dataset</th><th>'+of+'Rp</th><th>'+of+'Rwp</th><th>'+(of?of+'result':'Result')+'</th><th></th></tr></thead><tbody>'+r.datasets.map(function(d){return '<tr><td>'+esc(d.name)+'</td><td>'+pct(d.stats && d.stats.Rp)+'</td><td>'+pct(d.stats && d.stats.Rwp)+'</td><td>'+esc(d.stats && d.stats.msg || '—')+'</td><td>'+(!r.global && r.datasets.length>1?'<button title="Restore this run into the working setup without fitting" data-history-set="'+r.id+'" data-history-dataset="'+esc(d.id)+'">Set dataset</button>':'')+'</td></tr>';}).join('')+'</tbody></table></div>'+detailHTML(r)+'</details>';}).join('') || '<p class="hint">Completed calculations will appear here. Set restores their model, parameters and results; Keep protects a record from automatic pruning.</p>');}
  function inspect(id){var r=find(id);if(r){method=r.method;historySelected[method]=id;}render();}
  function init(){
    var host=document.getElementById('pane-history');
    var list=document.getElementById('fit-history-list');list.setAttribute('role','tabpanel');
    host.querySelector('[aria-label="History method"]').addEventListener('keydown',function(e){
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
      var tabs=Array.from(this.querySelectorAll('[data-history-method]')),i=tabs.indexOf(document.activeElement);if(i<0)return;
      e.preventDefault();var j=e.key==='Home'?0:e.key==='End'?tabs.length-1:(i+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;tabs[j].focus();method=tabs[j].dataset.historyMethod;render();
    });
    host.addEventListener('change',function(e){if(e.target.hasAttribute('data-history-run'))inspect(e.target.value);});
    host.addEventListener('toggle',function(e){if(e.target.open && e.target.hasAttribute && e.target.hasAttribute('data-history-detail'))fillDataset(e.target);},true);
    host.addEventListener('click',function(e){
      var b=e.target.closest('button');if(!b)return;
      if(b.dataset.historyMethod){method=b.dataset.historyMethod;render();return;}
      if(b.dataset.historyReport){saveReport(b.dataset.historyReport==='all'?null:b.dataset.historyReport);return;}
      if(b.hasAttribute('data-history-save')){saveHistory();return;}
      if(S.busy)return;
      try{
        if(b.dataset.historySet){
          var restored=restore(b.dataset.historySet,+b.dataset.historyDataset || null);RV.app.calculation(S.calculation,true);
          if(RV.layout && restored.kind!=='fit')RV.layout.structureResult(restored.kind);   // it is the live solution now, not a run chosen in the list
          else if(RV.layout){RV.layout.showResult(S.calculation);RV.layout.selectRun(restored.id);}
          else RV.app.showTab('solve');
        }else if(b.dataset.historyPin){var r=find(b.dataset.historyPin);keep(r.id,!r.pinned);}
        else if(b.dataset.historyDelete)remove(b.dataset.historyDelete);
      }catch(x){RV.ui.toast(x.message,'warn');}
    });
    RV.bus.on('fitHistory',render);RV.bus.on('tab',function(t){if(t==='history')render();});
    // '*' only says that any setting may be another one. It also comes in the middle of an undo and of opening a project,
    // when the live solution is not yet the right one, so the limits are not applied then.
    RV.bus.on('settings',function(k){var limit=k==='historyMB' || k==='historyCount';if((limit || k==='*') && !(limit && applyLimits()))renderUsage();});
  }
  return {begin:begin,complete:complete,solution:solution,latest:latest,find:find,list:list,keep:keep,inspect:inspect,restore:restore,withResult:withResult,viewing:function(){return busyView;},changed:changed,usage:usage,prune:prune,applyLimits:applyLimits,exportData:exportData,undoSnapshot:undoSnapshot,undoTo:undoTo,importData:importData,validate:validate,validMade:validMade,validExtraction:validExtraction,validSolution:validSolution,solutionCopy:solutionCopy,observations:function(){S.datasets.forEach(observation);return data;},init:init,render:render,phaseDoc:phaseDoc,runReport:runReport,saveReport:saveReport,saveHistory:saveHistory,remove:remove};
})();
