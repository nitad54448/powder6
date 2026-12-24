// Charge-flipping and Wyckoff runs, from their start to a saved project: js/rietveld/rv_solve.js as the page loads it,
// without a page, and with workers that answer what each test tells them. tests/structure-runs.html checks what is drawn.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), test = require('node:test'), vm = require('node:vm');
const root = path.resolve(__dirname, '..'), read = file => fs.readFileSync(path.join(root, file), 'utf8');
const json = file => JSON.parse(read(file)), last = list => list[list.length - 1];
const database = json('sg/all.json'), tables = { xray: json('scatters/xray_wk1995_ions.json'), neutron: json('scatters/neutron.json'), anomalous: json('scatters/anomalous_chantler.json') };

function app() {
  const handlers = {}, dom = {}, storage = new Map(), workers = [], toasts = [], files = [];
  let stamps = 0, panel = () => null;
  const c = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, TextDecoder, TextEncoder, performance, setTimeout, clearTimeout, setImmediate, clearImmediate, navigator: { hardwareConcurrency: 2 },
    localStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    // one element: the one on which RV.solve listens to the clicks and changes of the page
    document: { getElementById: id => panel(id), querySelectorAll: () => [], querySelector: s => s === '#work' ? { addEventListener: (type, fn) => { (dom[type] = dom[type] || []).push(fn); } } : null },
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
  load('js/sg_engine.js'); load('js/sg_convert.js');
  for (const name of ['state', 'commands', 'sgtest', 'solve', 'fit_history', 'project', 'layout']) load('js/rietveld/rv_' + name + '.js');
  load('lib/jszip.min.js');
  const RV = c.RV, St = RV.state;
  St.S.sgReady = true;
  St.setTables(tables);
  // History listens to the events as in the page; its panel is there while it starts, then only the line of its size
  const part = { setAttribute() {}, addEventListener() {}, querySelector: () => part }, size = {};
  panel = () => part; RV.fitHistory.init(); panel = id => id === 'fit-history-size' ? size : null;
  RV.solve.init();
  // an event of the structure panels, in the results of a kind (cf, wy) when one is given
  function event(type, attrs, kind) {
    const read = k => k in attrs ? attrs[k] : null;
    const target = { id: attrs.id || '', value: attrs.value, checked: true, getAttribute: read, hasAttribute: k => k in attrs, closest: s => s === '#structure-result-' + kind ? {} : s === '[data-sv]' && attrs['data-sv'] ? { getAttribute: read } : null };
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
// placed(w, sites) answers the building of the sites. grid(n) gives the n values of a map; without it the map of a start
// is empty and the sites come without one.
function start(a, starts = 1) { a.sv.opts.cf.trials = starts; const n = a.workers.length; a.press('cf-run'); assert.equal(a.workers.length, n + 1, last(a.toasts)?.message); return last(a.workers); }
function map(w, R, grid = n => new Float32Array(n)) { const job = last(w.jobs), N = job.gridSize; w.answer('cf-result', { results: { bestR: R, bestIter: 3, rHistory: [.6, .5, R], gridSize: N, cell: job.cell, symLambda: job.symLambda, weakFraction: job.weakFraction, backend: 'cpu', map: grid(N ** 3) } }); }
function placed(w, sites = [[.1, .2, .3]], grid) { assert.equal(last(w.jobs).type, 'build-structure'); w.answer('cf-structure', { results: { ...(grid && { map: grid(last(w.jobs).gridSize ** 3) }), sites: sites.map(([x, y, z], i) => ({ rank: i + 1, x, y, z, height: 10 - i, relative: 1 - i / 10, charge: 10 - i, chargeRel: 1 - i / 10 })), symmetryCorrelation: .98, hand: 1, rawPeakCount: sites.length } }); }
function flip(a, R, sites) { const w = start(a); map(w, R); placed(w, sites); return last(a.history.list('wppf', 'cf')); }
// A Wyckoff search that ends with one solution per value of Z.
function search(a, ...Zs) {
  a.press('wy-run'); const w = last(a.workers); assert.equal(last(w.jobs)?.type, 'wyckoff-search', last(a.toasts)?.message);
  w.answer('wy-structure', { results: { stopped: false, zStopped: { skipped: [], cut: [] }, solutions: Zs.map(z => ({ z, assignment: 'SI 1a', refinement: { R: z / 100 }, stopped: false, screenedOnly: false, sites: [{ element: 'SI', wyckoff: '1a', multiplicity: 1, x: z / 10, y: .2, z: .3 }] })) } });
  return last(a.history.list('wppf', 'wy'));
}
// A space-group test of the intensities of a, as RV.solve records it.
function tested(a) { const I = a.sv.ints, group = { number: 1, symbol: 'P 1', hall: 'P 1', recs: [] }; a.sv.sgt = { n: 9, axes: I.axes, cell: I.cell, laue: '-1', fitRec: group, rows: [{ recs: [group], m: 0, untested: 0, p: .9 }], phaseKey: I.phaseKey, phaseName: I.phaseName, sgSymbol: 'P1', dsId: I.dsId, dsName: I.dsName, stamp: I.stamp }; }
// Opens a packed project, as reading its file does.
async function open(a, file) { await a.RV.cmd.openProject(await a.RV.project.unpack(vm.runInContext('Uint8Array', a.c).from(file))); assert.match(last(a.toasts).message, /^Opened a project/); }
const statusOf = (a, r) => /^Status\t(.*)$/m.exec(a.history.runReport(r))[1], noteOf = (a, r) => /^Note\t(.*)$/m.exec(a.history.runReport(r))[1];
const report = (a, kind) => a.solve.report(kind).lines.join('\n');
// chooses the pattern i in the list of the Structure tab
const choose = (a, i) => a.change({ id: 'sv-ds', value: String(a.S.datasets[i].id) });
const names = list => Array.from(list, x => x.name), unsaved = a => a.RV.project.hasUnsavedChanges();
const plain = value => JSON.parse(JSON.stringify(value));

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
test('the atoms of a Wyckoff solution go to the phase whatever charge flipping gave', async () => {
  const a = await fitted(), { RV, solve } = a, x = a.ph.key + '.Si1.x'; let asked = 0;
  RV.workspace.targetField = label => ({ key: 'targets', label, type: 'select', value: 'all', options: [['all', 'all']] });
  RV.ui.prompt = async () => { asked++; return { target: a.ph.key, name: '', B: .7, riet: false }; };
  const transfer = async () => { asked = 0; a.ph.v[x] = .13; await solve.exportTo('wy'); assert.equal(asked, 1, last(a.toasts)?.message); assert.equal(a.ph.v[x], .4); assert.equal(a.ph.v[a.ph.key + '.Si1.B'], .7); };
  const refit = async () => { await RV.cmd.fit(); a.use(0); };        // new atoms ask for new intensities
  a.sv.opts.formula = 'Si'; const old = search(a, 5), wy = search(a, 4);
  await transfer();
  await refit(); flip(a, .1); await transfer();                       // beside a charge-flipping solution
  await refit(); start(a, 2); solve.stop(); assert.ok(a.sv.cf.error); await transfer();   // beside a run without a result
  // from a run of History chosen in the list
  await refit(); flip(a, .1); RV.layout.structureResult('wy', old.id); asked = 0; a.press('wy-export', 'wy'); await new Promise(setImmediate);
  assert.equal(asked, 1, last(a.toasts)?.message); assert.equal(a.ph.v[x], .5); assert.equal(a.sv.wy.historyId, wy.id);
});
test('undoing Set of a structure run brings back the solution before it, with its intensities', async () => {
  const a = await fitted('first', 'second'), { RV, S, solve, history } = a, [first, second] = S.datasets.map(d => d.id);
  const A = flip(a, .1); choose(a, 1); const B = flip(a, .2), live = a.sv.cf, I = a.sv.ints;
  assert.equal(B.datasets[0].name, 'second');
  history.restore(A.id); assert.equal(a.sv.cf.best.bestR, .1); assert.equal(a.sv.dsId, first);
  RV.history.undo();
  assert.equal(a.sv.cf, live, 'the solution of Set is still there'); assert.equal(solve.sourceRun('cf').id, B.id);
  solve.hklWhy(); assert.equal(a.sv.dsId, second); assert.equal(a.sv.ints, I, 'the intensities are not those of the fit that came back');
  // a search made after Set keeps its place, and so does the other kind of solution
  history.restore(A.id); const C = flip(a, .3); RV.history.undo(); assert.equal(a.sv.cf.historyId, C.id);
  await RV.cmd.fit(); a.use(0); a.sv.opts.formula = 'Si'; const wy = search(a, 1); history.restore(A.id); RV.history.undo(); assert.equal(a.sv.cf.historyId, C.id); assert.equal(a.sv.wy.historyId, wy.id);
});
test('a choice made on a run of History stays with it while others are viewed, and leaves the live solution alone', async () => {
  const a = await fitted(), { RV, solve } = a, shown = () => /Z = (\d+)/.exec(solve.reportSelected().lines.join('\n'))[1];
  a.sv.opts.formula = 'Si'; const one = search(a, 1, 2), two = search(a, 3, 4);
  RV.layout.structureResult('wy', one.id); assert.equal(shown(), '1'); a.change({ 'data-wypick': '1' }, 'wy'); assert.equal(shown(), '2');
  RV.layout.structureResult('wy', two.id); assert.equal(shown(), '3');
  RV.layout.structureResult('wy', one.id); assert.equal(shown(), '2', 'the choice was lost'); assert.equal(a.history.find(one.id).solution.pick, 0, 'a run of History was changed');
  RV.layout.structureResult('wy', 'latest'); assert.equal(shown(), '3');
});
test('what is undone leaves nothing to save, and neither does looking at the Structure tab', async () => {
  const a = await fitted('first', 'second'), { RV, S, St, history, solve } = a, first = last(history.list('wppf', 'fit')), cf = flip(a, .1);
  RV.project.markSaved(); assert.equal(unsaved(a), false);
  await RV.cmd.fit(); assert.equal(unsaved(a), true); RV.history.undo(); assert.equal(unsaved(a), false, 'after a FIT');
  St.setParam('bkg0', 12, [S.datasets[0]]); RV.project.markSaved();
  history.restore(first.id); assert.equal(unsaved(a), true); RV.history.undo(); assert.equal(unsaved(a), false, 'after Set');
  history.restore(cf.id); assert.equal(unsaved(a), true); RV.history.undo(); assert.equal(unsaved(a), false, 'after Set of a structure run');
  await history.remove(cf.id); assert.equal(unsaved(a), true); RV.history.undo(); assert.equal(unsaved(a), false, 'after a deletion');
  history.keep(first.id, true); RV.project.markSaved(); history.restore(cf.id); RV.history.undo(); assert.equal(unsaved(a), false, 'after Set, with a run marked Keep');
  // an opened project; the tab takes a phase, a dataset and its intensities by itself
  await open(a, await RV.project.pack()); assert.equal(unsaved(a), false); choose(a, 1); solve.hklWhy(); assert.equal(unsaved(a), false, 'after a look at the Structure tab');
  // a choice on a solution is work to save
  a.sv.cf.sites[0].use = !a.sv.cf.sites[0].use; assert.equal(unsaved(a), true);
});
test('the dataset chosen in Structure is chosen again when the project is opened; one taken by default is not', async () => {
  const a = await fitted('first', 'second'), b = app();
  choose(a, 1); await open(b, await a.RV.project.pack()); b.solve.hklWhy(); assert.equal(b.sv.dsId, b.S.datasets[1].id);
  b.St.selectIds([b.S.datasets[0].id]); b.solve.hklWhy(); assert.equal(b.sv.dsId, b.S.datasets[1].id, 'a selection in Datasets took the place of the choice');
  choose(a, 0); a.sv.dsId = null; a.St.selectAll(); const c = await fitted('first', 'second'); c.solve.hklWhy(); await open(b, await c.RV.project.pack());
  b.St.selectIds([b.S.datasets[1].id]); b.solve.hklWhy(); assert.equal(b.sv.dsId, b.S.datasets[1].id, 'the default no longer follows the selection');
  // the dataset that Structure had taken after the fit is no choice when another one was selected before saving
  const shown = async (file, i) => { await open(b, file); b.solve.hklWhy(); const at = b.sv.dsId; b.St.selectIds([b.S.datasets[i].id]); b.solve.hklWhy(); return [at, b.sv.dsId]; }, [first, second] = Array.from(c.S.datasets, d => d.id);
  assert.equal(c.sv.dsId, first); c.St.selectIds([second]); assert.deepEqual(await shown(await c.RV.project.pack(), 0), [second, first], 'a default of before was opened as a choice');
  // nor is the one that a second phase asked for, once that phase is gone
  const other = c.St.makePhase({ name: 'Other', sg: c.St.resolveSG(1), cell: { a: 5, b: 5.2, c: 5.4, alpha: 90, beta: 90, gamma: 90 }, atoms: [] });
  c.St.addPhase(other, [second]); c.St.selectIds([first]); c.sv.phaseKey = other.key; c.solve.hklWhy(); assert.equal(c.sv.dsId, second);
  await open(b, await c.RV.project.pack()); assert.equal(b.sv.dsId, second, 'the dataset of the phase shown is not opened with it');
  b.St.removePhase(other.key); assert.equal(b.S.phases.length, 1); b.solve.hklWhy(); assert.equal(b.sv.dsId, first, 'it stayed when one phase was left');
  // the choice itself is saved: here the chosen dataset is also the first selected one
  const d = await fitted('first', 'second'); d.St.selectIds([d.S.datasets[0].id]); choose(d, 0); await open(b, await d.RV.project.pack()); b.solve.hklWhy();
  b.St.selectIds([b.S.datasets[1].id]); b.solve.hklWhy(); assert.equal(b.sv.dsId, b.S.datasets[0].id, 'a choice of the first selected dataset was opened as a default');
  // while its dataset is gone the choice is not used, and an undo that brings the dataset back brings back the choice
  const [kept, gone] = Array.from(d.S.datasets, x => x.id); choose(d, 1); d.St.selectIds([kept]); d.RV.history.take('delete the dataset'); d.St.removeDatasets([gone]); d.solve.hklWhy(); assert.equal(d.sv.dsId, kept);
  d.RV.history.undo(); d.solve.hklWhy(); assert.equal(d.sv.dsId, gone, 'the choice did not come back with its dataset'); choose(d, 0);
  // and the number of a chosen dataset that is gone is not given to another one
  const e = app(); const doc = JSON.parse(d.St.projectJSON([])); doc.solutionState = { chosenDs: 41 }; assert.equal(e.St.prepareProject(doc).numbers().dataset, 41);
});
test('the current fit of a method is null once it was undone, also when it was kept', async () => {
  const a = await fitted(), { RV, history } = a, r = last(history.list('wppf', 'fit'));
  history.keep(r.id, true); assert.equal(history.latest('wppf').id, r.id);
  RV.history.undo(); assert.ok(history.find(r.id), 'a kept fit went with the undo'); assert.equal(history.latest('wppf'), null);
  history.restore(r.id); assert.equal(history.latest('wppf').id, r.id);
});
test('asking for unsaved changes while a fit runs leaves the model of that fit alone', async () => {
  const a = await fitted(), { RV, S, history } = a;
  a.ph.name = 'Renamed'; RV.project.markSaved(); const done = RV.cmd.fit(); assert.equal(S.busy, true); unsaved(a); await done;
  const r = last(history.list('wppf', 'fit')); assert.match(history.runReport(r), /^Renamed\t/m);
  a.ph.name = 'Again'; history.restore(r.id); assert.equal(S.phases[0].name, 'Renamed');
});
test('a new phase never gets the key of a phase that a run of History still names', async () => {
  const a = await fitted(), { RV, St, history } = a, make = b => b.St.makePhase({ name: 'Another', sg: b.St.resolveSG(1), cell: { a: 5, b: 6, c: 7, alpha: 90, beta: 95, gamma: 90 }, atoms: [] });
  const first = last(history.list('wppf', 'fit'));
  RV.history.take('new phase'); const gone = make(a); St.addPhase(gone); await RV.cmd.fit(); const kept = last(history.list('wppf', 'fit')); history.keep(kept.id, true);
  RV.history.undo(); RV.history.undo(); assert.ok(!St.phaseByKey(gone.key)); assert.ok(history.find(kept.id));
  history.restore(first.id); assert.notEqual(make(a).key, gone.key, 'after Set');
  const b = app(); await open(b, await RV.project.pack()); const next = make(b); assert.notEqual(next.key, gone.key, 'after opening the project');
  b.St.addPhase(next); b.history.restore(kept.id); assert.deepEqual(names(b.S.phases), ['Synthetic', 'Another', 'Another']);
});
test('nor the key of a deleted phase whose limits or values are still kept', async () => {
  const a = await fitted(), { St, S } = a, b = app();
  const gone = St.makePhase({ name: 'Gone', sg: St.resolveSG(1), cell: { a: 5, b: 6, c: 7, alpha: 90, beta: 95, gamma: 90 }, atoms: [] }); St.addPhase(gone);
  St.setLimit(gone.key + '.a', [4.9, 5.1]); St.removePhase(gone.key); S.limits[gone.key + '.a'] = [4.9, 5.1];
  await open(b, await a.RV.project.pack()); assert.ok(b.S.limits[gone.key + '.a']);
  assert.notEqual(b.St.makePhase({ name: 'New', sg: b.St.resolveSG(1), cell: { a: 9, b: 6, c: 7, alpha: 90, beta: 95, gamma: 90 }, atoms: [] }).key, gone.key);
});
test('Set keeps the order of the lists, and its run is then the working setup', async () => {
  const a = await fitted('first', 'second', 'third'), { RV, S, St, history } = a;
  St.addPhase(St.makePhase({ name: 'Other', sg: St.resolveSG(1), cell: { a: 5, b: 6, c: 7, alpha: 90, beta: 95, gamma: 90 }, atoms: [] }), []);
  St.selectIds([S.datasets[1].id]); await RV.cmd.fit(); const r = last(history.list('wppf', 'fit')), before = [names(S.datasets), names(S.phases)];
  assert.equal(r.datasets.length, 1); St.setParam('bkg0', 20, [S.datasets[1]]); assert.equal(history.changed(r), true);
  history.restore(r.id); assert.deepEqual([names(S.datasets), names(S.phases)], before); assert.equal(history.changed(history.find(r.id)), false);
  // a dataset that is gone comes back at the end
  St.removeDatasets([S.datasets[1].id]); history.restore(r.id); assert.deepEqual(names(S.datasets), ['first', 'third', 'second']); assert.equal(history.changed(history.find(r.id)), false);
});
test('a WPPF fit made after a Rietveld fit that moved the atoms is not said to differ from the working setup', async () => {
  const a = await fitted(), { RV, S, St, history } = a, ds = S.datasets[0], B = a.ph.key + '.Si1.B', only = name => { for (const n of Object.keys(ds.fit)) ds.fit[n] = n === name; };
  St.setCalculation('rietveld'); only(B); ds.p[B] = .9; await RV.cmd.fit(); const refined = ds.p[B];
  St.setCalculation('wppf'); assert.notEqual(ds.p[B], refined); only('bkg0'); await RV.cmd.fit();
  const r = last(history.list('wppf', 'fit')); assert.equal(r.datasets[0].p[B], refined); assert.equal(history.changed(r), false);
  St.setParam('bkg0', 40, [ds]); assert.equal(history.changed(r), true);
});
test('Set of a run made in other axes gives them to the datasets and methods it does not hold', async () => {
  const a = app(), { c, RV, St, S } = a, K = c.SGConvert, cell = { a: 5.44, b: 7.65, c: 5.36 };
  St.setCalculation('rietveld'); St.setSetting('maxIter', 2);
  St.addPhase(St.makePhase({ name: 'X', sg: St.resolveSG('P n m a'), cell, atoms: [{ label: 'La1', type: 'La', x: .03, y: .25, z: .99 }, { label: 'O1', type: 'O', x: .28, y: .03, z: .72 }] }));
  St.insertDatasets(['one', 'two'].map(name => St.makeDataset({ name, tth: Array.from({ length: 201 }, (_, i) => 15 + i * .4), y: Array(201).fill(100), inst: { bkgN: 1, lambda2: 0, ratio: 0 } })), { estimate: false, selectAll: true });
  const key = S.phases[0].key + '.', ids = S.datasets.map(d => d.id), edges = p => ['a', 'b', 'c'].map(n => +p[key + n].toFixed(3)), at = p => ['x', 'y', 'z'].map(n => +p[key + 'La1.' + n].toFixed(3));
  const fit = async list => { St.selectIds(list); for (const d of S.datasets) for (const n of Object.keys(d.fit)) d.fit[n] = n === 'bkg0'; await RV.cmd.fit(); };
  await fit(ids); S.datasets[1].fit[key + 'c'] = true; St.setCalculation('wppf'); await fit([ids[0]]);
  const run = last(a.history.list('wppf', 'fit'));
  function convert(hall) {
    const live = S.phases[0], sg = St.resolveSG(hall), was = St.cellOf(live, live.v), norm = x => c.normaliseCell(x, sg.system, sg.uniqueAxis), t = K.findTransforms(live.ops, sg.ops, was, { normalise: norm })[0];
    const atoms = live.atoms.map(q => ({ label: q.label, type: q.type, occ: 1, B: .5, x: live.v[key + q.label + '.x'], y: live.v[key + q.label + '.y'], z: live.v[key + q.label + '.z'] }));
    St.convertPhase(live, sg, K.convertStructure(atoms, live.ops, sg.ops, was, t.P, t.p, { tol: .1, cell: norm(t.cell) }), t.P, t.p);
  }
  convert('P b n m'); assert.deepEqual(edges(S.datasets[1].p), [5.36, 5.44, 7.65]); St.setLimit(key + 'c', 7.6, 7.7); S.calculationOptions.rietveld.limits = { [key + 'c']: [7.6, 7.7], bkg0: [0, 500] };
  a.history.restore(run.id); assert.match(a.toasts.map(t => t.message).join('\n'), /X has other axes or another origin in this run than before/);
  for (const method of ['wppf', 'rietveld']) {
    St.setCalculation(method); assert.equal(S.phases[0].sg.symbol.replace(/\s/g, ''), 'Pnma');
    for (const d of S.datasets) { assert.deepEqual(edges(d.p), [5.44, 7.65, 5.36], method + ' of ' + d.name); assert.deepEqual(at(d.p), [.03, .25, .99], method + ' of ' + d.name); }
    assert.equal(S.limits[key + 'c'], undefined);
  }
  assert.deepEqual(plain(S.limits), { bkg0: [0, 500] });
  // without a conversion in between nothing is said, and the other datasets keep their own values
  St.setCalculation('wppf'); S.datasets[1].p[key + 'a'] = 5.5; const said = a.toasts.length; a.history.restore(run.id);
  assert.equal(S.datasets[1].p[key + 'a'], 5.5); assert.doesNotMatch(a.toasts.slice(said).map(t => t.message).join('\n'), /other axes/);
});
test('datasets with linked values are fitted in the order of the links, and one that follows a fitted value loses its results', async () => {
  const a = await fitted('first', 'second', 'third'), { RV, S, St } = a, [one, two, three] = S.datasets, name = a.ph.key + '.a', only = (d, n) => { for (const k of Object.keys(d.fit)) d.fit[k] = k === n; };
  const link = (from, to) => ({ source: { datasetId: from.id, name }, target: { datasetId: to.id, name }, factor: 1, offset: 0 }), run = RV.pool.run, waves = [];
  RV.pool.run = function (jobs) { waves.push(jobs.length); return run.apply(this, arguments); };
  S.parameterLinks = [link(three, two), link(three, one)]; only(one, 'bkg0'); only(two, 'bkg0'); only(three, name); three.p[name] = 4.203; St.selectIds([one.id, two.id, three.id]); await RV.cmd.fit();
  assert.deepEqual(waves.slice(0, 2), [1, 2], 'the source first, then the two that follow it; then the intensities of each'); assert.notEqual(three.p[name], 4.203); assert.equal(two.p[name], three.p[name]); assert.equal(one.p[name], three.p[name]);
  for (const d of [one, two, three]) assert.ok(d.stats && d.stats.ok, d.name); assert.match(last(a.toasts).message, /3 of 3 datasets/); assert.doesNotMatch(last(a.toasts).message, /follow/);
  assert.deepEqual(Array.from(last(a.history.list('wppf', 'fit')).datasets, d => d.name).sort(), ['first', 'second', 'third']);
  three.p[name] = 4.196; St.selectIds([three.id]); await RV.cmd.fit();
  assert.equal(one.p[name], three.p[name]); assert.equal(one.stats, null); assert.equal(two.stats, null); assert.ok(three.stats.ok); assert.match(last(a.toasts).message, /first, second follow a linked value that changed: fit again\.$/);
  // linked in a circle: together, as before
  waves.length = 0; S.parameterLinks = [link(one, two), { source: { datasetId: two.id, name: 'bkg0' }, target: { datasetId: one.id, name: 'bkg0' }, factor: 1, offset: 0 }]; only(one, name); only(two, 'bkg0'); St.selectIds([one.id, two.id]); await RV.cmd.fit(); assert.equal(waves[0], 2);
});
test('History shows sizes in nm, as the panels do', async () => {
  const a = await fitted(), { S, St, RV } = a, name = Object.keys(S.datasets[0].p).find(n => St.isSizeParam(n)); assert.ok(name);
  S.datasets[0].p[name] = .25; St.setLimit(name, .1, .5); await RV.cmd.fit(); const text = a.history.runReport(last(a.history.list('wppf', 'fit')));
  assert.match(text, /size[^\t\n]* \(nm\)\t100\t500/i); assert.match(text, /size[^\t\n]* \(nm\)\t250\t/i); assert.doesNotMatch(text, /Extracted intensities/);
});
test('a Set that is refused changes nothing', async () => {
  const a = await fitted(), { RV, S, St, history } = a, r = last(history.list('wppf', 'fit')), cf = flip(a, .1), live = a.sv.cf;
  St.setCalculation('lebail'); const steps = RV.history.count(), real = St.prepareProject, said = a.toasts.length;
  for (const id of [r.id, cf.id]) {
    let calls = 0; St.prepareProject = doc => { if (++calls === 2) throw new Error('not this one'); return real(doc); };
    try { assert.throws(() => history.restore(id), /not this one/); } finally { St.prepareProject = real; }
    assert.equal(S.calculation, 'lebail'); assert.equal(RV.history.count(), steps, 'a step to undo was left'); assert.equal(a.sv.cf, live);
  }
  assert.equal(a.toasts.length, said, 'the way back is not a message of its own: ' + JSON.stringify(a.toasts.slice(said)));
});
test('every table of the report is a block of its own, as the PDF sets them in columns', async () => {
  const a = await fitted(); a.sv.opts.formula = 'Si';
  // consecutive lines with tabs are one table there (mono in js/rietveld/rv_pdf.js)
  const tables = text => text.split('\n').reduce((out, line) => { if (line.includes('\t')) last(out).push(line.split('\t').length); else out.push([]); return out; }, [[]]).filter(t => t.length);
  search(a, 1); a.sv.opts.z = '2'; a.sv.opts.cf.adaptive = true; const w = start(a, 6); for (let i = 0; i < 6; i++) map(w, .2 + i / 100);
  while (last(w.jobs).type === 'compare-cf-maps') w.answer('cf-comparison', { results: { correlation: .95 } });
  placed(w, [[.1, .2, .3], [.4, .5, .6]]);
  tested(a);
  const texts = { cf: report(a, 'cf'), wy: report(a, 'wy'), sgt: report(a, 'sgt') };
  for (const [kind, text] of Object.entries(texts)) { const t = tables(text); assert.ok(t.length >= 2, kind + ': ' + text); assert.ok(t.every(rows => new Set(rows).size === 1), kind + ' has rows of different lengths in one table: ' + JSON.stringify(t) + '\n' + text); }
  assert.equal(tables(texts.cf).filter(t => t[0] === 7).map(t => t.length).join(), '7,3', texts.cf); assert.match(texts.cf, /\t0\.2000\t1\.000$/m);
});
test('a search whose random starts failed says so, also when it is stopped', async () => {
  const a = await fitted(); a.sv.opts.cf.adaptive = true;
  let w = start(a, 6); for (const why of ['device lost.', 'device lost', 'out of memory']) w.answer('cf-error', { message: why });
  assert.equal(a.S.busy, true); a.solve.stop(); assert.equal(a.sv.cf.error, 'Stopped. All 3 random starts that ended had failed: device lost; out of memory.');
  w = start(a, 6); w.answer('cf-error', { message: 'device lost.' }); a.solve.stop(); assert.equal(a.sv.cf.error, 'Stopped. The random start that ended had failed: device lost.');
  w = start(a, 6); for (let i = 0; i < 6; i++) w.answer('cf-error', { message: 'device lost.' });
  assert.equal(a.S.busy, false); assert.equal(a.sv.cf.error, 'All 6 random starts that ended had failed: device lost.');
});
test('the dataset of a structure result is known without a run in History, and for a run without a result', async () => {
  const a = await fitted('first', 'second'), { St, S, solve, history } = a, of = k => solve.sourceDataset(k)?.name;
  assert.equal(solve.sourceDataset('cf'), null); choose(a, 1); const r = flip(a, .1); assert.equal(of('cf'), 'second');
  await history.remove(r.id); assert.equal(solve.sourceRun('cf'), null); assert.equal(of('cf'), 'second');
  start(a, 2); solve.stop(); assert.ok(a.sv.cf.error); assert.equal(of('cf'), 'second');
  a.use(0); tested(a); assert.equal(of('sgt'), 'first'); assert.equal(solve.sourceDataset('fo'), null);
  St.removeDatasets([S.datasets[1].id]); assert.equal(solve.sourceDataset('cf'), null);
});
test('the space-group test of a deleted phase is not shown, and comes back with its phase', async () => {
  const a = await fitted(), { RV, St, S, solve, history } = a, key = a.ph.key, fit = last(history.list('wppf', 'fit')), text = b => report(b, 'sgt');
  tested(a); const before = text(a); assert.match(before, /### Space-group test .*\nintensities\tof Synthetic /);
  RV.project.markSaved(); RV.history.take('delete the phase'); St.removePhase(key); assert.doesNotMatch(text(a), /Space-group test/); assert.equal(solve.sourceDataset('sgt'), null);
  // it is not the test of a phase made after it
  St.addPhase(St.makePhase({ name: 'Synthetic', sg: St.resolveSG(1), cell: { a: 5, b: 6, c: 7, alpha: 90, beta: 95, gamma: 90 }, atoms: [] })); assert.notEqual(S.phases[0].key, key); assert.doesNotMatch(text(a), /Space-group test/);
  const file = await RV.project.pack(); RV.history.undo(); assert.equal(text(a), before); assert.equal(solve.sourceDataset('sgt').name, 'pattern'); assert.equal(unsaved(a), false);
  // Set in History brings the phase back too, also in the project saved without it
  const b = app(); await open(b, file); assert.doesNotMatch(text(b), /Space-group test/); b.history.restore(fit.id); assert.ok(b.St.phaseByKey(key)); assert.equal(text(b), before);
});
test('a report does not name the intensities of a deleted phase or dataset', async () => {
  const a = await fitted('first', 'second'), { RV, St, S } = a, before = report(a); assert.match(before, /^## Structure solution\nintensities\t\d+ WPPF intensities of Synthetic .* in first,/);
  RV.history.take('delete the phase'); St.removePhase(a.ph.key); assert.equal(report(a), ''); RV.history.undo(); a.use(0); assert.equal(report(a), before);
  St.removeDatasets([S.datasets[0].id]); assert.equal(report(a), '');
});
test('the density map is saved when it is asked for, as 32-bit numbers in an entry of its own', async () => {
  const a = await fitted(), b = app(), wave = k => n => Float32Array.from({ length: n }, (_, i) => Math.sin(i * k)), same = (x, y) => assert.ok(Buffer.from(x.buffer).equals(Buffer.from(y.buffer)), 'the map is another one');
  const packed = async density => { const file = await a.RV.project.pack({ density }), zip = await a.c.JSZip.loadAsync(file); return { file, json: (await zip.file('project.json').async('string')).length, maps: Object.values(zip.files).filter(f => !f.dir && /^density\//.test(f.name)).map(f => f._data.uncompressedSize) }; };
  let w = start(a); map(w, .1, wave(.1)); placed(w, undefined, wave(.2)); const N = a.sv.cf.best.gridSize, without = await packed(false);
  assert.deepEqual(without.maps, []); await open(b, without.file); assert.equal(b.solve.cfDensityData(), null); assert.equal(b.sv.cf.sites.length, 1);
  // the one that is shown: on the origin of the space group
  const saved = await packed(true); assert.deepEqual(saved.maps, [4 * N ** 3]); assert.ok(saved.json < without.json + 200, 'the map is in project.json too');
  await open(b, saved.file); let shown = b.solve.cfDensityData(); assert.equal(shown.aligned, true); assert.equal(shown.gridSize, N); same(shown.map, wave(.2)(N ** 3)); assert.equal(b.sv.cf.best.map, undefined); assert.equal(unsaved(b), false);
  // or as the search left it, when no sites were found; it goes on from project to project
  w = start(a); map(w, .2, wave(.3)); a.solve.stop(); assert.equal(a.sv.cf.structure, null); await open(b, (await packed(true)).file);
  const c = app(); await open(c, await b.RV.project.pack({ density: true })); shown = c.solve.cfDensityData(); assert.equal(shown.aligned, false); same(shown.map, wave(.3)(N ** 3));
});
test('lower History limits leave the run of the live solution, also after an undo and in an opened project', async () => {
  const a = await fitted(), { RV, St, S, solve, history } = a, runs = (b, kind) => Array.from(b.history.list('wppf', kind), r => r.id), limits = (count, MB) => { St.setSetting('historyCount', count); St.setSetting('historyMB', MB); };
  const [A, B, C, D] = [.1, .2, .3, .4].map(R => flip(a, R).id);
  history.restore(B); limits(1, 100); assert.deepEqual(runs(a, 'cf'), [B, D], 'the live solution and the last run stay'); assert.equal(solve.sourceRun('cf').id, B);
  const b = app(); await open(b, await RV.project.pack()); assert.deepEqual(runs(b, 'cf'), [B, D]); assert.equal(b.solve.sourceRun('cf').id, B);
  // in size too
  limits(20, 100); const E = flip(a, .5).id; assert.deepEqual(runs(a, 'cf'), [B, D, E]); history.restore(D); for (const id of [B, D, E]) history.find(id).bytes = 400000; limits(20, 1); assert.deepEqual(runs(a, 'cf'), [D, E]);
  // the undo of Set brings back the run that is live then, and the limits apply to the others
  limits(20, 100); const F = flip(a, .6).id; history.restore(E); history.restore(D); limits(1, 100); assert.deepEqual(runs(a, 'cf'), [D, F]);
  RV.history.undo(); assert.equal(solve.sourceRun('cf')?.id, E); assert.deepEqual(runs(a, 'cf'), [E, F]);
  // Reset settings brings back limits too
  limits(20, 1000); const G = flip(a, .7).id; history.restore(E); for (const id of [E, F, G]) history.find(id).bytes = 60e6; St.setSetting('historyMB', 900); assert.deepEqual(runs(a, 'cf'), [E, F, G]); St.resetSettings(); assert.deepEqual(runs(a, 'cf'), [E, G]);
});
test('a project with an extraction of no determined intensity is opened again', async () => {
  const a = await fitted(), b = app(), I = a.sv.ints;
  I.pre = { n: 0, available: 0, s2: 1, Q: new Float64Array(0), index: new Int32Array(0) }; flip(a, .1);
  await open(b, await a.RV.project.pack()); assert.equal(b.sv.cf.I.pre.n, 0); assert.equal(b.sv.cf.I.pre.Q.length, 0);
});
test('a run or a solution with a value of another type is refused when its project is read', async () => {
  const a = await fitted(), { solve, history } = a; a.sv.opts.formula = 'Si'; flip(a, .1); a.use(0); search(a, 1);
  const saved = plain(history.exportData(false)), at = Object.fromEntries(saved.records.map((r, i) => [r.kind, i]));
  history.validate(plain(saved)); solve.checkArchive(plain(solve.archive()));
  const wrong = {
    cf: [v => { v.Z = '2'; }, v => { v.sites[0].x = '0.1'; }, v => { v.sites[0].z = null; }, v => { v.I.stamp = {}; }, v => { v.I.dsName = 5; }, v => { v.I.cell.a = '4'; }, v => { delete v.I.cell.gamma; }, v => { v.unplaced = [{}]; }, v => { v.err = {}; }, v => { v.formula = ['Si']; }],
    wy: [v => { v.sols[0].z = '4'; }, v => { v.sols[0].sites[0].y = 'a'; }, v => { v.log = [{}]; }, v => { v.formula = {}; }]
  };
  for (const kind of ['cf', 'wy']) for (const change of wrong[kind]) {
    const doc = plain(saved); change(doc.records[at[kind]].solution); assert.throws(() => history.validate(doc), /Invalid calculation checkpoint run-\d+/, kind + ' in History: ' + change);
    const value = plain(solve.archive()); change(value[kind]); assert.throws(() => solve.checkArchive(value), /cannot be read/, kind + ' on screen: ' + change);
  }
  for (const change of [r => { r.options.disabledPhases = [1]; }, r => { r.options.parameterLinks = [{}]; }, r => { r.options.limits = { bkg0: 5 }; }, r => { r.options.refinement.algorithm = 'x'; }]) {
    const doc = plain(saved); change(doc.records[at.fit]); assert.throws(() => history.validate(doc), /Invalid calculation checkpoint/, String(change));
  }
  let doc = plain(saved); doc.records[at.cf].method = 'rietveld'; assert.throws(() => history.validate(doc), /Invalid calculation checkpoint/);
  for (const key of ['constructor', 'model-x']) { doc = plain(saved); doc.models[key] = doc.models[doc.records[0].model]; doc.records[0].model = key; assert.throws(() => history.validate(doc), /Invalid calculation history/, key); }
  // the current fit of a method is a fit of that method, or none
  doc = plain(saved); doc.active = { wppf: { id: doc.records[at.cf].id }, lebail: { id: doc.records[at.fit].id }, other: { id: doc.records[at.fit].id } }; assert.deepEqual(plain(history.validate(doc).active), {});
  doc = plain(saved); doc.active = { wppf: { id: doc.records[at.fit].id, datasetId: 99 } }; assert.deepEqual(plain(history.validate(doc).active), { wppf: { id: doc.records[at.fit].id } });
});
test('what a stop did to a Wyckoff search is read from its result', () => {
  const { solve } = app(), of = results => ({ status: solve.wyStatus({ results }), summary: solve.wyStopSummary({ results }), note: solve.stopNote({ z: 2, stopped: results.stopped && results.zStopped?.cut.includes(2) }, { results }) });
  assert.deepEqual(of({ stopped: false, zStopped: { skipped: [], cut: [] } }), { status: '', summary: '', note: '' });
  assert.deepEqual(of({ stopped: true, zStopped: { skipped: [6], cut: [4] } }), { status: 'Stopped', summary: 'yes (not searched: Z = 6; cut short: Z = 4)', note: 'Stopped: the search for this Z ran to its end; not searched: Z = 6; cut short: Z = 4.' });
  assert.match(of({ stopped: true, zStopped: { skipped: [], cut: [2] } }).note, /^Stopped early: the search for this Z did not run to its end/);
  assert.deepEqual(of({ stopped: false, salvaged: 'The Wyckoff worker crashed: x' }), { status: 'Kept after failure', summary: '', note: 'The Wyckoff worker crashed: x. Kept the best structure received before the search ended. The choice is provisional.' });
  assert.equal(of({ stopped: true, salvaged: 'Stopped before the search returned its final result.' }).summary, 'yes');
});
