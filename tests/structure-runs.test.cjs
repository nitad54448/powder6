// Charge-flipping and Wyckoff runs, from their start to a saved project: js/rietveld/rv_solve.js as the page loads it,
// without a page, and with workers that answer what each test tells them. tests/structure-runs.html checks what is drawn.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), test = require('node:test'), vm = require('node:vm');
const root = path.resolve(__dirname, '..'), read = file => fs.readFileSync(path.join(root, file), 'utf8');
const json = file => JSON.parse(read(file)), last = list => list[list.length - 1];
const database = json('sg/all.json'), tables = { xray: json('scatters/xray_wk1995_ions.json'), neutron: json('scatters/neutron.json'), anomalous: json('scatters/anomalous_chantler.json') };

function app() {
  const handlers = {}, dom = {}, storage = new Map(), workers = [], toasts = [], files = [];
  let stamps = 0;
  const c = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, TextDecoder, TextEncoder, performance, setTimeout, clearTimeout, setImmediate, clearImmediate, navigator: { hardwareConcurrency: 2 },
    localStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    // one element: the one on which RV.solve listens to the clicks and changes of the page
    document: { getElementById: () => null, querySelectorAll: () => [], querySelector: s => s === '#work' ? { addEventListener: (type, fn) => { (dom[type] = dom[type] || []).push(fn); } } : null },
    // fits run without a worker; a structure search gets one that keeps what it is sent
    Worker: function (url) {
      if (!/charge_flipping|wyckoff/.test(url)) throw new Error('no worker');
      const worker = { url, jobs: [], ended: false, postMessage(job) { this.jobs.push(job); }, terminate() { this.ended = true; }, answer(type, more) { this.onmessage({ data: { type, ...more } }); } };
      workers.push(worker);
      return worker;
    },
    RV: { version: 'test', bus: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: (ev, data) => (handlers[ev] || []).slice().forEach(fn => fn(data)) },
      app: { commandTab: () => 'datasets', resultTab: () => 'pattern', showTab() {}, calculation() {}, fitMode: () => 'single' }, workspace: { dataset: () => null }, results: { render() {} },
      ui: { readBuffer: f => f.arrayBuffer(), toast: (message, kind) => toasts.push({ message, kind }), log() {}, logLoad() {}, progress() {}, busyProgress() {}, confirm: async () => true, download: (name, text) => files.push({ name, text }),
        parseNum: v => String(v).trim() === '' ? NaN : Number(v), able() {}, fmt: String, esc: String, stamp: () => 'stamp ' + ++stamps, fileStamp: () => '20261223' } }
  });
  c.window = c;
  const load = file => vm.runInContext(read(file), c, { filename: file });
  for (const name of ['constants', 'crystal', 'profile', 'wppf_linear', 'polarization', 'scatterers', 'cif_reader', 'data_io', 'parsers', 'cif_structure', 'atomic_constraints', 'wyckoff_limits', 'distance_rules',
    'atom_restraints', 'molecule_rules', 'rietveld_core', 'cf_adaptive']) load('js/' + name + '.js');
  c.SG_DATABASE = database;
  load('js/sg_engine.js');
  for (const name of ['state', 'commands', 'sgtest', 'solve', 'fit_history', 'project', 'layout']) load('js/rietveld/rv_' + name + '.js');
  load('lib/jszip.min.js');
  const RV = c.RV, St = RV.state;
  St.S.sgReady = true;
  St.setTables(tables);
  RV.solve.init();
  // an event of the structure panels, in the results of a kind (cf, wy) when one is given
  function event(type, attrs, kind) {
    const read = k => k in attrs ? attrs[k] : null;
    const target = { id: '', checked: true, getAttribute: read, hasAttribute: k => k in attrs, closest: s => s === '#structure-result-' + kind ? {} : s === '[data-sv]' && attrs['data-sv'] ? { getAttribute: read } : null };
    dom[type].forEach(fn => fn({ target, preventDefault() {}, stopPropagation() {} }));
  }
  return { c, RV, St, S: St.S, solve: RV.solve, sv: RV.solve.state, history: RV.fitHistory, workers, toasts, files, press: (name, kind) => event('click', { 'data-sv': name }, kind), change: (attrs, kind) => event('change', attrs, kind) };
}

// One phase in P1 fitted by WPPF in the named patterns, with the intensities of the first one.
async function fitted(...names) {
  const a = app(), { c, RV, St, S } = a;
  St.setCalculation('rietveld');
  const ph = a.ph = St.makePhase({ name: 'Synthetic', sg: St.resolveSG(1), cell: { a: 4.2, b: 4.6, c: 5.1, alpha: 83, beta: 94, gamma: 101 }, atoms: [{ label: 'Si1', type: 'Si', x: .13, y: .21, z: .32 }] });
  St.addPhase(ph);
  St.insertDatasets((names.length ? names : ['pattern']).map((name, i) => St.makeDataset({ name, tth: Array.from({ length: 201 }, (_, k) => 15 + 6 * i + k * .2), y: Array(201).fill(100), inst: { bkgN: 1, lambda2: 0, ratio: 0, resolutionType: 'simple_pvoigt' } })), { estimate: false, selectAll: true });
  for (const ds of S.datasets) { ds.p[ph.key + '.scale'] = .002; ds.p.bkg0 = 10; ds.y = c.RVCore.evaluate(St.problemFor([ds]), 0).ycalc; }
  St.setCalculation('wppf'); St.setSetting('maxIter', 5);
  for (const ds of S.datasets) for (const n of Object.keys(ds.fit)) ds.fit[n] = n === 'bkg0';
  await RV.cmd.fit();
  a.use = i => { a.sv.phaseKey = ph.key; a.sv.dsId = S.datasets[i].id; a.sv.ints = a.sv.extractions[S.datasets[i].id].I; };
  a.use(0);
  return a;
}

// A charge-flipping run: start(a) presses the button and returns its worker, map(w, R) ends a start with a map of that R,
// placed(w, sites) answers the building of the sites.
function start(a, starts = 1) { a.sv.opts.cf.trials = starts; const n = a.workers.length; a.press('cf-run'); assert.equal(a.workers.length, n + 1, last(a.toasts)?.message); return last(a.workers); }
function map(w, R) { const job = last(w.jobs), N = job.gridSize; w.answer('cf-result', { results: { bestR: R, bestIter: 3, rHistory: [.6, .5, R], gridSize: N, cell: job.cell, symLambda: job.symLambda, weakFraction: job.weakFraction, backend: 'cpu', map: new Float32Array(N ** 3) } }); }
function placed(w, sites = [[.1, .2, .3]]) { assert.equal(last(w.jobs).type, 'build-structure'); w.answer('cf-structure', { results: { sites: sites.map(([x, y, z], i) => ({ rank: i + 1, x, y, z, height: 10 - i, relative: 1 - i / 10, charge: 10 - i, chargeRel: 1 - i / 10 })), symmetryCorrelation: .98, hand: 1, rawPeakCount: sites.length } }); }
function flip(a, R, sites) { const w = start(a); map(w, R); placed(w, sites); return last(a.history.list('wppf', 'cf')); }
// A Wyckoff search that ends with one solution per value of Z.
function search(a, ...Zs) {
  a.press('wy-run'); const w = last(a.workers); assert.equal(last(w.jobs)?.type, 'wyckoff-search', last(a.toasts)?.message);
  w.answer('wy-structure', { results: { stopped: false, zStopped: { skipped: [], cut: [] }, solutions: Zs.map(z => ({ z, assignment: 'SI 1a', refinement: { R: z / 100 }, stopped: false, screenedOnly: false, sites: [{ element: 'SI', wyckoff: '1a', multiplicity: 1, x: z / 10, y: .2, z: .3 }] })) } });
  return last(a.history.list('wppf', 'wy'));
}
// Opens a packed project, as reading its file does.
async function open(a, file) { await a.RV.cmd.openProject(await a.RV.project.unpack(vm.runInContext('Uint8Array', a.c).from(file))); assert.match(last(a.toasts).message, /^Opened a project/); }
const statusOf = (a, r) => /^Status\t(.*)$/m.exec(a.history.runReport(r))[1], noteOf = (a, r) => /^Note\t(.*)$/m.exec(a.history.runReport(r))[1];
const report = (a, kind) => a.solve.report(kind).lines.join('\n');

test('a charge-flipping run stopped while its sites are built is recorded as stopped, with the reason', async () => {
  const a = await fitted(), w = start(a);
  map(w, .2); assert.equal(last(w.jobs).type, 'build-structure');
  a.solve.stop();
  const r = last(a.history.list('wppf', 'cf'));
  assert.equal(statusOf(a, r), 'Stopped'); assert.equal(noteOf(a, r), 'Stopped before the sites were found.');
  assert.match(last(a.toasts).message, /\(stopped\): best R = 0\.2000 .*no sites \(Stopped before the sites were found\)/);
  assert.match(report(a, 'cf'), /### Charge flipping \(stopped\): best R = 0\.2000[\s\S]*No sites\. Stopped before the sites were found\./);
  assert.equal(a.S.busy, false); assert.equal(w.ended, true);
});
test('stopping during the random starts places the best map so far with a new worker', async () => {
  const a = await fitted(), first = start(a, 3);
  map(first, .3); map(first, .2); a.solve.stop();
  const second = last(a.workers); assert.notEqual(second, first); assert.equal(first.ended, true); assert.equal(a.S.busy, true);
  first.answer('cf-result', { results: { bestR: .01 } });   // an answer still on its way from the old worker
  placed(second);
  const r = last(a.history.list('wppf', 'cf'));
  assert.equal(r.solution.best.bestR, .2); assert.equal(r.solution.sites.length, 1); assert.equal(statusOf(a, r), 'Stopped'); assert.equal(noteOf(a, r), '—');
});
test('a start that fails is named and the others go on; a crash after a good start still places its map', async () => {
  const a = await fitted();
  let w = start(a, 3); map(w, .2); w.answer('cf-error', { message: 'device lost.' }); assert.equal(w.jobs.length, 3, 'the third start did not follow'); map(w, .15); placed(w);
  let r = last(a.history.list('wppf', 'cf'));
  assert.equal(statusOf(a, r), 'Completed'); assert.equal(r.solution.best.bestR, .15); assert.equal(r.solution.bestTrial, 3);
  assert.match(a.history.runReport(r), /^Failed starts\t2: device lost\.$/m); assert.match(report(a, 'cf'), /Failed starts: 2 \(device lost\)\./); assert.match(last(a.toasts).message, /3 random starts \(1 failed\)/); assert.equal(last(a.toasts).kind, 'warn');
  // the last start fails: the best map of the others is placed all the same
  w = start(a, 2); map(w, .25); w.answer('cf-error', { message: 'device lost' }); placed(w);
  r = last(a.history.list('wppf', 'cf')); assert.equal(r.solution.best.bestR, .25); assert.equal(r.solution.sites.length, 1);
  // the worker dies: a new one places the map, and the run says how it ended
  w = start(a, 4); map(w, .22); w.onerror({ message: 'boom' }); assert.notEqual(last(a.workers), w); placed(last(a.workers));
  r = last(a.history.list('wppf', 'cf')); assert.equal(statusOf(a, r), 'Ended with error'); assert.equal(noteOf(a, r), 'The charge-flipping worker crashed: boom.'); assert.equal(r.solution.sites.length, 1);
  assert.match(report(a, 'cf'), /Ended with an error: The charge-flipping worker crashed: boom\./); assert.match(last(a.toasts).message, /1 site, .*the search ended early: The charge-flipping worker crashed: boom\.$/);
});
test('a run without a map takes the place of the result shown before, and is not kept in History', async () => {
  const a = await fitted(), old = flip(a, .1), count = a.history.list('wppf', 'cf').length;
  a.solve.chooseRun('cf', old.id); assert.equal(a.solve.selectedRun('cf').id, old.id);
  start(a, 2); a.solve.stop();
  assert.equal(a.sv.cf.error, 'Stopped before any random start finished.'); assert.equal(a.solve.selectedRun('cf'), null, 'the older run is still the one shown'); assert.equal(a.solve.sourceRun('cf'), null);
  assert.equal(report(a, 'cf'), '## Structure solution\n\n### Charge flipping: no result\nStopped before any random start finished.'); assert.equal(a.history.list('wppf', 'cf').length, count);
  // the first start of a manual run fails: the others, which differ only by their seed, are not tried
  const w = start(a, 3); w.answer('cf-error', { message: 'No usable reflections' }); assert.equal(a.sv.cfRun, null); assert.equal(a.sv.cf.error, 'No usable reflections'); assert.equal(w.jobs.length, 1);
});
test('undo keeps the structure runs made since, their Keep mark and the numbering of the runs', async () => {
  const a = await fitted(), { RV, St, history } = a, ph = a.ph;
  RV.history.take('rename'); ph.name = 'Renamed';
  const r = flip(a, .1); history.keep(r.id, true);
  a.sv.opts.formula = 'Si'; const wy = search(a, 1);
  RV.history.undo();
  assert.equal(St.phaseByKey(ph.key).name, 'Synthetic'); assert.equal(history.find(r.id).pinned, true); assert.ok(history.find(wy.id)); assert.equal(a.sv.wy.historyId, wy.id);
  a.use(0); const next = flip(a, .3); assert.notEqual(next.id, r.id); assert.notEqual(next.id, wy.id); assert.equal(history.find(r.id).solution.best.bestR, .1);
});
test('a project keeps the solutions on screen: the Z chosen, and a run made again after an undo', async () => {
  const a = await fitted(), { RV, history } = a; a.sv.opts.formula = 'Si';
  RV.history.take('an edit');
  const wy = search(a, 1, 2); a.change({ 'data-wypick': '1' }, 'wy');
  assert.equal(a.sv.wy.sols[a.sv.wy.pick].z, 2);
  RV.history.undo(); a.use(0); await RV.cmd.fit(); a.use(0); const cf = flip(a, .1);
  assert.equal(new Set(history.list().map(r => r.id)).size, history.list().length);
  const file = await RV.project.pack();
  // opened over another project, and in a new session
  const other = await fitted(), fresh = app();
  for (const b of [other, fresh]) {
    await open(b, file);
    assert.equal(b.sv.wy.sols[b.sv.wy.pick].z, 2, 'the chosen Z was lost'); assert.equal(b.sv.wy.historyId, wy.id); assert.equal(b.solve.sourceRun('wy').kind, 'wy');
    assert.equal(b.sv.cf.best.bestR, .1); assert.equal(b.solve.sourceRun('cf').id, cf.id); assert.match(report(b, 'wy'), /### Wyckoff search: Si, Z = 2, /);
    assert.equal(b.sv.cf.I, b.sv.ints, 'the solution and the current intensities are one extraction');
  }
});
test('the CIF and the report of a solution name what it was made from, not what is chosen now', async () => {
  const a = await fitted('first', 'second'); a.sv.opts.formula = 'Si'; a.sv.opts.z = '2';
  flip(a, .1, [[.1, .2, .3], [.6, .7, .8]]);
  a.sv.opts.formula = 'PbSO4'; a.sv.opts.z = '4'; a.use(1);   // the next run is being set up, from the other pattern
  a.press('cf-cif', 'cf');
  const cif = last(a.files).text;
  assert.match(cif, /_chemical_formula_sum\s+'Si'/); assert.match(cif, /_cell_formula_units_Z\s+2\n/); assert.match(cif, /dataset first, extracted/); assert.equal(cif.match(/^ {2}Si\d /gm).length, 2);
  const I = a.sv.cf.I, text = report(a, 'cf');
  assert.ok(text.includes('intensities\t' + I.det.length + ' WPPF intensities of Synthetic (P1) in first, extracted ' + I.stamp), text); assert.doesNotMatch(text, /second/);
});
test('the solution on screen, its run and its dataset stay together through Set', async () => {
  const a = await fitted('first', 'second'), { RV, S, solve, history } = a;
  const A = flip(a, .1); a.use(1); const B = flip(a, .2);
  RV.layout.structureResult('cf'); assert.equal(RV.layout.structureRecord().id, B.id);
  history.restore(A.id);
  assert.equal(RV.layout.structureRecord().id, A.id, 'the dataset of the last run would be printed with the solution of this one'); assert.equal(a.sv.cf.best.bestR, .1); assert.equal(a.sv.dsId, A.datasets[0].id);
  assert.match(solve.reportSelected().lines.join('\n'), /best R = 0\.1000[\s\S]*in first, extracted/);
  // an older run chosen in the list is shown, printed and saved in place of the live solution, which stays as it is
  RV.layout.structureResult('cf', B.id); assert.equal(RV.layout.structureRecord().id, B.id); assert.match(solve.reportSelected().lines.join('\n'), /best R = 0\.2000[\s\S]*in second, extracted/); assert.equal(a.sv.cf.best.bestR, .1);
  RV.layout.structureResult('cf', 'latest'); assert.equal(RV.layout.structureRecord().id, A.id);
});
test('a project opens with its own latest runs shown, whatever was chosen in the one before', async () => {
  const a = await fitted(), { RV, history, solve } = a, first = history.list('wppf', 'fit')[0], one = flip(a, .1); flip(a, .2);
  await RV.cmd.fit(); a.use(0);
  const file = await RV.project.pack();   // the runs of this project have the numbers of those chosen next
  solve.chooseRun('cf', one.id); RV.layout.showResult('wppf'); RV.layout.selectRun(first.id);
  assert.equal(solve.selectedRun('cf').id, one.id); assert.equal(RV.layout.record().id, first.id);
  await open(a, file);
  assert.equal(solve.selectedRun('cf'), null); assert.equal(solve.sourceRun('cf').solution.best.bestR, .2); assert.equal(RV.layout.record().id, last(history.list('wppf', 'fit')).id);
});
test('what a stop did to a Wyckoff search is read from its result', () => {
  const { solve } = app(), of = results => ({ status: solve.wyStatus({ results }), summary: solve.wyStopSummary({ results }), note: solve.stopNote({ z: 2, stopped: results.stopped && results.zStopped?.cut.includes(2) }, { results }) });
  assert.deepEqual(of({ stopped: false, zStopped: { skipped: [], cut: [] } }), { status: '', summary: '', note: '' });
  assert.deepEqual(of({ stopped: true, zStopped: { skipped: [6], cut: [4] } }), { status: 'Stopped', summary: 'yes (not searched: Z = 6; cut short: Z = 4)', note: 'Stopped: the search for this Z ran to its end; not searched: Z = 6; cut short: Z = 4.' });
  assert.match(of({ stopped: true, zStopped: { skipped: [], cut: [2] } }).note, /^Stopped early: the search for this Z did not run to its end/);
  assert.deepEqual(of({ stopped: false, salvaged: 'The Wyckoff worker crashed: x' }), { status: 'Kept after failure', summary: '', note: 'The Wyckoff worker crashed: x. Kept the best structure received before the search ended. The choice is provisional.' });
  assert.equal(of({ stopped: true, salvaged: 'Stopped before the search returned its final result.' }).summary, 'yes');
});
