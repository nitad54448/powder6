/* Dataset setup and batch selection. Observations remain in the shared state;
 * this workspace reuses the existing instrument, background and fit commands. */
RV.datasets = (function () {
  'use strict';
  var St=RV.state,S=St.S,ui=RV.ui,dirty=true,lastRender=0,queued=0;
  function $(q){return document.querySelector(q);}
  function active(){return RV.app && RV.app.commandTab()==='datasets';}
  function render(force){
    dirty=true;if(!active())return;
    if(S.busy && !force && performance.now()-lastRender<1000)return;
    lastRender=performance.now();dirty=false;
    $('#dataset-summary').textContent=S.sel.size+' selected / '+S.datasets.length+' datasets for fitting and plotting.';
  }
  function schedule(){dirty=true;if(!active() || queued)return;queued=requestAnimationFrame(function(){queued=0;render(false);});}
  function init(){
    function simulationButtons(){document.querySelectorAll('[data-dataset-action="simulate"],[data-act="simulate"]').forEach(function(b){ui.able(b,S.busy?'Calculation running.':S.phases.some(St.canRietveld)?'':'Add atoms to a phase before simulation.');});}
    RV.bus.on('phases',simulationButtons);RV.bus.on('busy',simulationButtons);simulationButtons();
    var pane=$('#pane-datasets');
    pane.addEventListener('click',function(e){var b=e.target.closest('[data-dataset-action]');if(!b || S.busy)return;switch(b.dataset.datasetAction){
      case 'read':RV.cmd.readData();break;case 'demo':RV.cmd.demo();break;case 'simulate':RV.cmd.simulate();break;case 'delete':RV.cmd.deleteDatasets();break;
    }});
    ['datasets','selection','stats','data','phases','phaseSel','calculation'].forEach(function(ev){RV.bus.on(ev,schedule);});
    RV.bus.on('busy',function(b){if(!b)schedule();});
    RV.bus.on('tab',function(t){if(t==='datasets' && dirty)render(true);});
  }
  return {init:init,render:render};
})();
