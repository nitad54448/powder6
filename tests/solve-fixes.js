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
    St.setCalculation('rietveld');
    const ph=St.makePhase({name:'Synthetic Si',sg:St.resolveSG(1),cell:{a:4.2,b:4.6,c:5.1,alpha:83,beta:94,gamma:101},atoms:[{label:'Si1',type:'Si',x:.13,y:.21,z:.32}]});St.addPhase(ph);
    const ds=St.insertDatasets([St.makeDataset({name:'Controlled pattern',tth:Array.from({length:501},(_,i)=>10+i*.2),y:Array(501).fill(100),inst:{bkgN:1,lambda2:0,ratio:0,resolutionType:'simple_pvoigt'}})],{estimate:false,selectAll:true})[0];
    ds.p[ph.key+'.scale']=.002;ds.p.bkg0=10;ds.p.zero=.12;ds.y=w.RVCore.evaluate(St.problemFor([ds]),0).ycalc;
    St.setCalculation('wppf');Object.keys(ds.fit).forEach(n=>ds.fit[n]=n==='bkg0');St.setSetting('maxIter',5);
    await RV.cmd.fit();

    // 1. the zoom survives a new space group and a refit; a new selection rescales
    q('#tab-pattern').click();await frame();
    const pat=RV.plots._plots.pat;pat.view={x0:40,x1:45,y0:0,y1:500};pat.auto=false;pat.draw();
    RV.history.take('test space group');St.setPhaseSG(ph,St.resolveSG(2));await frame();await frame();
    check(pat.view.x0===40 && pat.view.x1===45 && pat.view.y1===500,'The space-group change reset the zoom: '+JSON.stringify(pat.view));
    await RV.cmd.fit();await frame();await frame();
    check(pat.view.x0===40 && pat.view.x1===45,'The refit reset the zoom: '+JSON.stringify(pat.view));
    St.setCalculation('lebail');await frame();await frame();St.setCalculation('wppf');await frame();await frame();
    check(pat.view.x0===40 && pat.view.x1===45,'Switching the method reset the zoom');
    St.setSetting('yscale','sqrt');await frame();await frame();
    check(pat.auto && pat.view.x0<15,'A new intensity scale did not rescale');St.setSetting('yscale','lin');await frame();
    record('plot zoom survives a space-group change, a refit and a method switch; a new intensity scale rescales');

    // 2. Method lists what will be fitted; WPPF with nothing ticked fits the intensities
    q('#tab-method').click();await frame();
    let target=q('#fit-target');
    check(target.querySelector('.fit-list') && /Background/.test(target.textContent) && /Chebyshev 0/.test(target.textContent) && /intensities/.test(target.textContent) && /every reflection \(WPPF\)/.test(target.textContent),'Fit list missing or incomplete: '+target.textContent);
    Object.keys(ds.fit).forEach(n=>ds.fit[n]=false);RV.bus.emit('params',{});await frame();
    check(RV.cmd.why('fit')==='' && !q('#btn-fit').disabled,'WPPF with nothing ticked is still blocked: '+RV.cmd.why('fit'));
    check(/No parameter ticked/.test(target.textContent) && /every reflection \(WPPF\)/.test(target.textContent) && !/Tick at least/.test(target.textContent),'Fit list with nothing ticked: '+target.textContent);
    await RV.cmd.fit();await frame();
    check(ds.stats && ds.stats.ok && /WPPF intensities refined/.test(ds.stats.msg) && ds.stats.nInt>0,'WPPF intensities-only fit failed: '+JSON.stringify(ds.stats && ds.stats.msg));
    ds.fit[ph.key+'.a']=true;ds.fit.bkg0=true;RV.bus.emit('params',{});await frame();
    check(/Synthetic Si · cell: a/.test(target.textContent) && /2 parameters ticked/.test(target.textContent),'Cell not listed: '+target.textContent);
    St.setCalculation('rietveld');Object.keys(ds.fit).forEach(n=>ds.fit[n]=false);RV.bus.emit('params',{});await frame();
    check(/Tick at least one parameter/.test(RV.cmd.why('fit')),'Rietveld with nothing ticked must still be refused');
    St.setCalculation('wppf');await RV.cmd.fit();await frame();
    check(RV.solve.state.ints,'An intensities-only WPPF fit did not extract intensities');
    record('Method lists every parameter group to be fitted; WPPF with nothing ticked refines the intensities',{list:target.querySelector('.fit-list') && target.querySelector('.fit-list').textContent.slice(0,120)});

    // 3. CF: an element needing fewer atoms than its peak's site holds is moved onto a nearby special position, or reported
    const p1=St.resolveSG(2),cell={a:5,b:6,c:7,alpha:90,beta:90,gamma:90};
    const site=(rank,x,y,z,h)=>({rank,x,y,z,raw:[x,y,z],height:h,relative:h/10,mult:2,wyck:'2i',element:'',use:false});
    const R={I:{ops:p1.ops,wyckoff:p1.wyckoff,cell,radiation:'xray'},sites:[site(1,.03,.02,.01,10),site(2,.3,.25,.2,5)]};
    let note=RV.solve.assignCf(R,'FeO2',1);
    const fe=R.sites[0];
    check(fe.element==='Fe' && fe.use && fe.mult===1 && /^1/.test(fe.wyck) && Math.abs(fe.x)<1e-9 && fe.snapped>0.15 && fe.snapped<0.3,'Fe was not moved onto the inversion centre: '+JSON.stringify(fe));
    check(R.sites[1].element==='O' && R.sites[1].use && !R.unplaced.length && /moved onto special positions: Fe to 1/.test(note),'O not placed or note wrong: '+note);
    R.sites=[site(1,.2,.2,.2,10),site(2,.3,.25,.2,5)];note=RV.solve.assignCf(R,'FeO2',1);
    check(R.unplaced.length===1 && /^Fe/.test(R.unplaced[0]) && /NOT PLACED: Fe/.test(note) && R.sites[0].element==='O','A far peak must not be moved and Fe must be reported: '+note);
    note=RV.solve.assignCf(R,'FeO2',1);check(R.sites[0].mult===2 && R.unplaced.length===1,'Re-assigning is not repeatable');
    record('CF moves a heavy-atom peak onto a nearby special position, and names elements it cannot place',{note});

    const charged={I:R.I,sites:[Object.assign(site(1,.2,.2,.2,10),{mult:1,wyck:'1a',charge:2,chargeRel:.2}),Object.assign(site(2,.3,.25,.2,5),{mult:1,wyck:'1a',charge:10,chargeRel:1})]};
    RV.solve.assignCf(charged,'PbS',1);
    check(charged.sites[1].element==='Pb' && charged.sites[0].element==='S','Elements were assigned by height instead of integrated charge');
    delete charged.sites[0].charge;delete charged.sites[1].charge;RV.solve.assignCf(charged,'PbS',1);
    check(charged.sites[0].element==='Pb','Legacy sites without charge lost their height fallback');
    record('CF element assignment uses integrated charge, with a height fallback for legacy results');

    // 4. Wyckoff Stop: the best structure is refined, with a warning to wait
    const Orig=w.Worker;let fake=null;
    w.Worker=function(url){if(!String(url).includes('wyckoff_worker'))return new Orig(url);fake={sent:[],terminate(){},postMessage(job){this.sent.push(job.type);if(job.type==='wyckoff-search')setTimeout(()=>fake.onmessage({data:{type:'wy-progress',wave:1,waves:1,restart:1,restarts:1,generation:5,generations:10,best:.8,cc:.81,z:2,zIndex:1,zCount:1,assignment:'Si 2i',bestSites:[{element:'Si',wyckoff:'2i',multiplicity:2,x:.1,y:.2,z:.3}]}}),20);}};return fake;};
    q('#tab-structure').click();await frame();
    const fi=q('#sv-formula-wy');fi.value='Si';fi.dispatchEvent(new w.Event('input',{bubbles:true}));fi.dispatchEvent(new w.Event('change',{bubbles:true}));await frame();
    // The hints are tooltips: the formula help on the input (Wyckoff search) or in the question mark of the title
    // (charge flipping, which carries the Z and density hint as well); neither row has a question mark of its own.
    const shared=k=>q('#sv-formula-'+k).getAttribute('data-formula-help'),
      dens=k=>k==='cf'?(q('[data-acc="wppf-cf"] > summary .acc-help').getAttribute('data-help')||''):q('#sv-formula-wy').title;
    check(/only to name its peaks/.test(shared('cf')) && /places these atoms and no others/.test(shared('wy')) && shared('cf')!==shared('wy'),'Formula hints are not specific: '+shared('cf')+' | '+shared('wy'));
    check(/largest integrated charge/.test(dens('cf')) && /Wyckoff search tries Z/.test(dens('wy')),'Z hints are not specific: '+dens('cf')+' | '+dens('wy'));
    // The formula row carries the density hint only: the formula help of charge flipping is the question-mark icon at
    // the right end of its title, and using it must not open or close the block it explains.
    check(!q('#sv-formula-cf').closest('.sv-row').querySelector('.help-q'),'The charge-flipping formula row still carries a question-mark button');
    const cfHead=q('[data-acc="wppf-cf"] > summary'),cfHelp=cfHead.querySelector('.acc-help');
    check(cfHelp && cfHead.lastElementChild===cfHelp && cfHelp.getAttribute('aria-label')==='About charge flipping' && /Oszlányi/.test(cfHelp.getAttribute('data-help')||'') && /only to name its peaks/.test(cfHelp.getAttribute('data-help')||''),'The Charge flipping title has no help icon with the method and formula help: '+(cfHelp && cfHelp.outerHTML));
    check(!/Oszlányi|the formula unit names them/.test(q('[data-acc="wppf-cf"] .acc-body').textContent),'The charge-flipping explanation is still a paragraph under the form');
    const cfOpen=q('[data-acc="wppf-cf"]').open;cfHelp.click();await frame();
    check(q('[data-acc="wppf-cf"]').open===cfOpen,'The help icon toggled its block');
    record('the help of charge flipping is a question mark at the right of its title, and it does not toggle the block');
    // The other blocks of Structure carry their help the same way, and no longer as a paragraph above the form.
    const headHelp=k=>{const h=q('[data-acc="'+k+'"] > summary .acc-help');return h?(h.getAttribute('data-help')||'')+'\u0001'+(h.getAttribute('aria-label')||''):'';};
    const bodyOf=k=>q('[data-acc="'+k+'"] .acc-body').textContent;
    check(/^WPPF determines reflection intensities during fitting/.test(headHelp('wppf-source')) && /About WPPF intensities$/.test(headHelp('wppf-source')) && !/WPPF determines reflection intensities/.test(bodyOf('wppf-source')),'WPPF intensities: help not in its title or still a paragraph: '+headHelp('wppf-source'));
    check(/probability of each set of systematic absences/.test(headHelp('wppf-sgt')) && /Moyo algorithm/.test(headHelp('wppf-sgt')) && /About the space group tools$/.test(headHelp('wppf-sgt')),'Space group: help not in its title: '+headHelp('wppf-sgt'));
    check(/Atoms of the formula unit on the Wyckoff positions/.test(headHelp('wppf-wy')) && /It needs WebGPU/.test(headHelp('wppf-wy')) && !/Atoms of the formula unit on the Wyckoff positions/.test(bodyOf('wppf-wy')),'Wyckoff search: help not in its title or still a paragraph: '+headHelp('wppf-wy'));
    check(/A Fourier map from the WPPF intensities/.test(headHelp('wppf-fo')) && /About Fourier maps$/.test(headHelp('wppf-fo')) && !q('[data-acc="wppf-fo"] .acc-body .help-q'),'Fourier map: help not in its title: '+headHelp('wppf-fo'));
    record('WPPF intensities, Space group, Wyckoff search and Fourier map carry their help in a question mark at the right of the title');
    fi.value='';fi.dispatchEvent(new w.Event('change',{bubbles:true}));await frame();
    check(/Optional here/.test(dens('cf')) && /Required/.test(dens('wy')),'Empty-formula hints: '+dens('cf')+' | '+dens('wy'));
    fi.value='Si';fi.dispatchEvent(new w.Event('change',{bubbles:true}));await frame();
    q('#sv-wy-run').click();await wait(100);
    const stops=[...w.document.querySelectorAll('button')].filter(b=>/\bStop\b/.test(b.textContent) && b.offsetParent!==null);
    check(stops.length===1 && stops[0].id==='busy-cancel' && /Wyckoff search: /.test(q('#busy-detail').textContent) && !q('#busy-guard').hidden,'Running panel: '+stops.length+' Stop buttons, detail "'+q('#busy-detail').textContent+'"');check(RV.solve.state.wyRun,'Wyckoff run did not start: '+q('#status-msg').textContent+' | button: '+q('#sv-wy-run').disabled+' '+q('#sv-wy-run').title+' | ints '+!!RV.solve.state.ints);
    RV.solve.stop();await frame();
    const prog=()=>(q('#sv-wy-prog') || {}).textContent || '';
    check(fake.sent.includes('cancel-wyckoff') && /please wait/i.test(q('#status-msg').textContent) && /refining the best structure/.test(prog()) && /please wait/.test(q('#busy-label').textContent),'Stop did not ask the user to wait: '+q('#status-msg').textContent+' | '+prog()+' | '+q('#busy-label').textContent);
    fake.onmessage({data:{type:'wy-refining',z:2}});await frame();
    check(/Refining the best structure \(Z = 2\)/.test(prog()) && /Refining the best structure \(Z = 2\)… please wait/.test(q('#busy-label').textContent),'Refining progress not shown');
    fake.onmessage({data:{type:'wy-structure',results:{sites:[{element:'SI',wyckoff:'2i',multiplicity:2,x:.11,y:.2,z:.3}],refinement:{R:.07},z:2,stopped:true,solutions:[{z:2,assignment:'SI 2i',refinement:{R:.07},sites:[{element:'SI',wyckoff:'2i',multiplicity:2,x:.11,y:.2,z:.3}]}]}}});await frame();w.Worker=Orig;
    const wy=RV.solve.state.wy;check(wy && wy.sols[0].refinement.R===.07 && wy.stopped && !S.busy,'Refined stopped result not kept');
    record('Stopping the Wyckoff search refines the best structure and tells the user to wait');

    // 4b. A stopped search's assignments that only had the screening are marked and ranked after the fully searched ones
    const wySite=[{element:'SI',wyckoff:'2i',multiplicity:2,x:.11,y:.2,z:.3}];
    const runFake=async results=>{
      w.Worker=function(url){if(!String(url).includes('wyckoff_worker'))return new Orig(url);fake={sent:[],terminate(){},postMessage(job){this.sent.push(job.type);}};return fake;};
      q('#sv-wy-run').click();await frame();check(RV.solve.state.wyRun,'Wyckoff run did not start: '+q('#sv-wy-run').title);
      fake.onmessage({data:{type:'wy-structure',results}});await frame();w.Worker=Orig;return RV.solve.state.wy;};
    let wr=await runFake({sites:wySite,refinement:{R:.05},z:2,stopped:true,solutions:[{z:2,assignment:'SI 2i',refinement:{R:.05},screenedOnly:true,sites:wySite},{z:4,assignment:'SI 2i, SI 2i',refinement:{R:.09},sites:wySite.concat(wySite)}]});
    check(wr.sols[0].z===4 && !wr.sols[0].screenedOnly && wr.sols[1].screenedOnly && wr.pick===0,'A screened-only solution was ranked before the fully searched one: '+JSON.stringify(wr.sols.map(s=>[s.z,!!s.screenedOnly])));
    const tag=[...q('#sv-wy-sol').querySelectorAll('tbody tr')][1].querySelector('.sub');
    check(tag && tag.textContent==='not fully searched' && /stopped before this assignment was fully searched/.test(tag.title) && !q('#sv-wy-sol dl').textContent.includes('Not fully searched'),'The screened-only row is not marked: '+q('#sv-wy-sol').textContent.slice(0,200));
    const radio=q('[data-wypick="1"]');radio.checked=true;radio.dispatchEvent(new w.Event('change',{bubbles:true}));await frame();
    check(/Not fully searched: the search was stopped/.test(q('#sv-wy-sol dl').textContent) && /not fully searched/.test(q('#sv-wy-sum').textContent),'Picking the screened-only solution does not warn: '+q('#sv-wy-sol dl').textContent);
    wr=await runFake({sites:wySite,refinement:{R:.05},z:2,stopped:true,wyckoffResult:{assignment:'SI 2i',candidates:[{assignment:'SI 2i',screenedOnly:true}]}});
    check(wr.sols.length===1 && wr.sols[0].screenedOnly && /not fully searched/.test(q('#sv-wy-sol').textContent),'A screened-only winner marked only on its shortlist is not shown as such');
    wr=await runFake({sites:wySite,refinement:{R:.05},z:2,solutions:[{z:2,assignment:'SI 2i',refinement:{R:.05},sites:wySite},{z:4,assignment:'SI 2i, SI 2i',refinement:{R:.09},sites:wySite.concat(wySite)}]});
    check(wr.sols[0].z===2 && !/not fully searched/i.test(q('#sv-wy-sol').textContent),'A result without the field is not shown as before');
    record('Assignments of a stopped Wyckoff search that were only screened are marked and listed after the fully searched ones');
    // a run over Z = 2, 4, 6 stopped during the search for Z = 4 (Z = 6 never started): Z = 2 ran to its end, and the
    // panel and the report say which values of Z the stop cut short or left out
    wr=await runFake({sites:wySite,refinement:{R:.05},z:2,stopped:true,zStopped:{skipped:[6],cut:[4]},solutions:[{z:2,assignment:'SI 2i',refinement:{R:.05},stopped:false,sites:wySite},{z:4,assignment:'SI 2i, SI 2i',refinement:{R:.09},stopped:true,sites:wySite.concat(wySite)}]});
    const panel=()=>q('#sv-wy-sol').textContent,reportText=()=>RV.solve.report('wy').lines.join('\n');
    check(wr.sols[0].z===2 && /search for this Z ran to its end; not searched: Z = 6; cut short: Z = 4\./.test(panel()) && !/did not run to its end/.test(panel()),'A complete Z of a stopped run is called cut short: '+panel().slice(0,300));
    check(/Z = 2, .*\(stopped: the search for this Z ran to its end; not searched: Z = 6; cut short: Z = 4\)/.test(reportText()),'The report does not follow the chosen solution: '+reportText().slice(0,600));
    const pick4=q('[data-wypick="1"]');pick4.checked=true;pick4.dispatchEvent(new w.Event('change',{bubbles:true}));await frame();
    check(/did not run to its end/.test(panel()) && /Z = 4, .*\(stopped early: the search for this Z did not run to its end/.test(reportText()),'The Z whose search was cut short is not called so: '+panel().slice(0,300));
    // a run that was not stopped says nothing, whatever a solution of an older run carries
    wr=await runFake({sites:wySite,refinement:{R:.05},z:2,stopped:false,zStopped:{skipped:[],cut:[]},solutions:[{z:2,assignment:'SI 2i',refinement:{R:.05},stopped:false,sites:wySite}]});
    check(!/Stopped/.test(panel()) && !/stopped/.test(reportText()),'A complete run is called stopped: '+panel().slice(0,300));
    // the single-solution form of a result (no solutions list) has only the run's flag
    wr=await runFake({sites:wySite,refinement:{R:.05},z:2,stopped:true});
    check(/did not run to its end/.test(panel()),'A stopped result in the single-solution form is not called cut short: '+panel().slice(0,300));
    record('A stopped Wyckoff run says which Z had its search cut short');
    // results saved before 2.50.4 (no zStopped): what Stop did is re-derived where the result shows it, and said to be
    // unknown where it does not, never guessed
    {
      const ws=r=>RV.solve.wyStop({results:r}),plan=[2,4,6].map(Z=>({Z})),sol=(z,stopped)=>({z,stopped,sites:wySite});
      let st=ws({stopped:true,zPlan:plan,zFailures:[{Z:4,why:'no legal structure'}],solutions:[sol(2,false),sol(6,false)]});
      check(st.stopped && !st.known && /does not record which values of Z the stop affected/.test(RV.solve.stopNote(sol(2,false),{results:{stopped:true,zPlan:plan,zFailures:[{Z:4,why:'x'}],solutions:[sol(2,false),sol(6,false)]}})),'An old run whose stop shows nowhere is not said to be unknown: '+JSON.stringify(st));
      st=ws({stopped:false,zPlan:plan.slice(0,2),solutions:[sol(2,false),sol(4,true)]});
      check(st.stopped && st.known && st.cut.join()==='4' && !st.skipped.length,'An old run with a cut Z behind a complete one is not stopped: '+JSON.stringify(st));
      // a value of Z an old stopped run never reached is not named: an old result cannot tell Stop from a hard error
      st=ws({stopped:true,zPlan:plan,solutions:[sol(2,false),sol(4,false)]});
      check(st.stopped && !st.known && !st.skipped.length && !st.cut.length,'An old result names values of Z it cannot attribute: '+JSON.stringify(st));
      st=ws({stopped:false,zPlan:plan,solutions:[sol(2,false)]});
      check(!st.stopped,'An old complete run is called stopped');
      st=ws({stopped:true,zPlan:plan,zStopped:{skipped:[],cut:[]},solutions:[sol(2,false)]});
      check(!st.stopped,'zStopped is not what decides a run from 2.50.4 on');
      // a result kept before 2.51.0 was always marked stopped: its reason says whether Stop was pressed
      check(!RV.solve.wyStop({stopped:true,salvaged:'The Wyckoff worker crashed: x',results:{stopped:true,salvaged:'The Wyckoff worker crashed: x'}}).stopped,'An old result kept after a crash counts as stopped');
      check(RV.solve.wyStop({stopped:true,salvaged:'Stopped before the search returned its final result.',results:{stopped:true,salvaged:'Stopped before the search returned its final result.'}}).stopped,'An old result kept after a second Stop does not count as stopped');
      // a hard error at Z = 4 also ends the loop: Z = 6 after it is not blamed on Stop
      st=ws({stopped:true,zPlan:plan,zFailures:[{Z:4,why:'device lost'}],solutions:[sol(2,false)]});
      check(st.stopped && !st.known && !st.skipped.length,'A value of Z after a failure is blamed on Stop: '+JSON.stringify(st));
    }
    record('What Stop did to a Wyckoff result is decided in one place, also for older results');
    // the worker searched and rejected everything: the live best it showed on the way is not kept as a result
    w.Worker=function(url){if(!String(url).includes('wyckoff_worker'))return new Orig(url);fake={sent:[],terminate(){},postMessage(job){this.sent.push(job.type);}};return fake;};
    q('#sv-wy-run').click();await frame();check(RV.solve.state.wyRun,'Wyckoff run did not start');
    fake.onmessage({data:{type:'wy-progress',wave:1,waves:1,restart:1,restarts:1,generation:5,generations:10,best:.8,cc:.81,z:2,zIndex:1,zCount:1,assignment:'SI 2i',bestSites:wySite}});
    fake.onmessage({data:{type:'wy-error',rejected:true,message:'Z = 2: no legal structure'}});await frame();w.Worker=Orig;
    check(RV.solve.state.wy && RV.solve.state.wy.error==='Z = 2: no legal structure' && !RV.solve.state.wy.sols,'A structure the worker rejected was kept: '+JSON.stringify(RV.solve.state.wy && (RV.solve.state.wy.error || RV.solve.state.wy.salvaged)));
    check(/Seed \d+: type it into Seed/.test(q('#sv-wy-sol').textContent),'The failed run does not name its seed: '+q('#sv-wy-sol').textContent.slice(0,200));
    // Z = 2 rejected, then a hard error before Z = 4 showed anything: the rejected Z's live best is not kept either
    w.Worker=function(url){if(!String(url).includes('wyckoff_worker'))return new Orig(url);fake={sent:[],terminate(){},postMessage(job){this.sent.push(job.type);}};return fake;};
    q('#sv-wy-run').click();await frame();check(RV.solve.state.wyRun,'Wyckoff run did not start');
    fake.onmessage({data:{type:'wy-progress',wave:1,waves:1,restart:1,restarts:1,generation:5,generations:10,best:.8,cc:.81,z:2,zIndex:1,zCount:2,assignment:'SI 2i',bestSites:wySite}});
    fake.onmessage({data:{type:'wy-zrejected',z:2}});
    fake.onmessage({data:{type:'wy-error',message:'device lost'}});await frame();w.Worker=Orig;
    check(RV.solve.state.wy && RV.solve.state.wy.error==='device lost' && !RV.solve.state.wy.sols,'The live best of a rejected Z was kept after a hard error: '+JSON.stringify(RV.solve.state.wy && (RV.solve.state.wy.error || RV.solve.state.wy.salvaged)));
    record('A structure the Wyckoff worker rejected is not kept as a provisional result, also when a failure follows');
    // one Stop cut the only search short and the worker then found no legal structure: not a verdict, so the best the
    // page was shown is kept, as before
    w.Worker=function(url){if(!String(url).includes('wyckoff_worker'))return new Orig(url);fake={sent:[],terminate(){},postMessage(job){this.sent.push(job.type);}};return fake;};
    q('#sv-wy-run').click();await frame();check(RV.solve.state.wyRun,'Wyckoff run did not start');
    fake.onmessage({data:{type:'wy-progress',wave:1,waves:1,restart:1,restarts:1,generation:5,generations:10,best:.8,cc:.81,z:2,zIndex:1,zCount:1,assignment:'SI 2i',bestSites:wySite}});
    RV.solve.stop();await frame();
    fake.onmessage({data:{type:'wy-error',rejected:false,message:'Stopped before any value of Z gave a structure that passes the final checks (Z = 2: Every candidate breaks a final distance or coordination constraint).'}});await frame();w.Worker=Orig;
    {const cut=RV.solve.state.wy;
    check(cut && cut.sols && cut.sols.length===1 && cut.sols[0].unrefined && cut.salvaged && RV.solve.wyStop(cut).stopped && RV.solve.wyStatus(cut)==='Stopped','The best structure of a search Stop cut short was dropped: '+JSON.stringify(cut && (cut.error || cut.salvaged)));
    check(/Stopped before any value of Z gave a structure that passes the final checks \(Z = 2: .*\)\. Kept the best structure received before the search ended; this one has search coordinates only/.test(q('#sv-wy-sol').textContent),'The kept structure of a stopped search is not explained: '+q('#sv-wy-sol').textContent.slice(0,300));}
    record('The best structure of a search Stop cut short is kept, even when the worker found nothing usable');

    // 5. WPPF intensities stay usable after unrelated edits and a rename, and are prepared again after a real change
    const sv=RV.solve.state,exNote=()=>q('#sv-extract-note').textContent;
    const until=async(cond,what,ms)=>{const end=Date.now()+(ms||20000);while(!cond()){if(Date.now()>end)throw Error('Timed out: '+what+' | '+exNote());await wait(30);}};
    St.selectIds([ds.id]);Object.keys(ds.fit).forEach(n=>ds.fit[n]=n==='bkg0');RV.bus.emit('params',{});await RV.cmd.fit();
    q('#tab-structure').click();await frame();
    await until(()=>sv.ints && sv.ints.dsId===ds.id && !S.busy,'intensities after the fit');
    const I0=sv.ints,oldName=ph.name;
    ph.name='Synthetic Si renamed';RV.bus.emit('phases');RV.bus.emit('params',{});RV.bus.emit('params',{});await frame();await wait(300);await frame();
    check(sv.ints===I0 && !q('#sv-cf-run').disabled,'An unrelated edit or a rename made the intensities unusable: '+exNote());
    ph.name=oldName;RV.bus.emit('phases');await frame();
    St.setFit('zero',!ds.fit.zero,[ds]);await frame();
    await until(()=>sv.ints && sv.ints!==I0 && !S.busy,'intensities prepared again after a new tick');
    const I1=sv.ints;St.setFit('zero',!ds.fit.zero,[ds]);await frame();
    await until(()=>sv.ints && sv.ints!==I1 && !S.busy,'intensities prepared again after the tick is undone');
    St.setParam('zero',ds.p.zero+.01,[ds]);await frame();
    check(!sv.ints && /Fit this dataset in WPPF first/.test(exNote()),'A changed value kept the old intensities: '+exNote());
    record('WPPF intensities survive unrelated edits and a rename, and are prepared again after a real change');

    // 6. With one phase, the dataset chosen under WPPF intensities stays chosen while it holds the phase
    St.setParam('zero',ds.p.zero-.01,[ds]);
    const ds2=St.insertDatasets([St.makeDataset({name:'Second pattern',tth:Array.from(ds.tth),y:Array.from(ds.y),inst:{bkgN:1,lambda2:0,ratio:0,resolutionType:'simple_pvoigt'}})],{estimate:false,selectAll:true})[0];
    Object.keys(ds2.p).forEach(n=>{if(n in ds.p)ds2.p[n]=ds.p[n];ds2.fit[n]=!!ds.fit[n];});
    St.store('fitmode','single');RV.bus.emit('fitmode');St.selectIds([ds.id,ds2.id]);await RV.cmd.fit();
    check(ds.stats && ds.stats.ok!==false && ds2.stats && ds2.stats.ok!==false,'The two datasets were not fitted');
    St.selectIds([ds.id]);await frame();
    check(sv.dsId===ds.id,'Structure does not start on the first selected dataset: '+sv.dsId);
    const pickDs=q('#sv-ds');pickDs.value=String(ds2.id);pickDs.dispatchEvent(new w.Event('change',{bubbles:true}));await frame();
    St.selectIds([ds.id,ds2.id]);await frame();St.selectIds([ds.id]);await frame();
    check(sv.dsId===ds2.id && q('#sv-ds').value===String(ds2.id),'The chosen dataset was replaced by the first selected one: '+sv.dsId);
    await until(()=>sv.ints && sv.ints.dsId===ds2.id && !S.busy,'intensities of the chosen dataset');
    St.setPhaseIn([ds2],ph,false);await frame();
    check(sv.dsId===ds.id,'A dataset without the phase stayed chosen: '+sv.dsId);
    record('With one phase, the dataset chosen under WPPF intensities stays chosen until it no longer holds the phase');

    // 7. The space-group test belongs to the phase it was run on
    await until(()=>sv.ints && sv.ints.dsId===ds.id && !S.busy && !q('#solve [data-sv="sgt"]').disabled,'the space-group test to be ready');
    q('#solve [data-sv="sgt"]').click();
    await until(()=>sv.sgt && !S.busy,'the space-group test');
    check(sv.sgt.phaseKey===ph.key && sv.sgt.dsId===ds.id && !sv.sgt.error,'The test does not record its phase: '+(sv.sgt.error || sv.sgt.phaseKey));
    const saved=RV.solve.archive(false);check(saved.sgt.phaseKey===ph.key,'The saved test lost its phase');
    const ph2=St.makePhase({name:'Other phase',sg:St.resolveSG(2),cell:{a:6,b:7,c:8,alpha:90,beta:95,gamma:90},atoms:[]});St.addPhase(ph2,[]);await frame();
    const sgtOut=()=>q('#sv-sgt-out'),hallOf=b=>b.getAttribute('data-sgset').split('|').slice(1).join('|');
    q('[data-svph="'+ph2.key+'"]').click();await frame();
    check(!sgtOut().querySelector('.sgt-set') && /last space-group test is of Synthetic Si/.test(sgtOut().textContent),'The test of another phase is offered for '+ph2.name+': '+sgtOut().textContent.slice(0,160));
    q('[data-svph="'+ph.key+'"]').click();await frame();
    const chip=[...sgtOut().querySelectorAll('.sgt-set')].find(b=>hallOf(b)!==ph.sg.hall);
    check(chip,'No other group to choose in the table of '+ph.name);
    sv.phaseKey=ph2.key;chip.click();await frame();
    check(ph.sg.hall===hallOf(chip) && ph2.sg.number===2,'The chosen group was not set on the tested phase: '+ph.sg.symbol+' / '+ph2.sg.symbol);
    RV.solve.restoreArchive(saved);await frame();
    check(sv.sgt && sv.sgt.phaseKey===ph.key,'Restoring a project lost the phase of the test');
    const legacy=JSON.parse(JSON.stringify(saved));delete legacy.sgt.phaseKey;RV.solve.restoreArchive(legacy);await frame();
    q('[data-svph="'+ph.key+'"]').click();await frame();
    check(sv.sgt && sgtOut().querySelector('.sgt-set'),'A test saved without its phase key is not shown for the phase of its name');
    St.removePhase(ph2.key);await frame();check(sv.sgt,'Deleting another phase dropped the test');
    St.removePhase(ph.key);await frame();check(!sv.sgt,'The test of a deleted phase was kept');
    record('The space-group test is shown and applied only for the phase it was run on, saved with it, and dropped with it');

    check(!errors.length,'Browser errors: '+errors.join('; '));record('no browser errors');
    window.browserTestResult={ok:true,results};
  }catch(e){results.push({name:'failure',pass:false,error:String(e && e.stack || e)});out.textContent=JSON.stringify(results,null,2);window.browserTestResult={ok:false,results};}
})();
