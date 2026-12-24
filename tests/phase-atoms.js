(async function(){
  'use strict';
  // Phases → Fragment… and Atoms from CIF…: the buttons, their dialogs, the atoms and restraints they make, and Undo.
  const iframe=document.getElementById('app'),out=document.getElementById('results'),results=[];
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  function check(ok,msg){if(!ok)throw Error(msg);}
  function record(name){results.push({name,pass:true});out.textContent=JSON.stringify(results,null,2);}
  try{
    const w=iframe.contentWindow,deadline=Date.now()+20000;
    while(!w.RV?.state?.S.tables || !w.RV.state.S.sgReady){if(Date.now()>deadline)throw Error('Startup timed out');await wait(30);}
    const RV=w.RV,St=RV.state,S=St.S,doc=w.document,q=s=>doc.querySelector(s),errors=[];
    w.addEventListener('error',e=>errors.push(e.message));
    const frame=()=>new Promise(r=>w.requestAnimationFrame(()=>w.requestAnimationFrame(r)));
    const dialog=async()=>{for(let i=0;i<100 && !q('#dlg').open;i++)await wait(20);check(q('#dlg').open,'No dialog opened');};
    const settle=async()=>{for(let i=0;i<100 && q('#dlg').open;i++)await wait(20);await frame();};
    const pick=(text,name)=>{RV.ui.pickFiles=async()=>[new w.File([text],name,{type:'text/plain'})];};
    RV.app.showTab('phases');await frame();
    // the bar keeps New phase, Read CIF and Simulate; atoms, constraints and restraints are in each phase
    check(!q('.phase-bar [data-act="fragment"],.phase-bar [data-act="atoms-cif"],.phase-bar [data-act="atom"],.phase-bar [data-atomic-constraints],.phase-bar [data-restraints]') && q('.phase-bar').children.length===3,'The phase bar still holds per-phase buttons');
    check(!q('#pane-phases [data-act="fragment"]') && !q('[data-phase-accordion]'),'Fragment is offered, or an accordion shown, without a phase');
    check(!doc.querySelector('[data-workflow="scales"],[data-workflow="orientation"]') && typeof RV.cmd.scalesOnly==='function' && !RV.cmd.orientation,'Preferred orientation / Refine scales only are still in the Datasets bar, or the scales-only command is gone');
    record('The phase bar has no per-phase buttons, and nothing is offered without a phase');

    const ph=St.makePhase({name:'cimetidine',sg:St.resolveSG(14),cell:{a:10.39,b:18.82,c:6.82,alpha:90,beta:106.5,gamma:90},atoms:[]});
    St.addPhase(ph);St.selectPhase(ph.key);await frame();
    const other=St.makePhase({name:'other',sg:St.resolveSG(2),cell:{a:5,b:6,c:7,alpha:90,beta:90,gamma:90},atoms:[]});St.addPhase(other);St.selectPhase(ph.key);await frame();
    const accs=[...doc.querySelectorAll('#phase-accordions > [data-phase-accordion]')];
    check(accs.length===2 && accs[0].open && accs[0].contains(q('#phase-body')) && !accs[1].open,'One accordion per phase, the current one open with the editor');
    check(accs.every((a,i)=>a.querySelector('.acc-t').style.color===RV.plots.phaseVar(i)) && /[(]14[)]/.test(accs[0].querySelector('.acc-s').textContent),'Accordion titles are not in the phase colours, or lack the space group: '+accs[0].querySelector('.acc-s').textContent);
    accs[1].querySelector('summary').click();await frame();
    check(St.currentPhase()===other && q('[data-phase-accordion="'+other.key+'"]').open && q('[data-phase-accordion="'+other.key+'"]').contains(q('#phase-body')),'Opening an accordion did not select its phase');
    St.removePhase(other.key);St.selectPhase(ph.key);await frame();
    check(q('#pane-phases h2') && [...doc.querySelectorAll('#phase-body h2')].every(h=>!/Atomic constraints/.test(h.textContent)),'The phase still shows Atomic constraints');
    record('Every phase is an accordion titled in its plot colour; opening one selects it');
    const frag=()=>q('#phase-body [data-act="fragment"]'),cifBtn=()=>q('#phase-body [data-act="atoms-cif"]');
    check(frag() && cifBtn(),'Fragment / Atoms from CIF missing under the atoms');
    pick(await (await fetch('../test_files/cimetidine/cime.pdb')).text(),'cime.pdb');
    frag().click();await dialog();
    check(q('#f_skipH') && q('#f_skipH').checked && q('#f_restraints').checked,'Leave out H and Restraints are not offered, or not ticked');
    check(Number.isFinite(parseFloat(q('#f_x').value)) && !q('#f_mode'),'Centre missing, or Add/Replace offered for a phase without atoms');
    q('#dlg .btns .primary').click();await settle();
    check(ph.atoms.length===17 && ph.atoms.every(a=>a.site.mult===ph.ops.length),'The fragment did not give 17 atoms on general positions: '+ph.atoms.length);
    check(/^C1 N1 - /m.test(ph.restraints.text) && /fragment/i.test(q('#status-msg').textContent),'No restraints or no report: '+q('#status-msg').textContent);
    record('Fragment from cime.pdb: 17 heavy atoms on general positions, with bond and angle restraints');
    const atomBlock=q('#ph-atoms').closest('details'),structureBlock=q('[data-acc="phase-structure"]');
    check(atomBlock && atomBlock.contains(frag()) && structureBlock===atomBlock.nextElementSibling,'Atoms are not grouped in an accordion immediately followed by Structure');
    atomBlock.open=false;structureBlock.open=true;await frame();await frame();
    check(atomBlock.getBoundingClientRect().height<=atomBlock.querySelector('summary').getBoundingClientRect().height+3 && structureBlock.getBoundingClientRect().height>0 && q('#ph-struct canvas'),'Collapsing Atoms hid Structure or the viewer was not drawn');
    RV.phasesTab.build();await frame();
    check(!q('#ph-atoms').closest('details').open,'A rebuild forgot the collapsed Atoms preference');
    q('#ph-atoms').closest('details').open=true;await frame();
    record('The phase atom list collapses independently of its Structure viewer and remembers its state');

    const cif=['data_x','_cell_length_a 10.39','_cell_length_b 18.82','_cell_length_c 6.82','_cell_angle_alpha 90','_cell_angle_beta 106.5','_cell_angle_gamma 90',"_space_group_name_H-M_alt 'P 1 21/c 1'",
      'loop_','_atom_site_label','_atom_site_type_symbol','_atom_site_fract_x','_atom_site_fract_y','_atom_site_fract_z','S1 S 0.11 0.21 0.31','N1 N 0.41 0.12 0.33'].join(String.fromCharCode(10));
    pick(cif,'two.cif');
    cifBtn().click();await dialog();
    check(q('#f_mode') && q('#f_mode').value==='replace','Atoms from CIF does not offer Replace first for a phase with atoms');
    q('#dlg .btns .primary').click();await settle();
    check(ph.atoms.map(a=>a.label).join()==='S1,N1' && !ph.restraints.text.trim(),'Replace kept old atoms or their rules: '+ph.atoms.map(a=>a.label).join()+' | '+ph.restraints.text.slice(0,40));
    record('Atoms from CIF replaces the atoms, and the rules of the old ones go');

    RV.cmd.undo();await frame();
    check(St.currentPhase().atoms.length===17 && /^C1 N1 - /m.test(St.currentPhase().restraints.text),'Undo lost the fragment or its restraints');
    record('Undo brings back the fragment with its restraints');

    // Dataset → starting model: an atom that came onto a symmetry element, which is another site, keeps its coordinates,
    // and so do the atoms that a constraint ties to it; a project with that model opens
    const P4=St.makePhase({name:'Tetragonal',sg:St.resolveSG(99),cell:{a:4,b:4,c:4.1,alpha:90,beta:90,gamma:90},atoms:[{label:'Ba1',type:'Ba',x:.03,y:0,z:.1,occ:.5},{label:'Sr1',type:'Sr',x:.03,y:0,z:.1,occ:.5},{label:'Ti1',type:'Ti',x:.5,y:.5,z:.52}]});
    St.setCalculation('rietveld');St.addPhase(P4);
    const data=St.insertDatasets([St.makeDataset({name:'fitted',tth:[10,20,30],y:[1,2,1]})],{estimate:false,selectAll:true})[0],at=n=>P4.key+'.'+n,live=()=>St.phaseByKey(P4.key),before=live().atoms.map(a=>a.site.mult).join();
    check(before==='4,4,1','The sites of the test phase: '+before);
    async function take(rule,values){
      live().constraints=[rule];Object.keys(values).forEach(n=>{S.datasets.find(d=>d.id===data.id).p[at(n)]=values[n];});
      RV.app.showTab('phases');St.selectPhase(P4.key);await frame();q('#phase-body [data-act="model-from-dataset"]').click();await dialog();q('#dlg .btns .primary').click();await settle();
      const text=q('#status-msg').textContent,read=St.prepareProject(await RV.project.unpack(await RV.project.pack()));
      check(read.phases.find(p=>p.key===P4.key).atoms.map(a=>a.site.mult).join()===before,'The project gives the atoms other sites');
      return text;
    }
    let said=await take({kind:'equiv',component:'x',atoms:['Ba1','Sr1'],mult:[1,1]},{'Ba1.x':.0004,'Sr1.x':.0004,'Ti1.z':.55});
    check(live().v[at('Ba1.x')]===.03 && live().v[at('Sr1.x')]===.03 && live().v[at('Ti1.z')]===.55,'Atoms on the axis of their site were taken: '+JSON.stringify([live().v[at('Ba1.x')],live().v[at('Sr1.x')],live().v[at('Ti1.z')]]));
    check(/Ba1, Sr1 were not taken/.test(said),'Nothing says which atoms were left: '+said);
    live().v[at('Sr1.x')]=.27;said=await take({kind:'sum',component:'x',atoms:['Ba1','Sr1'],mult:[1,1],total:.3},{'Ba1.x':.0004,'Sr1.x':.2996});
    check(live().v[at('Ba1.x')]===.03 && live().v[at('Sr1.x')]===.27 && /Ba1, Sr1 were not taken: Ba1 has come onto a symmetry element.*tied to it/.test(said),'Only one of two tied atoms was taken: '+JSON.stringify([live().v[at('Ba1.x')],live().v[at('Sr1.x')]])+' '+said);
    said=await take({kind:'sum',component:'x',atoms:['Ba1','Sr1'],mult:[1,1],total:.3},{'Ba1.x':.05,'Sr1.x':.25});
    check(live().v[at('Ba1.x')]===.05 && live().v[at('Sr1.x')]===.25 && !/not taken/.test(said),'Atoms that stay on their site were not taken: '+said);
    record('Dataset → starting model keeps every atom on its site, with the atoms tied to it, and the project opens');
    // a dataset whose cell is none (a length of 0 can be typed) is refused before anything is changed
    const kept=JSON.stringify(live().v),undo=RV.history.count();S.datasets.find(d=>d.id===data.id).p[at('a')]=0;
    q('#phase-body [data-act="model-from-dataset"]').click();await dialog();q('#dlg .btns .primary').click();await settle();said=q('#status-msg').textContent;
    check(JSON.stringify(live().v)===kept && RV.history.count()===undo && /no valid cell/.test(said),'A cell of length 0 was taken, or nothing says why not: '+live().v[at('a')]+' '+said);
    record('Dataset → starting model refuses a dataset without a valid cell');
    check(!errors.length,errors.join('; '));
    window.browserTestResult={ok:true,results};
  }catch(e){results.push({name:'failure',error:String(e.stack || e)});out.textContent=JSON.stringify(results,null,2);window.browserTestResult={ok:false,results};}
})();
