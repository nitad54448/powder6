// What the panels, the run list and the pictures of the report show of charge-flipping runs that end in different ways.
// The worker answers what the test tells it; tests/structure-runs.test.cjs checks the records, projects and files.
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
    w.addEventListener('error',e=>errors.push(e.message));w.addEventListener('unhandledrejection',e=>errors.push('unhandled: '+(e.reason && e.reason.message || e.reason)));
    const frame=()=>new Promise(r=>w.requestAnimationFrame(()=>w.requestAnimationFrame(r))),text=s=>q(s).textContent,status=()=>text('#status-msg');
    function change(el,value){el.value=value;el.dispatchEvent(new w.Event('change',{bubbles:true}));}
    async function block(key,open){const d=q('#structure-result-cf [data-acc="'+key+'"]');d.open=open;await frame();}

    St.setCalculation('rietveld');
    const ph=St.makePhase({name:'Synthetic Si',sg:St.resolveSG(1),cell:{a:4.2,b:4.6,c:5.1,alpha:83,beta:94,gamma:101},atoms:[{label:'Si1',type:'Si',x:.13,y:.21,z:.32}]});St.addPhase(ph);
    const ds=St.insertDatasets([St.makeDataset({name:'Controlled pattern',tth:Array.from({length:501},(_,i)=>10+i*.2),y:Array(501).fill(100),inst:{bkgN:1,lambda2:0,ratio:0,resolutionType:'simple_pvoigt'}})],{estimate:false,selectAll:true})[0];
    ds.p[ph.key+'.scale']=.002;ds.p.bkg0=10;ds.y=w.RVCore.evaluate(St.problemFor([ds]),0).ycalc;
    St.setCalculation('wppf');Object.keys(ds.fit).forEach(n=>ds.fit[n]=n==='bkg0');St.setSetting('maxIter',5);
    await RV.cmd.fit();q('#tab-structure').click();await frame();
    change(q('#sv-formula-cf'),'Si');change(q('#sv-cf-trials'),'1');await frame();

    const Orig=w.Worker;let flip=null,grid=null;
    w.Worker=function(url){if(!String(url).includes('charge_flipping_worker'))return new Orig(url);return flip={jobs:[],terminate(){},postMessage(job){this.jobs.push(job);}};};
    async function start(){q('#sv-cf-run').click();await frame();check(RV.solve.state.cfRun,'Charge flipping did not start: '+status());}
    // the map of a run: one atom at the given position, a curve of its own
    function map(R,at){
      const {gridSize:N,cell,symLambda,weakFraction}=flip.jobs[0],m=new w.Float32Array(N**3);
      for(let z=0,i=0;z<N;z++)for(let y=0;y<N;y++)for(let x=0;x<N;x++,i++){const d=[x,y,z].map((v,k)=>{const u=v/N-at[k];return u-Math.round(u);});m[i]=Math.exp(-(d[0]**2+d[1]**2+d[2]**2)/.004);}
      grid=m;flip.onmessage({data:{type:'cf-result',results:{bestR:R,bestIter:9,rHistory:Array.from({length:40},(_,i)=>R+(1-R)*Math.exp(-i*R*4)),gridSize:N,cell,symLambda,weakFraction,backend:'cpu',map:m}}});
    }
    // aligned: with the map on the origin of the space group, the one that sites are drawn on
    function placed(at,aligned){flip.onmessage({data:{type:'cf-structure',results:{...(aligned && {map:grid.slice()}),sites:[{rank:1,x:at[0],y:at[1],z:at[2],height:10,relative:1,charge:10,chargeRel:1}],symmetryCorrelation:.98,hand:1,rawPeakCount:1}}});}
    async function run(R,at,aligned){await start();map(R,at);placed(at,aligned);await frame();const r=RV.fitHistory.list('wppf','cf').pop();check(r.solution.best.bestR===R,'The run was not recorded: '+status());return r;}
    const report=()=>RV.solve.reportSelected(),curve=()=>q('#sv-cf-spark').toDataURL(),shown=()=>text('#sv-cf-out dl dd'),picker=()=>q('#structure-run-select');

    // 1. a run and its two pictures
    const A=await run(.11,[.2,.3,.4]);RV.layout.structureResult('cf');await block('cf-density',true);await block('cf-struct',true);
    const a=report();
    check(/best R = 0\.1100/.test(a.lines.join('\n')) && a.image && /charge flipping/.test(a.image.title) && a.densityImage && /density of Synthetic Si in Controlled pattern/.test(a.densityImage.title),'The report of a run lacks its pictures: '+JSON.stringify({image:!!a.image,density:!!a.densityImage}));
    const B=await run(.23,[.6,.7,.8]),b=report();
    check(/best R = 0\.2300/.test(b.lines.join('\n')) && b.image && b.densityImage && b.image.url!==a.image.url && b.densityImage.url!==a.densityImage.url,'The second run was not drawn');
    record('the report of a charge-flipping run carries its 3D structure and its density map');

    // 2. an older run chosen: its numbers, its curve and its structure; History keeps no density, so no density picture
    change(picker(),A.id);await frame();
    const curveA=curve(),c=report();
    check(/^0\.1100/.test(shown()) && /best R = 0\.1100/.test(c.lines.join('\n')),'The chosen run is not the one shown: '+shown());
    check(!c.densityImage && /no retained density grid/.test(text('#sv-cf-density-none')),'The density of another run is in the report of the chosen one');
    check(c.image && c.image.url!==b.image.url,'The 3D structure of another run is in the report of the chosen one');
    await block('cf-density',false);await block('cf-density',true);check(curve()===curveA,'Opening 3D density draws the curve of the latest run beside the numbers of the chosen one');
    RV.bus.emit('theme');await frame();check(curve()===curveA && /^0\.1100/.test(shown()),'A change of theme draws the curve of the latest run beside the numbers of the chosen one');
    change(picker(),'latest');await frame();check(/^0\.2300/.test(shown()) && curve()!==curveA && report().densityImage,'The latest run is not shown again: '+shown());
    record('an older run is shown with its own curve and structure, and never with the pictures of another run');

    // 3. a run that ends while 3D density is closed: the map drawn before is not its map
    await block('cf-density',false);await run(.17,[.4,.1,.6]);
    check(!report().densityImage && report().image,'The report carries the density of the run before');
    await block('cf-density',true);const d=report().densityImage;check(d && d.url!==b.densityImage.url,'The density of the new run is not drawn when its block is opened');
    record('the density of an earlier run is not carried into the report of a new one');

    // 4. stopped before the first map, with an older run chosen: the message, no structure, no picture
    change(picker(),B.id);await frame();await start();RV.solve.stop();await frame();
    check(text('#sv-cf-out')==='Stopped before any random start finished.' && picker().value==='latest','The end of the last run is not shown: '+text('#sv-cf-out').slice(0,200)+' / '+picker().value);
    check(/No structure yet/.test(text('#sv-cf-st-head')) && !q('#sv-cf-st canvas') && q('#sv-cf-density').hidden && /No charge-flipping sites yet/.test(text('#sv-cf-sites')),'The structure of an earlier run stayed on screen: '+text('#sv-cf-st-head'));
    const e=report();check(/Charge flipping: no result\nStopped before any random start finished\./.test(e.lines.join('\n')) && !e.image && !e.densityImage,'The report of a run without a result: '+e.lines.join(' | '));
    record('a run stopped before its first map replaces the result on screen and in the report');

    // 5. a crash after the map: how it ended is said in the panel and in the report; a stop at the same moment too
    const count=RV.fitHistory.list('wppf','cf').length;
    await start();map(.31,[.5,.5,.5]);flip.onerror({message:'boom'});await frame();
    const why='The charge-flipping worker crashed: boom.';
    check(text('#sv-cf-out').includes('Ended with an error: '+why) && text('#sv-cf-sites').includes('No sites. '+why),'The panel hides how the run ended: '+text('#sv-cf-out').slice(0,300)+' / '+text('#sv-cf-sites'));
    check(report().lines.includes('Ended with an error: '+why) && report().lines.includes('No sites. '+why),'The report hides how the run ended');
    await start();map(.32,[.5,.5,.5]);RV.solve.stop();await frame();
    check(text('#sv-cf-out').includes('stopped') && text('#sv-cf-out').includes('Stopped before the sites were found.') && !/error/.test(text('#sv-cf-out')),'The panel hides that the run was stopped: '+text('#sv-cf-out').slice(0,300));
    check(/^### Charge flipping \(stopped\)/m.test(report().lines.join('\n')) && RV.fitHistory.list('wppf','cf').length===count+2,'The report hides that the run was stopped');
    record('a charge-flipping run that fails or is stopped after its map says so in the panel and in the report');

    // 6. the PDF is written in each of these states, for the dataset of the solution shown
    let saved=[];const click=w.HTMLAnchorElement.prototype.click;w.HTMLAnchorElement.prototype.click=function(){if(this.download)saved.push(this.download);else click.call(this);};
    for(const id of ['latest',A.id]){change(picker(),id);await frame();RV.pdf.report();check(/saved as PDF/.test(status()),'No PDF of '+id+': '+status());}
    w.HTMLAnchorElement.prototype.click=click;check(saved.length===2,'PDF files: '+saved);
    record('the PDF report is written for the latest run and for a chosen one');

    // 7. another project: its runs have the same numbers, and its latest solution is shown
    const file=await RV.project.pack();change(picker(),A.id);await frame();
    RV.ui.confirm=async()=>true;await RV.cmd.openProject(await RV.project.unpack(file));await frame();
    check(/Opened a project/.test(status()) && picker().value==='latest' && /^0\.3200/.test(shown()) && RV.fitHistory.find(A.id),'The run chosen in the project before is still chosen: '+picker().value+' / '+shown());
    record('a project opens with its latest solution shown');

    // 8. an undo brings back a fit whose intensities were prepared before: they are prepared again, however often
    const ready=async when=>{for(let i=0;i<150 && (S.busy || q('#sv-cf-run').disabled);i++)await wait(20);check(RV.solve.state.ints && !q('#sv-cf-run').disabled,'The structure searches stay unavailable '+when+': '+q('#sv-cf-run').title);};
    q('#tab-structure').click();await ready('after opening the project');
    for(const when of ['after an undo','after a second undo','after a third undo']){await RV.cmd.fit();await frame();RV.cmd.undo();await frame();await ready(when);}
    record('the structure searches are available again after every undo of a fit');

    // 9. Set makes a run of History the solution to work on: what is chosen then is saved with the project, and the report
    // from Plots has its picture (the 3D view stays drawn while the Structure commands are closed). An undo brings back the
    // solution before it
    const use=()=>q('#sv-cf-sites [data-cfuse]'),note=()=>/Press Set on the run in History/.test(text('#sv-cf-sites'));
    let pdf=null;const link=w.URL.createObjectURL;w.URL.createObjectURL=b=>{pdf=b;return link.call(w.URL,b);};w.HTMLAnchorElement.prototype.click=function(){if(!this.download)click.call(this);};
    const pictures=async()=>{pdf=null;RV.pdf.report();return (new TextDecoder('latin1').decode(await pdf.arrayBuffer()).match(/\/Subtype\s*\/Image/g) || []).length;};
    await run(.15,[.3,.3,.6]);RV.layout.structureResult('cf');q('#tab-datasets').click();await frame();
    check(!note(),'The latest solution is presented as a run of History');change(picker(),B.id);await frame();check(note(),'Nothing says that a choice on a run of History is not saved');
    q('#tab-history').click();q('[data-history-method="wppf"]').click();change(q('[data-history-run]'),A.id);q('[data-history-set="'+A.id+'"]').click();await frame();
    check(/^0\.1100/.test(shown()),'Set does not show its run: '+shown());
    RV.project.markSaved();use().click();await frame();check(RV.project.hasUnsavedChanges(),'A site unticked after Set is not saved with the project');use().click();await frame();
    check(picker().value==='latest' && !note(),'After Set the run is still a run of History: '+picker().value);
    q('#tab-pattern').click();await frame();const drawn=await pictures();check(drawn===2,'The report from Plots needs the pattern and the structure; pictures: '+drawn);
    RV.cmd.undo();await frame();RV.layout.structureResult('cf');await frame();
    check(picker().value==='latest' && /^0\.1500/.test(shown()),'The undo of Set did not bring back the solution before it: '+shown());
    record('Set makes a run the solution to work on, with its choices and pictures; an undo brings back the one before');

    // 10. the pictures follow the ticks, also while their block is closed, and the cell
    q('#tab-structure').click();await ready('after the undo of Set');await run(.19,[.2,.6,.4],true);RV.layout.structureResult('cf');await block('cf-struct',true);await block('cf-density',true);
    const full=report();use().click();await frame();check(report().densityImage && report().densityImage.url!==full.densityImage.url,'The density still marks a site that was unticked');use().click();await frame();
    await block('cf-density',false);use().click();await frame();check(!report().densityImage,'The report has the density picture from before the site was unticked');
    q('#tab-structure').click();await run(.21,[.25,.35,.45]);RV.layout.structureResult('cf');await frame();const small=report().image.url;
    St.setParam(S.phases[0].key+'.a',4.9,[S.datasets[0]]);await RV.cmd.fit();q('#tab-structure').click();await ready('after a fit in another cell');await run(.21,[.25,.35,.45]);RV.layout.structureResult('cf');await frame();
    check(RV.solve.state.cf.I.cell.a===4.9 && report().image.url!==small,'The same sites in another cell show the structure drawn before');
    record('the pictures of a solution follow its ticks and its cell');

    // 11. lower limits in Settings remove runs at once, also the one that is shown
    change(picker(),A.id);await frame();check(/^0\.1100/.test(shown()),'The run chosen is not shown: '+shown());St.setSetting('historyCount',1);await frame();
    check(!RV.fitHistory.find(A.id) && RV.fitHistory.list('wppf','cf').length===1 && picker().value==='latest' && /^0\.2100/.test(shown()),'A run that is no longer in History is still shown: '+picker().value+' / '+shown());
    record('a run that the History limits remove is no longer shown');

    // 12. the report of a solution whose run was deleted has the tables of its own dataset, whatever is selected
    const other=St.insertDatasets([St.makeDataset({name:'Other pattern',tth:[10,20,30],y:[1,2,1]})],{estimate:false})[0],tables=RV.results.reportText;let reported=[];
    await RV.fitHistory.remove(RV.fitHistory.list('wppf','cf')[0].id);RV.layout.structureResult('cf');St.selectIds([other.id]);await frame();
    check(/^0\.2100/.test(shown()) && RV.cmd.why('report')==='','The solution of a deleted run is not shown, or has no report: '+shown()+' '+RV.cmd.why('report'));
    RV.results.reportText=function(list){reported=reported.concat(list.map(d=>d.name));return tables.apply(this,arguments);};RV.pdf.report();RV.results.reportText=tables;
    check(reported.join()==='Controlled pattern' && /saved as PDF/.test(status()),'The report has the tables of '+reported+': '+status());
    record('the report of a solution without a run has the tables of its own dataset');
    w.URL.createObjectURL=link;w.HTMLAnchorElement.prototype.click=click;

    // 14. the run of the solution to work on stays in History, also in an opened project and after an undo
    St.selectIds([ds.id]);St.setSetting('historyCount',20);q('#tab-structure').click();await ready('before the last check');
    const [X,Y,Z]=[await run(.31,[.1,.2,.3]),await run(.32,[.2,.3,.4]),await run(.33,[.3,.4,.5])].map(r=>r.id),held=()=>RV.fitHistory.list('wppf','cf').map(r=>r.id).join(),live=()=>(RV.fitHistory.find(RV.solve.state.cf.historyId)||{}).id;
    RV.fitHistory.restore(X);St.setSetting('historyCount',1);check(held()===[X,Z].join() && live()===X,'Lower limits removed the run of the live solution: '+held());
    await RV.cmd.openProject(await RV.project.unpack(await RV.project.pack()));await frame();
    check(held()===[X,Z].join() && live()===X,'Opening the project removed the run of its live solution: '+held());
    RV.fitHistory.restore(Z);St.setSetting('historyCount',2);St.setSetting('historyCount',1);check(held()===Z,'The limits do not apply: '+held());
    RV.history.undo();await frame();check(held()===[X,Z].join() && live()===X,'The undo of Set removed the run of the solution that it brought back: '+held());
    record('the History limits never remove the run of the live solution');

    // 15. the space-group test in the report from Plots is of a phase of the project, whether the fit reported holds it or not
    const pattern=S.datasets[0],later=St.makePhase({name:'Later phase',sg:St.resolveSG(1),cell:{a:5,b:5.3,c:5.7,alpha:90,beta:95,gamma:90},atoms:[]}),group={number:1,symbol:'P 1',hall:'P 1',recs:[]};
    St.selectIds([pattern.id]);St.setCalculation('lebail');await RV.cmd.fit();const older=RV.fitHistory.latest('lebail');check(older,'No Le Bail fit: '+status());
    St.addPhase(later,[pattern.id]);RV.solve.state.sgt={n:9,axes:later.axes,cell:St.cellOf(later,later.v),laue:'-1',fitRec:group,rows:[{recs:[group],m:0,untested:0,p:.9}],phaseKey:later.key,phaseName:later.name,sgSymbol:'P1',dsId:pattern.id,dsName:pattern.name,stamp:'then'};
    const written=async()=>{q('#tab-pattern').click();await frame();let blob=null;const keep=w.URL.createObjectURL,go=w.HTMLAnchorElement.prototype.click;w.URL.createObjectURL=b=>{blob=b;return keep.call(w.URL,b);};w.HTMLAnchorElement.prototype.click=function(){if(!this.download)go.call(this);};RV.pdf.report();w.URL.createObjectURL=keep;w.HTMLAnchorElement.prototype.click=go;check(blob,'No report: '+status());return new TextDecoder('latin1').decode(await blob.arrayBuffer());};
    check(RV.fitHistory.latest('lebail').id===older.id && /Space-group test/.test(await written()),'The test of a phase made after the fit is not in the report');
    await RV.cmd.fit();check(RV.fitHistory.latest('lebail').id!==older.id,'No second Le Bail fit: '+status());St.removePhase(later.key);check(!/Space-group test/.test(await written()),'The test of a deleted phase is in the report');
    record('the report of a fit has the space-group test of a phase made later, and not that of a deleted one');

    w.Worker=Orig;check(!errors.length,'Browser errors: '+errors.join('; '));record('no browser errors');
    window.browserTestResult={ok:true,results};
  }catch(e){results.push({name:'failure',pass:false,error:String(e && e.stack || e)});out.textContent=JSON.stringify(results,null,2);window.browserTestResult={ok:false,results};}
})();
