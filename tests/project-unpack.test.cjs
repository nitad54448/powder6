// RV.project.unpack must refuse a damaged or hostile archive with a clear message.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const context = vm.createContext({ console, TextDecoder, TextEncoder, setTimeout, clearTimeout, setImmediate, clearImmediate,
  RV: { state: { S: {} } } });
context.window = context;
vm.runInContext(read('lib/jszip.min.js'), context, { filename: 'jszip.min.js' });
vm.runInContext(read('js/rietveld/rv_project.js'), context, { filename: 'rv_project.js' });
const { JSZip, RV } = context;

// bytes made inside the context: JSZip there does not recognise a typed array of this realm
const binary = Type => values => { const bytes = new Uint8Array(new Type(values).buffer), out = new (vm.runInContext('Uint8Array', context))(bytes.length); out.set(bytes); return out; };
const f64 = binary(Float64Array), f32 = binary(Float32Array), i32 = binary(Int32Array);
async function archive(edit) {
  const doc = { format: 'powder6-project', version: RV.project.VERSION, datasets: [{ name: 'd', dataKey: 'k1' }], extractions: {},
    observations: [{ key: 'k1', columns: { tth: { path: 'o/tth.f64', length: 3 }, y: { path: 'o/y.f64', length: 3 } } }] };
  const files = { 'o/tth.f64': f64([10, 20, 30]), 'o/y.f64': f64([1, 2, 3]) };
  if (edit) edit(doc, files);
  const zip = new JSZip();
  zip.file('project.json', typeof doc === 'string' ? doc : JSON.stringify(doc));
  for (const [name, data] of Object.entries(files)) if (data) zip.file(name, data);
  return zip.generateAsync({ type: 'uint8array' });
}
const rejects = (edit, pattern) => async () => assert.rejects(async () => RV.project.unpack(await archive(edit)), pattern);

test('a well-formed project unpacks and hands each dataset its columns', async () => {
  const doc = await RV.project.unpack(await archive());
  assert.deepEqual(Array.from(doc.datasets[0].tth), [10, 20, 30]);
  assert.deepEqual(Array.from(doc.datasets[0].y), [1, 2, 3]);
  assert.equal(doc.datasets[0].sig, null);
});

test('a project.json that is not JSON is reported as such', async () => {
  const zip = new JSZip(); zip.file('project.json', '{ not json');
  await assert.rejects(async () => RV.project.unpack(await zip.generateAsync({ type: 'uint8array' })), /not valid JSON/);
});

test('an observation set without its columns object is refused with a message, not a TypeError',
  rejects(doc => { delete doc.observations[0].columns; }, /Invalid observation identifier/));

test('observation keys cannot collide with Object.prototype names',
  rejects(doc => { doc.observations.push({ key: 'k1', columns: {} }); }, /Invalid observation identifier/));

test('a key such as constructor or __proto__ is an ordinary key, not an inherited one', async () => {
  for (const key of ['constructor', '__proto__', 'toString']) {
    const bytes = await archive((doc, files) => { doc.datasets[0].dataKey = key; doc.observations[0].key = key; });
    const doc = await RV.project.unpack(bytes);
    assert.deepEqual(Array.from(doc.datasets[0].tth), [10, 20, 30], key);
  }
});

test('a dataset that points to missing observations is refused',
  rejects(doc => { doc.datasets[0].dataKey = 'nope'; }, /Missing observations for d/));

test('a column that claims a different length than its data is refused',
  rejects(doc => { doc.observations[0].columns.tth.length = 5; }, /Length mismatch of observation column o\/tth\.f64/));

test('an absurd declared column length is refused before anything is allocated',
  rejects(doc => { doc.observations[0].columns.tth.length = 1e15; }, /Invalid observation column/));

test('a negative or fractional column length is refused',
  rejects(doc => { doc.observations[0].columns.tth.length = -3; }, /Invalid observation column/));

test('a missing column file is refused',
  rejects((doc, files) => { delete files['o/y.f64']; }, /Missing observation column o\/y\.f64/));

test('datasets must be a list',
  rejects(doc => { doc.datasets = {}; }, /Missing project datasets/));

test('one project format is read: another one is refused, and the message names the Powder 6 that saved it', async () => {
  const say = async edit => { try { await RV.project.unpack(await archive(edit)); } catch (e) { return e.message; } return 'read'; };
  assert.equal(RV.project.VERSION, 6); assert.equal(await say(doc => { doc.version = 6; }), 'read');
  assert.equal(await say(doc => { doc.version = 5; doc.program = 'Powder 6, 3.0.1 (24 dec 2026)'; }), 'This project was saved by an earlier version of Powder 6 (3.0.1, project format 5), and this version reads format 6 only. Open it with the version that saved it.');
  assert.match(await say(doc => { doc.version = 7; doc.program = 'Powder 6, 5.2.0'; }), /a later version of Powder 6 \(5\.2\.0, project format 7\)/);
  // only a version number of the file is repeated
  for (const program of [undefined, 5, { a: 1 }, 'Powder 6, <b>3.0.1</b>', 'Other, 3.0.1']) assert.match(await say(doc => { doc.version = 4; doc.program = program; }), /an earlier version of Powder 6 \(project format 4\)/);
  assert.match(await say(doc => { doc.version = '5'; }), /format version of this project is not readable/);
  assert.match(await say(doc => { doc.format = 'other'; }), /not a Powder 6 project/);
});

// The WPPF extractions: a table in project.json, the precision matrix and index of each in entries of their own, and the
// key of the table wherever a solution or a run of History holds one.
function extraction(edit) {
  return archive((doc, files) => {
    doc.extractions = { x1: { stamp: 's', det: [], refl: [{ h: 1 }, { h: 2 }], pre: { n: 2, available: 2, s2: 1.5, Q: { path: 'q', length: 4 }, index: { path: 'ix', length: 2 } } } };
    doc.solutionState = { ints: 'x1', cf: { I: 'x1' }, wy: { error: 'no structure' } };
    doc.fitHistory = { records: [{ id: 'run-1' }, { id: 'run-2', solution: { I: 'x1' } }] };
    files.q = f64([1, 0.25, 0.25, 2]); files.ix = i32([0, 1]);
    if (edit) edit(doc, files);
  });
}
const refuses = (edit, pattern) => async () => assert.rejects(async () => RV.project.unpack(await extraction(edit)), pattern);
test('an extraction is read once, and the solutions and runs made from it share it', async () => {
  const doc = await RV.project.unpack(await extraction()), I = doc.solutionState.ints;
  // Array.from: the values are decoded inside the vm realm, whose Array is not this realm's
  assert.deepEqual(Array.from(I.pre.Q), [1, 0.25, 0.25, 2]);
  assert.deepEqual(Array.from(I.pre.index), [0, 1]);
  assert.equal(I.pre.s2, 1.5);
  assert.equal(doc.solutionState.cf.I, I);
  assert.equal(doc.fitHistory.records[1].solution.I, I);
  assert.equal(doc.extractions, undefined);
});
test('a project without its table of extractions is refused', refuses(doc => { delete doc.extractions; }, /Missing project extractions/));
test('a solution that names an extraction the project does not hold is refused',
  refuses(doc => { doc.fitHistory.records[1].solution.I = 'x2'; }, /names WPPF intensities that it does not hold/));
test('an extraction key such as constructor is not an inherited one',
  refuses(doc => { doc.solutionState.cf.I = 'constructor'; }, /names WPPF intensities that it does not hold/));
test('an extraction without its reflections is refused', refuses(doc => { delete doc.extractions.x1.refl; }, /Invalid WPPF extraction x1/));
test('a precision block whose entries are missing is refused', refuses((doc, files) => { files.q = null; }, /Missing WPPF precision matrix q/));
test('a precision matrix that claims more values than its entry holds is refused',
  refuses(doc => { const pre = doc.extractions.x1.pre; pre.n = 3; pre.Q.length = 9; }, /Length mismatch of WPPF precision matrix q/));
// The density map of the charge-flipping solution: 32-bit numbers in an entry of their own, one for each point of its grid.
function mapped(edit) {
  return archive((doc, files) => {
    doc.extractions = { x1: { stamp: 's', det: [], refl: [], pre: null } };
    doc.solutionState = { cf: { I: 'x1', best: { gridSize: 2 }, structure: { map: { path: 'm', length: 8 } } } };
    files.m = f32([0, .5, -1, 2, 3, 4, 5, 6]);
    if (edit) edit(doc, files);
  });
}
test('the density map of a solution is read as 32-bit numbers, on the origin of the group or as the search left it', async () => {
  const placed = (await RV.project.unpack(await mapped())).solutionState.cf;
  const left = (await RV.project.unpack(await mapped(doc => { const cf = doc.solutionState.cf; cf.best.map = cf.structure.map; cf.structure = null; }))).solutionState.cf;
  for (const map of [placed.structure.map, left.best.map]) { assert.equal(map.constructor.name, 'Float32Array'); assert.deepEqual(Array.from(map), [0, .5, -1, 2, 3, 4, 5, 6]); }
});
test('a density map that is missing, not an entry, or of another size than its grid is refused', async () => {
  const bad = (edit, pattern) => assert.rejects(async () => RV.project.unpack(await mapped(edit)), pattern);
  await bad((doc, files) => { files.m = null; }, /Missing density map m/);
  await bad((doc, files) => { files.m = f32([1, 2, 3]); }, /Length mismatch of density map m/);
  await bad(doc => { doc.solutionState.cf.structure.map = [0, 1, 2, 3, 4, 5, 6, 7]; }, /Invalid density map/);
  for (const gridSize of [3, '2', null]) await bad(doc => { doc.solutionState.cf.best.gridSize = gridSize; }, /does not have the size of its grid/);
  await bad(doc => { delete doc.solutionState.cf.best; }, /does not have the size of its grid/);
});
test('a density map counts against the memory budget', async () => {
  const bytes = await mapped(), size = (await JSZip.loadAsync(bytes)).file('project.json')._data.uncompressedSize, needed = size * 4 + 2 * (2 * 24 + 32);
  await assert.rejects(() => limited({ decoded: needed - 1 })(bytes), /reading it takes too much memory/); await limited({ decoded: needed })(bytes);
});
test('a precision matrix that is not square is refused',
  refuses((doc, files) => { doc.extractions.x1.pre.Q.length = 2; files.q = f64([1, 2]); }, /precision matrix of WPPF extraction x1 is not square/));
test('a precision index that names a reflection the extraction does not hold is refused',
  refuses((doc, files) => { files.ix = i32([0, 7]); }, /precision index names a reflection/));
test('an extraction without a precision block is read as such', async () => {
  const doc = await RV.project.unpack(await extraction(d => { d.extractions.x1.pre = null; }));
  assert.equal(doc.solutionState.ints.pre, null);
});

test('an extraction in which no intensity was determined is read, with an empty matrix', async () => {
  const none = (doc, files) => { Object.assign(doc.extractions.x1.pre, { n: 0, available: 0, Q: { path: 'q', length: 0 }, index: { path: 'ix', length: 0 } }); files.q = f64([]); files.ix = i32([]); };
  const pre = (await RV.project.unpack(await extraction(none))).solutionState.ints.pre;
  assert.equal(pre.n, 0); assert.equal(pre.Q.length, 0); assert.equal(pre.index.length, 0);
});
test('an empty entry does not stand for a precision matrix that has values',
  refuses((doc, files) => { files.q = f64([]); }, /Length mismatch of WPPF precision matrix q/));

// Small limits exercise actual ZIP metadata and decoding without huge fixtures.
function limited(overrides) {
  const sandbox=vm.createContext({console,TextDecoder,TextEncoder,setTimeout,clearTimeout,setImmediate,clearImmediate,RV:{state:{S:{}}}});
  sandbox.window=sandbox;
  vm.runInContext(read('lib/jszip.min.js'),sandbox);
  const source=read('js/rietveld/rv_project.js').replace(/var LIMITS=\{[^;]+;/,match=>match+'Object.assign(LIMITS,'+JSON.stringify(overrides)+');');
  vm.runInContext(source,sandbox);
  return async bytes=>sandbox.RV.project.unpack(new (vm.runInContext('Uint8Array',sandbox))(bytes));
}
test('archive entry counts are enforced',async()=>{
  await assert.rejects(()=>limited({files:2})(archiveBytes),/too large to open: too many files \(3, the limit is 2\)/);
});
let archiveBytes;
test.before(async()=>{archiveBytes=await archive();});
test('cumulative inflated bytes include unreferenced entries',async()=>{
  const stored=await archive((doc,files)=>{files['unused.txt']='x'.repeat(3000);});
  const zip=await JSZip.loadAsync(stored),bytes=await zip.generateAsync({type:'uint8array',compression:'DEFLATE'});
  assert.ok(bytes.byteLength<2000);
  await assert.rejects(()=>limited({archive:2000})(bytes),/its uncompressed size is too large/);
});
test('decoded allocation budget counts repeated references and temporary copies',async()=>{
  const bytes=await archive(doc=>{
    for(let i=2;i<=20;i++)doc.observations.push({key:'k'+i,columns:doc.observations[0].columns});
  });
  // Budget permits the JSON and one observation, but not all repeated columns.
  const zip=await JSZip.loadAsync(bytes),jsonSize=zip.file('project.json')._data.uncompressedSize;
  await assert.rejects(()=>limited({decoded:jsonSize*4+100})(bytes),/reading it takes too much memory/);
});

test('precision matrices count against the memory budget alongside observations',async()=>{
  const bytes=await extraction(),zip=await JSZip.loadAsync(bytes),jsonSize=zip.file('project.json')._data.uncompressedSize;
  // 2 bytes per byte of an entry: two columns of 3 values, a matrix of 4 values and an index of 2
  const needed=jsonSize*4+2*(2*24+32+8);
  await assert.rejects(()=>limited({decoded:needed-1})(bytes),/reading it takes too much memory/);
  await limited({decoded:needed})(bytes);
});
test('precision index sizes and signed lengths are validated before decoding',async()=>{
  for(const length of [-1,1.5,1e15])await assert.rejects(async()=>RV.project.unpack(await extraction(doc=>{doc.extractions.x1.pre.index.length=length;})),/Invalid WPPF precision index/);
  await assert.rejects(async()=>RV.project.unpack(await extraction(doc=>{doc.extractions.x1.pre.index.length=3;})),/Length mismatch of WPPF precision index ix/);
});
