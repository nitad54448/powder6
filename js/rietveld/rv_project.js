/* Portable compressed projects: JSON metadata in project.json, and a little-endian binary entry for each large block of
   numbers: every observation column, the precision matrix of every WPPF extraction and, when it is asked for, the
   density map of the charge-flipping solution. */
RV.project = (function(){
  'use strict';
  var St=RV.state,S=St.S,columns=['tth','y','sig','weights'];
  /* The project format. One version is written and read, and nothing is converted: a change to what a file holds raises
     VERSION, and a file of another version is refused with a message that names the Powder 6 that wrote it. */
  var FORMAT='powder6-project',VERSION=6;
  function plain(x){return !!x && typeof x==='object' && !Array.isArray(x);}
  // why doc cannot be read as a project, '' when it can
  function formatIssue(doc){
    if(!plain(doc) || doc.format!==FORMAT)return 'This is not a Powder 6 project.';
    if(doc.version===VERSION)return '';
    if(!Number.isInteger(doc.version))return 'The format version of this project is not readable.';
    var by=/^Powder 6, (\d{1,4}\.\d{1,4}\.\d{1,4})/.exec(doc.program);
    return 'This project was saved by '+(doc.version<VERSION?'an earlier':'a later')+' version of Powder 6 ('+(by?by[1]+', ':'')+'project format '+doc.version+'), and this version reads format '+VERSION+' only. Open it with the version that saved it.';
  }
  /* In memory a structure solution holds the WPPF extraction it was made from (solution.I), one object for all the
     solutions made from it. A file writes each extraction once, in a table, and a solution holds its key there. */
  function extractionKeys(){
    var keys=new Map();
    return {of:function(I){if(!keys.has(I))keys.set(I,'x'+(keys.size+1));return keys.get(I);},each:function(fn){keys.forEach(fn);}};   // fn(key, extraction)
  }
  // Compare saved content, not UI events: rendering and undo can emit the same
  // events as edits. Observation data is immutable and identified by dataKey.
  var savedSnapshot=null;
  /* The document as the saved state: everything project.json carries, except the fields that describe this session
     rather than the project. Two things are named rather than copied, because this runs on every save and every
     leave-page check: the extraction of each run in History (a run never changes, so its id says which it is) and the
     solution state, by RV.solve.archiveFingerprint(). */
  function snapshot(){
    var doc=JSON.parse(St.projectJSON([],{metadataOnly:true,extraction:extractionKeys().of}));
    delete doc.saved;
    delete doc.selection;delete doc.focus;delete doc.phaseSelection;
    // an undo takes a run away but not its number, and may bring the patterns back in another order: neither is an edit
    if(doc.fitHistory){delete doc.fitHistory.serial;delete doc.fitHistory.observations;}
    doc.solutionState=RV.solve?RV.solve.archiveFingerprint():null;
    return JSON.stringify(doc);
  }
  function markSaved(value){savedSnapshot=value===undefined?snapshot():value;}
  function hasUnsavedChanges(){
    if(savedSnapshot===null)return !!(S.datasets.length || S.phases.length);
    return snapshot()!==savedSnapshot;
  }
  // saved as the first; both are opened
  var EXTENSIONS=['.project','.archive'];
  // how long after a click the file dialog can still be opened: the browser gives about 5 s
  var CLICK_MS=4000;
  function isProjectName(name){return EXTENSIONS.some(function(e){return String(name || '').toLowerCase().slice(-e.length)===e;});}
  // a zip holding project.json, whatever the file is called (a pattern format may be a zip too: it has no project.json)
  async function isProjectArchive(buffer){
    var b=new Uint8Array(buffer,0,Math.min(4,buffer.byteLength));
    if(b.length<4 || b[0]!==0x50 || b[1]!==0x4b || b[2]!==0x03 || b[3]!==0x04 || typeof JSZip==='undefined')return false;
    try{return !!(await JSZip.loadAsync(buffer)).file('project.json');}catch(e){return false;}
  }
  function binary(array){var buffer=new ArrayBuffer(array.length*8),view=new DataView(buffer);for(var i=0;i<array.length;i++)view.setFloat64(i*8,array[i],true);return new Uint8Array(buffer);}
  function values(array){if(array.byteLength%8)throw new Error('Invalid observation column size.');var view=new DataView(array.buffer,array.byteOffset,array.byteLength),out=new Float64Array(array.length/8);for(var i=0;i<out.length;i++)out[i]=view.getFloat64(i*8,true);return out;}
  function ints32(array){return new Uint8Array(Int32Array.from(array).buffer);}
  function int32s(bytes){if(bytes.byteOffset%4)bytes=bytes.slice();return new Int32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);}
  function floats32(array){return new Uint8Array(Float32Array.from(array).buffer);}
  function float32s(bytes){if(bytes.byteOffset%4)bytes=bytes.slice();return new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);}
  // Limits on what an archive may claim, so a damaged or hostile file fails with a message instead of exhausting memory.
  var LIMITS={json:256e6,column:8e8,rows:100000,files:100000,archive:512e6,decoded:1e9};
  // memory while a file is read, in bytes per byte: the text and the objects of project.json; a binary entry, which is
  // inflated and then copied into its array
  var JSON_COST=4,BINARY_COST=2;
  /* The limit that a project goes over, in words, '' when it goes over none. pack asks before it writes and unpack before
     it decodes, and both count the same way, so a project that can be saved can be opened. size: {files, json, total (all
     entries, uncompressed), decoded}, in bytes but for files; a size that is not given is not checked. */
  function overLimit(size){
    function over(n,limit,what){return n>limit?what+' ('+Math.round(n/1e6)+' MB, the limit is '+Math.round(limit/1e6)+' MB)':'';}
    return (size.files>LIMITS.files?'too many files ('+size.files+', the limit is '+LIMITS.files+')':'') || over(size.json,LIMITS.json,'project.json is too large') ||
      over(size.total,LIMITS.archive,'its uncompressed size is too large') || over(size.decoded,LIMITS.decoded,'reading it takes too much memory');
  }
  var ADVICE=' Save it with Compact history, delete runs in History, lower the automatic history budget in Settings, or divide the datasets between several projects.';
  // a text longer than the browser can hold is a project too large to save: said so, with the advice
  function tooLarge(e){return e instanceof RangeError?new Error('it is too large for one file.'+ADVICE):e;}
  // the JSON form of an extraction: a copy without its precision matrix and index, which go into binary entries
  function extractionJSON(I,pre){return Object.assign(JSON.parse(JSON.stringify(Object.assign({},I,{pre:null}),function(k,v){return ArrayBuffer.isView(v)?Array.from(v):v;})),{pre:pre});}
  // everything a project file holds, not yet compressed: {zip, size (see overLimit)}
  function compose(opts){
    var keys=extractionKeys(),zip=new JSZip(),size={files:1,json:0,total:0,decoded:0},pool=RV.fitHistory.observations(),
      doc=JSON.parse(St.projectJSON(RV.ui.logEntries?RV.ui.logEntries():[],{metadataOnly:true,extraction:keys.of}));
    // a binary entry; returns what project.json says of it
    function entry(path,length,bytes){zip.file(path,bytes);size.files++;size.total+=bytes.length;size.decoded+=bytes.length*BINARY_COST;return {path:path,length:length};}
    if(opts.compact){doc.fitHistory.records=doc.fitHistory.records.filter(function(r){return r.pinned || r.id===(RV.fitHistory.latest(r.method)||{}).id;});var models=new Set(doc.fitHistory.records.map(function(r){return r.model;}));Object.keys(doc.fitHistory.models).forEach(function(k){if(!models.has(k))delete doc.fitHistory.models[k];});}
    var records=doc.fitHistory.records,needed=new Set(doc.datasets.map(function(d){return d.dataKey;}));
    records.forEach(function(r){r.datasets.concat(r.dependencies || []).forEach(function(d){needed.add(d.dataKey);});});
    doc.observations=Array.from(needed).map(function(key,i){
      var raw=pool[key],row={key:key,columns:{}};if(!raw)throw new Error('Missing observations '+key);
      columns.forEach(function(c){if(raw[c])row.columns[c]=entry('observations/'+i+'/'+c+'.f64',raw[c].length,binary(raw[c]));});
      return row;
    });
    doc.fitHistory.observations=[];
    // a density map is 4 bytes a grid point here, against about 20 of text in project.json
    function density(map){return entry('density/cf.f32',map.length,floats32(map));}
    var sol=doc.solutionState=RV.solve?RV.solve.archive(keys.of,opts.density?density:null):null,used=new Set(records.map(function(r){return r.solution && r.solution.I;}));
    if(sol)[sol.ints,sol.cf && sol.cf.I,sol.wy && sol.wy.I].forEach(function(k){used.add(k);});
    // The precision matrix is square, 8 bytes a value here against ~19 bytes of text in project.json: the largest thing a
    // solved structure puts in a project.
    doc.extractions={};
    keys.each(function(key,I){
      if(!used.has(key))return;   // only a run that a compact save leaves out was made from it
      var pre=I.pre,path='extractions/'+key+'/';
      doc.extractions[key]=extractionJSON(I,pre?Object.assign({},pre,{Q:entry(path+'Q.f64',pre.Q.length,binary(pre.Q)),index:entry(path+'index.i32',pre.index.length,ints32(pre.index))}):null);
    });
    var json=JSON.stringify(doc);zip.file('project.json',json);
    size.json=new TextEncoder().encode(json).length;size.total+=size.json;size.decoded+=size.json*JSON_COST;
    return {zip:zip,size:size};
  }
  async function pack(opts){
    opts=opts || {};if(typeof JSZip==='undefined')throw new Error('Project compression library is unavailable.');
    var made;try{made=compose(opts);}catch(e){throw tooLarge(e);}
    var issue=overLimit(made.size),out;
    if(!issue){
      out=await made.zip.generateAsync({type:'uint8array',compression:'DEFLATE',compressionOptions:{level:3}},function(p){if(opts.progress)opts.progress(p.percent);});
      issue=overLimit({total:out.byteLength});
    }
    if(issue)throw new Error('it could not be opened again: '+issue+'.'+ADVICE);
    return out;
  }
  // Advisory only: JSZip's per-entry header record. An empty entry has none: JSZip holds a promise of its content instead.
  function declaredSize(entry){var d=entry && entry._data;return !d?null:Number.isFinite(d.uncompressedSize)?d.uncompressedSize:typeof d.then==='function'?0:null;}
  function refuse(size){var issue=overLimit(size);if(issue)throw new Error('This project is too large to open: '+issue+'.');}
  async function unpack(buffer){
    if(typeof JSZip==='undefined')throw new Error('Project compression library is unavailable.');
    refuse({total:buffer.byteLength});
    var zip=await JSZip.loadAsync(buffer),entries=Object.values(zip.files).filter(function(file){return !file.dir;}),total=0;
    refuse({files:entries.length});
    entries.forEach(function(file){var n=declaredSize(file);if(!Number.isSafeInteger(n) || n<0)throw new Error('Invalid archive entry size.');total+=n;});
    refuse({total:total});
    var entry=zip.file('project.json');if(!entry)throw new Error('This archive is not a Powder 6 project.');
    var decoded=declaredSize(entry)*JSON_COST;refuse({json:declaredSize(entry),decoded:decoded});
    var json;try{json=await entry.async('string');}catch(e){throw new Error('project.json could not be read.');}
    var doc;try{doc=JSON.parse(json);}catch(e){throw new Error('project.json is not valid JSON.');}
    var issue=formatIssue(doc);if(issue)throw new Error(issue);
    /* Every reference to a binary entry ({path, length}: length values of width bytes) is checked before any entry is
       decoded. Repeated paths count too: each reference allocates an output and a temporary byte array. */
    function check(field,width,what){
      if(!plain(field) || typeof field.path!=='string' || !Number.isSafeInteger(field.length) || field.length<0 || field.length*width>LIMITS.column)throw new Error('Invalid '+what+'.');
      var file=zip.file(field.path);if(!file)throw new Error('Missing '+what+' '+field.path+'.');
      if(declaredSize(file)!==field.length*width)throw new Error('Length mismatch of '+what+' '+field.path+'.');
      decoded+=field.length*width*BINARY_COST;refuse({decoded:decoded});
    }
    async function read(field,width){var bytes=await zip.file(field.path).async('uint8array');if(bytes.length!==field.length*width)throw new Error('Length mismatch of '+field.path+'.');return bytes;}
    var pool=Object.create(null),rows=doc.observations,keys=new Set();
    if(!Array.isArray(rows))throw new Error('Missing project observations.');if(rows.length>LIMITS.rows)throw new Error('Too many observation sets.');if(!Array.isArray(doc.datasets))throw new Error('Missing project datasets.');
    rows.forEach(function(row){
      if(!plain(row) || typeof row.key!=='string' || keys.has(row.key) || !plain(row.columns))throw new Error('Invalid observation identifier.');
      keys.add(row.key);columns.forEach(function(c){if(row.columns[c])check(row.columns[c],8,'observation column');});
    });
    if(!plain(doc.extractions))throw new Error('Missing project extractions.');
    var extractions=new Map(Object.entries(doc.extractions));delete doc.extractions;
    extractions.forEach(function(I,key){
      var pre=plain(I)?I.pre:null;
      if(!plain(I) || !Array.isArray(I.refl) || !Array.isArray(I.det) || (pre!==null && !plain(pre)))throw new Error('Invalid WPPF extraction '+key+'.');
      if(!pre)return;
      check(pre.Q,8,'WPPF precision matrix');check(pre.index,4,'WPPF precision index');
      if(pre.n!==pre.index.length || pre.Q.length!==pre.n*pre.n)throw new Error('The precision matrix of WPPF extraction '+key+' is not square.');
    });
    var sol=plain(doc.solutionState)?doc.solutionState:{},cf=plain(sol.cf)?sol.cf:{},N=plain(cf.best)?cf.best.gridSize:null,maps=[cf.best,cf.structure].filter(function(m){return plain(m) && m.map!=null;});
    maps.forEach(function(m){
      check(m.map,4,'density map');
      if(!Number.isInteger(N) || m.map.length!==N*N*N)throw new Error('The density map does not have the size of its grid.');
    });
    for(var row of rows){
      var raw=pool[row.key]={key:row.key};for(var c of columns)raw[c]=row.columns[c]?values(await read(row.columns[c],8)):null;
      if(!raw.tth || !raw.y || raw.tth.length!==raw.y.length)throw new Error('Invalid powder observations.');
      if(raw.sig && raw.sig.length!==raw.tth.length)throw new Error('Observation uncertainty length mismatch.');
      if(raw.weights && raw.weights.length!==raw.tth.length)throw new Error('Observation weights length mismatch.');
    }
    for(var I of extractions.values()){
      if(!I.pre)continue;
      I.pre.Q=values(await read(I.pre.Q,8));I.pre.index=int32s(await read(I.pre.index,4));
      if(I.pre.index.some(function(i){return !plain(I.refl[i]);}))throw new Error('A WPPF precision index names a reflection that the extraction does not hold.');
    }
    for(var m of maps)m.map=float32s(await read(m.map,4));
    doc.datasets.forEach(function(d){var raw=plain(d) && typeof d.dataKey==='string'?pool[d.dataKey]:null;if(!raw)throw new Error('Missing observations for '+(plain(d) && d.name || 'a dataset'));columns.forEach(function(c){d[c]=raw[c];});});
    // the runs and the solutions get their extraction back in place of its key
    function link(owner,field){var I=extractions.get(owner[field]);if(!I)throw new Error('This project names WPPF intensities that it does not hold.');owner[field]=I;}
    var history=plain(doc.fitHistory)?doc.fitHistory:null;
    if(history){history.observations=Object.values(pool);(Array.isArray(history.records)?history.records:[]).forEach(function(r){if(plain(r) && plain(r.solution))link(r.solution,'I');});}
    ['cf','wy'].forEach(function(k){if(plain(sol[k]) && sol[k].error==null)link(sol[k],'I');});
    if(sol.ints!=null)link(sol,'ints');
    return doc;
  }
  /* Ask what to keep, make the whole file in memory, then ask WHERE and write. The browser empties an existing file as
     soon as it is chosen, so nothing that can fail comes between the choice and the write but the write itself. Every way
     out says what happened: refused while busy, cancelled, saved (name and size), or failed and why. */
  async function save(){
    var ui=RV.ui;
    if(S.busy){ui.toast('A calculation is running: wait for it to finish, or press Stop, then save the project again.','warn');return;}
    if(!S.datasets.length && !S.phases.length){ui.toast('Nothing to save yet: read a pattern or make a phase first.','info');return;}
    // The preset files started at load are part of the document. Waiting for them here is what keeps a save made in
    // the first moments of a session from being compared against a document they had not reached: without it the
    // project looked modified the moment it was written (beforeunload warned with nothing edited).
    if(RV.cmd && RV.cmd.defaultPresetsReady)await RV.cmd.defaultPresetsReady();
    if(RV.solve && RV.solve.gpuReady)await RV.solve.gpuReady();   // it sets the number of particles of the Wyckoff search
    RV.fitHistory.observations();var storage=RV.fitHistory.usage(),hasPicker=typeof window.showSaveFilePicker==='function' && window.isSecureContext!==false;
    var choice=await ui.prompt('Save project',[{key:'compact',label:'Compact history',type:'checkbox',value:false,hint:'Keep the current fit of each method and every run marked Keep. Otherwise save every run in History.'},{key:'density',label:'Include the CF density map',type:'checkbox',value:false,hint:'The map of the last charge-flipping solution: 1 MB for a grid of 64³ and 8 MB for 128³, before compression. Its sites and source information are always saved.'}],
      hasPicker?'Choose file…':'Save',
      'Observations: '+(storage.observations/1000000).toFixed(2)+' MB, stored once. Calculation history: '+(storage.history/1000000).toFixed(2)+' MB before compression. '+
      (hasPicker?'Next, choose the file name and folder.':'The file goes to your browser’s download folder (to choose it each time, enable “Ask where to save each file” in the browser’s download settings).'));
    if(!choice)return;
    if(S.busy){ui.toast('A calculation started meanwhile: the project was not saved. Save again when it ends.','warn');return;}
    function failed(x,file){ui.toast('The project could not be saved: '+String(x && x.message || x).replace(/\.$/,'')+'.'+file,'err');}
    var clicked=Date.now(),saving,output,target;
    St.setBusy(true,'Compressing project…');
    try{
      try{saving=snapshot();}catch(e){throw tooLarge(e);}
      output=await pack({compact:choice.compact,density:choice.density,progress:function(p){ui.progress(p,100,'Compressing '+p.toFixed(0)+'%');}});
    }catch(x){failed(x,hasPicker?' No file was changed.':' Nothing was downloaded.');return;}
    finally{St.setBusy(false);ui.progress(0,0);}
    var size=(output.byteLength/1000000).toFixed(2)+' MB';
    // The browser opens its file dialog for a few seconds after a click only: a project that took longer asks for another.
    if(hasPicker && Date.now()-clicked>CLICK_MS && !await ui.confirm('The project is ready ('+size+'). Choose the file name and folder.','Choose file…',false,'Save project')){ui.toast('Project not saved (cancelled).','info');return;}
    try{target=await ui.chooseSaveTarget('powder6_'+ui.fileStamp()+EXTENSIONS[0],'application/zip',{title:'Save project',description:'Powder 6 project',pickerId:'powder6-project',askName:false});}
    catch(x){ui.toast('The project was not saved: the browser refused the file ('+(x && x.message || x)+').','err');return;}
    if(!target){ui.toast('Project not saved (cancelled).','info');return;}
    if(target.handle)markSaved(null);   // the chosen file is empty until it is written: until then nothing is saved
    ui.progress(0,-1,'Writing '+target.name+'…');
    try{
      await ui.writeSaveTarget(target,output,'application/zip');
      markSaved(saving);
      ui.toast(target.download?'Saved project '+target.name+' ('+size+') to your browser’s download folder. If it is not there, look for a blocked-download notice next to the address bar.':'Saved project as '+target.name+' ('+size+').','ok');
    }catch(x){failed(x,target.handle?' The file '+target.name+' may have been left empty; save again.':' Nothing was downloaded.');}
    finally{ui.progress(0,0);}
  }
  return {FORMAT:FORMAT,VERSION:VERSION,formatIssue:formatIssue,extractionKeys:extractionKeys,pack:pack,unpack:unpack,save:save,markSaved:markSaved,hasUnsavedChanges:hasUnsavedChanges,binary:binary,values:values,EXTENSIONS:EXTENSIONS,isProjectName:isProjectName,isProjectArchive:isProjectArchive};
})();
