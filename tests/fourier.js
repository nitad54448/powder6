(async function(){
  'use strict';
  const iframe=document.getElementById('app'),out=document.getElementById('results'),results=[];
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  function check(ok,message){if(!ok)throw Error(message);}
  function record(name,extra){results.push({name,pass:true,...extra});out.textContent=JSON.stringify(results,null,2);}
  try{
    const w=iframe.contentWindow,deadline=Date.now()+20000;
    while(!w.RV || !w.RV.state || !w.RV.state.S.sgReady || !w.RV.state.S.tables){if(Date.now()>deadline)throw Error('Startup timed out');await wait(30);}
    const RV=w.RV,St=RV.state,S=St.S,q=s=>w.document.querySelector(s),errors=[];
    w.addEventListener('error',e=>errors.push(e.message));
    const frame=()=>new Promise(r=>w.requestAnimationFrame(()=>w.requestAnimationFrame(r)));
    // data from NaCl (Na and Cl), then a model that has only Na
    St.setCalculation('rietveld');
    const ph=St.makePhase({name:'NaCl',sg:St.resolveSG(225),cell:{a:5.64},atoms:[{label:'Na1',type:'Na',x:0,y:0,z:0,B:0.8,occ:1},{label:'Cl1',type:'Cl',x:.5,y:0,z:0,B:0.8,occ:1}]});St.addPhase(ph);
    const ds=St.insertDatasets([St.makeDataset({name:'NaCl pattern',tth:Array.from({length:1200},(_,i)=>15+i*.06),y:Array(1200).fill(100),inst:{bkgN:1,lambda2:0,ratio:0,anomalousEnabled:false}})])[0];
    ds.p[ph.key+'.scale']=.0004;ds.p.bkg0=10;ds.y=w.RVCore.evaluate(St.problemFor([ds]),0).ycalc;
    St.removeAtom(ph,'Cl1');
    St.setCalculation('wppf');Object.keys(ds.fit).forEach(n=>ds.fit[n]=false);St.setSetting('maxIter',10);
    ds.fit[ph.key+'.a']=false;
    await RV.cmd.fit();await frame();
    q('#tab-structure').click();await frame();
    const sv=RV.solve.state;
    check(sv.ints && !RV.solve.staleNote(),'No WPPF intensities after the fit');
    check(q('#sv-fo-status') && q('[data-fo="run"]'),'The Fourier map block is missing from Structure');
    check(!q('[data-fo="run"]').disabled,'Compute the map is disabled although the atoms and the WPPF intensities are there');
    record('the Fourier map block is part of Commands → Structure');

    // difference map: a peak where the missing Cl is
    RV.fourier.state.opts.type='diff';RV.fourier.run();await frame();
    const R=RV.fourier.state.result;
    check(R,'No map: '+q('#sv-fo-status').textContent);
    const top=R.res.peaks[0];
    const near=[[.5,0,0],[0,.5,0],[0,0,.5],[.5,.5,.5]].some(c=>Math.hypot(...[top.x,top.y,top.z].map((v,i)=>{const d=v-c[i];return (d-Math.round(d))*5.64;}))<0.3);
    check(top.sign===1 && top.sigmas>3 && near,'The strongest difference peak is not at the missing Cl: '+JSON.stringify(top));
    check(RV.layout.structureKind()==='fo' && !q('#structure-result-fo').hidden,'The result did not switch to Fourier map');
    check(q('#sv-fo-peaks table') && q('[data-fo-add]'),'No peak table with Add atom');
    record('a difference map of a Na-only model has its strongest peak on the Cl site',{sigma:top.sigmas,d:top.distance});

    // the viewer
    q('#tab-structure-results').click && q('#tab-structure-results').click();await frame();await wait(200);
    check(/Fourier|Difference/.test(q('#sv-fo-note').textContent) || /Map display/.test(q('#sv-fo-note').textContent),'The viewer wrote no note: '+q('#sv-fo-note').textContent);
    // a charge-flipping run that ends without a map has no density to show, and leaves the one on screen alone
    const viewer=()=>w.Density3D._three || w.Density3D._software,live=viewer(),Native=w.Worker;
    w.Worker=function(url,options){return String(url).includes('charge_flipping_worker')?{postMessage(){},terminate(){}}:new Native(url,options);};
    q('#sv-cf-run').click();await frame();check(live && sv.cfRun,'No viewer, or charge flipping did not start: '+q('#status-msg').textContent);RV.solve.stop();await frame();w.Worker=Native;
    check(sv.cf.error && RV.layout.structureKind()==='fo' && viewer()===live,'A charge-flipping run without a map removed the Fourier map from the screen');
    record('the map is shown in Results → Structure, and stays there when a charge-flipping run ends without a map',{note:q('#sv-fo-note').textContent.slice(0,120)});

    // observed map and a coarser resolution
    RV.fourier.state.opts.type='obs';RV.fourier.state.opts.dmin='1.2';RV.fourier.run();await frame();
    check(RV.fourier.state.result.res.dmin>=1.2 && RV.fourier.state.result.res.peaks.length>=1,'Observed map failed');
    record('observed map at a chosen resolution');

    ds.inst.anomalousEnabled=true;RV.fourier.sync();
    check(q('[data-fo="run"]').disabled && /anomalous scattering/.test(q('[data-fo="run"]').title),'Anomalous Fourier maps must be refused with a reason');
    const previous=RV.fourier.state.result;RV.fourier.run();
    check(RV.fourier.state.result===previous && /do not support anomalous scattering/.test(q('#sv-fo-status').textContent),'The unsupported correction was silently dropped');
    ds.inst.anomalousEnabled=false;RV.fourier.sync();
    record('enabled anomalous corrections disable map computation with an explicit reason');

    // a value changed since the extraction (here the zero shift): the map waits for a refit, as charge flipping does
    // (Structure shown: the intensities are withdrawn; not shown: they stay, and the map checks their values itself)
    const zero0=ds.p.zero;St.setParam('zero',(zero0||0)+0.01,[ds]);await frame();
    check(q('[data-fo="run"]').disabled && /values changed|No WPPF intensities/.test(q('[data-fo="run"]').title),'Compute the map is enabled on intensities of values since changed: '+q('[data-fo="run"]').title);
    const keep=sv.ints;
    if(keep){check(/values changed/.test(RV.solve.staleNote()),'The kept intensities are not reported as outdated');}
    St.setParam('zero',zero0,[ds]);await RV.cmd.fit();await frame();
    {const end=Date.now()+8000;while(q('[data-fo="run"]').disabled&&Date.now()<end)await wait(50);}
    // with Structure not shown the intensities stay in place: the map itself must see that their values changed
    RV.app.showTab('datasets');RV.app.showTab('pattern');await frame();
    check(RV.app.commandTab()!=='structure' && RV.app.resultTab()!=='structure-results','Structure is still shown');
    {
      const kept=sv.ints;St.setParam('zero',(zero0||0)+0.01,[ds]);await frame();
      check(sv.ints===kept && kept,'Structure hidden: the intensities were expected to stay in place');
      check(q('[data-fo="run"]').disabled && /values changed/.test(q('[data-fo="run"]').title),'Structure hidden: Compute the map is enabled on intensities of values since changed: '+q('[data-fo="run"]').title);
      // saved now and read back (a project reopened): the values it is compared with are then the changed ones, so the
      // archive must say it is out of date
      const saved=RV.solve.archive();check(saved.ints && saved.intsStale===true,'Outdated intensities were saved as current');
      RV.solve.restoreArchive(saved,{silent:true});check(/values changed/.test(RV.solve.staleNote()),'Outdated intensities read back from a project are taken as current: '+RV.solve.staleNote());
      St.setParam('zero',zero0,[ds]);await RV.cmd.fit();
      record('Structure hidden: kept intensities of changed values disable the map, also once saved and read back');
    }
    RV.app.showTab('structure');await frame();
    {const end=Date.now()+8000;while(q('[data-fo="run"]').disabled&&Date.now()<end)await wait(50);}
    check(!q('[data-fo="run"]').disabled,'Compute the map stayed disabled after the refit: '+q('[data-fo="run"]').title);
    record('intensities of changed values disable the map until a refit');

    // no atoms: refused with a reason, and the button says so before it is pressed
    const empty=St.makePhase({name:'Empty',sg:St.resolveSG(225),cell:{a:5}});St.addPhase(empty);sv.phaseKey=empty.key;RV.fourier.run();await frame();
    check(/no atoms|Choose a phase|not ready/.test(q('#sv-fo-status').textContent),'An empty phase was not refused: '+q('#sv-fo-status').textContent);
    check(q('[data-fo="run"]').disabled && /no atoms/.test(q('[data-fo="run"]').title),'Compute the map is enabled for a phase without atoms');
    record('a phase without atoms is refused with a message, and the button is disabled with the same reason');
    // a phase with atoms but no intensities (a dataset that was not fitted by WPPF) keeps it disabled
    sv.phaseKey=ph.key;sv.dsId=null;RV.fourier.sync();
    check(q('[data-fo="run"]').disabled,'Compute the map is enabled without a chosen dataset');
    sv.dsId=ds.id;RV.fourier.sync();await frame();
    record('the button follows the phase, the dataset and the intensities');

    // the map of a deleted phase is not shown, and comes back with the phase
    RV.layout.structureResult('fo');await frame();const peaks=()=>q('#sv-fo-peaks').textContent,before=peaks();check(!q('#sv-fo-density').hidden && q('#sv-fo-peaks table') && RV.solve.sourceDataset('fo'),'The observed map is no longer shown');
    RV.history.take('delete the phase');St.removePhase(ph.key);await frame();
    check(q('#sv-fo-density').hidden && !q('#sv-fo-none').hidden && !q('#sv-fo-peaks table') && !RV.solve.sourceDataset('fo'),'The map of a deleted phase is shown: '+peaks().slice(0,120));
    q('#sv-fo-note').textContent='';RV.cmd.undo();await frame();
    check(!q('#sv-fo-density').hidden && q('#sv-fo-none').hidden && peaks()===before && /Observed/.test(q('#sv-fo-note').textContent),'The map did not come back with its phase: '+q('#sv-fo-note').textContent+' / '+peaks().slice(0,120));
    record('the map of a deleted phase is not shown, and comes back with the phase after Ctrl+Z');

    // Set in History brings a deleted phase back too, and takes no map away; another project has none
    const run=RV.fitHistory.latest('wppf').id,there=()=>!q('#sv-fo-density').hidden && peaks()===before;St.removePhase(ph.key);await frame();check(!there(),'The map of a phase deleted again is shown');
    RV.fitHistory.restore(run);await frame();check(St.phaseByKey(ph.key) && there(),'The map did not come back with the phase that Set brought back: '+peaks().slice(0,120));
    RV.fitHistory.restore(run);RV.cmd.undo();await frame();check(there(),'Set of a run and its undo took the map away: '+peaks().slice(0,120));
    RV.ui.confirm=async()=>true;await RV.cmd.openProject(await RV.project.unpack(await RV.project.pack()));await frame();
    check(St.phaseByKey(ph.key) && !there() && q('#sv-fo-density').hidden && !RV.solve.sourceDataset('fo'),'The map of the session before is shown in the opened project');
    record('the map stays through Set and goes when a project is opened');

    // Convert, undo and Set can give the phase other axes or another origin: a peak of the map is then no place for an atom
    S.phases.slice().forEach(p=>St.removePhase(p.key));St.setCalculation('rietveld');
    const K=w.SGConvert,px=St.makePhase({name:'PbS',sg:St.resolveSG('P n m a'),cell:{a:8.48,b:5.40,c:6.96},atoms:[{label:'Pb1',type:'Pb',x:.19,y:.25,z:.17,B:.8,occ:1},{label:'S1',type:'S',x:.06,y:.25,z:.68,B:.8,occ:1}]}),key=px.key;St.addPhase(px);
    const dx=St.insertDatasets([St.makeDataset({name:'PbS pattern',tth:Array.from({length:1800},(_,i)=>15+i*.05),y:Array(1800).fill(100),inst:{bkgN:1,lambda2:0,ratio:0,anomalousEnabled:false}})])[0];
    St.selectIds([dx.id]);dx.p[key+'.scale']=.0004;dx.p.bkg0=10;dx.y=w.RVCore.evaluate(St.problemFor([dx]),0).ycalc;St.removeAtom(px,'S1');St.setCalculation('wppf');Object.keys(dx.fit).forEach(n=>dx.fit[n]=false);
    const fitted=async()=>{await RV.cmd.fit();await frame();sv.phaseKey=key;sv.dsId=dx.id;RV.app.showTab('structure');await frame();const end=Date.now()+8000;while(q('[data-fo="run"]').disabled&&Date.now()<end)await wait(50);check(!q('[data-fo="run"]').disabled,'No intensities for a map: '+q('[data-fo="run"]').title);return RV.fitHistory.latest('wppf').id;};
    // with Structure shown the intensities are prepared again after each change, and undo or Add atom wait for that
    const idle=async()=>{let n=0;const end=Date.now()+15000;while(n<5 && Date.now()<end){n=S.busy?0:n+1;await wait(40);}check(n===5,'Still calculating');};
    const now=()=>St.phaseByKey(key),vals=()=>St.byId(dx.id).p,why=()=>q('#sv-fo-old')||{hidden:true,textContent:''},convert=(sg,P,p)=>{const f=now(),cell=St.cellOf(f,vals()),norm=c=>w.normaliseCell(c,sg.system,sg.uniqueAxis),t=P?{P,p,cell:K.transformCell(cell,P)}:K.findTransforms(f.ops,sg.ops,cell,{normalise:norm})[0];
      RV.history.take('convert');St.convertPhase(f,sg,K.convertStructure(f.atoms.map(a=>Object.assign({label:a.label,type:a.type,occ:1,B:.8},Object.fromEntries(['x','y','z'].map(c=>[c,f.v[key+'.'+a.label+'.'+c]])))),f.ops,sg.ops,cell,t.P,t.p,{tol:.1,cell:norm(t.cell)}),t.P,t.p);};
    const add=()=>Array.from(w.document.querySelectorAll('[data-fo-add]')),can=()=>add().length>0 && add().every(b=>!b.disabled) && why().hidden,cannot=reason=>add().length>0 && add().every(b=>b.disabled && reason.test(b.title)) && !why().hidden && reason.test(why().textContent);
    const inPnma=await fitted();convert(St.resolveSG('P b n m'));await idle();check(now().sg.symbol.replace(/ /g,'')==='Pbnm','Not converted: '+now().sg.symbol);await fitted();
    RV.fourier.state.opts.type='diff';RV.fourier.state.opts.dmin='';RV.fourier.run();await idle();check(can(),'A peak of a new map cannot be added: '+why().textContent);
    q('[data-key="fo-negative"]').click();await frame();
    RV.fitHistory.restore(inPnma);await idle();check(now().sg.symbol.replace(/ /g,'')==='Pnma' && cannot(/This map is in Pbnm and PbS is in Pnma now/),'Set brought another setting back, and the peaks can be added: '+why().textContent);
    check(q('[data-key="fo-negative"]').checked && RV.fourier.state.opts.negative && /\(negative\)/.test(q('#sv-fo-note').textContent),'Holes is not ticked although the map shows them');
    const count=now().atoms.length;add()[0].disabled=false;add()[0].click();await idle();check(now().atoms.length===count && !q('#dlg').open && cannot(/Pbnm/),'A peak of another setting was offered as an atom');
    RV.cmd.undo();await idle();check(now().sg.symbol.replace(/ /g,'')==='Pbnm' && can(),'The peaks cannot be added after the undo: '+why().textContent);
    convert(St.resolveSG('P b n m'),[1,0,0,0,1,0,0,0,1],[.5,0,0]);await idle();check(now().sg.symbol.replace(/ /g,'')==='Pbnm' && cannot(/atoms of PbS are no longer where they were/),'The origin was moved in the same group, and the peaks can be added: '+why().textContent);
    RV.cmd.undo();await idle();check(can(),'The peaks cannot be added after the origin is back: '+why().textContent);
    ['a','b','c'].forEach(c=>{vals()[key+'.'+c]*=1.05;});RV.bus.emit('params',{});await idle();check(cannot(/This map is in other axes than PbS has now/),'The cell is another, and the peaks can be added');['a','b','c'].forEach(c=>{vals()[key+'.'+c]/=1.05;});
    // the atoms of the dataset are its Rietveld ones: WPPF has a copy from the time it was used first
    const at=()=>St.byId(dx.id).calculations.rietveld.p,px0=at()[key+'.Pb1.x'];check(at()!==vals(),'The page needs a WPPF copy of the atoms');at()[key+'.Pb1.x']+=.01;RV.bus.emit('params',{});await idle();check(can(),'A small shift, as in a refinement, disables the peaks');
    at()[key+'.Pb1.x']=px0+.1;RV.bus.emit('params',{});await idle();check(cannot(/atoms of PbS are no longer where they were/),'The atom of the Rietveld fit is elsewhere, and the peaks can be added');
    RV.fourier.run();await idle();check(Math.abs(RV.fourier.state.result.atoms[0].pos[0]-px0-.1)<1e-9 && can(),'The map does not take the atoms of the Rietveld fit: '+RV.fourier.state.result.atoms[0].pos);
    at()[key+'.Pb1.x']=px0;RV.bus.emit('params',{});RV.fourier.run();await idle();check(can(),'No map of the atoms as before: '+why().textContent);
    // another label is no other place
    RV.history.take('rename');St.renameAtom(now(),'Pb1','Pb');await idle();check(can(),'Renaming the only atom disables the peaks: '+why().textContent);RV.cmd.undo();await idle();check(can(),'The peaks cannot be added after the rename is undone');
    const prompt=RV.ui.prompt;RV.ui.prompt=async(t,f)=>Object.assign(Object.fromEntries(f.map(x=>[x.key,x.value])),{type:'S'});add()[0].click();{const end=Date.now()+5000;while(now().atoms.length===count && Date.now()<end)await wait(20);}await frame();RV.ui.prompt=prompt;check(now().atoms.length===count+1,'The peak was not added: '+q('#status-msg').textContent);check(can(),'After one peak the others cannot be added: '+why().textContent);
    record('the peaks of a map in other axes or with another origin cannot be added, with the reason; the Holes box stays in step with the map');

    check(!errors.length,'Browser errors: '+errors.join('; '));record('no browser errors');
    window.browserTestResult={ok:true,results};
  }catch(e){results.push({name:'failure',pass:false,error:String(e && e.stack || e)});out.textContent=JSON.stringify(results,null,2);window.browserTestResult={ok:false,results};}
})();
