// js/cif_structure.js: the tolerant parts of CIF numbers, '?' handling, the cell report and the block contract.
const assert = require('node:assert/strict');
const test = require('node:test');
const CifStructure = require('../js/cif_structure.js');

test('e.s.d.s, exponents and fractions are read; ? and . are not numbers', () => {
  assert.equal(CifStructure.number('0.1234(5)'), 0.1234);
  assert.equal(CifStructure.number('1.2(3)e-2'), 0.012);
  assert.equal(CifStructure.number('1.23(4)(5)'), 1.23);
  assert.equal(CifStructure.number('-0.5(2)'), -0.5);
  assert.equal(CifStructure.number('1/2'), 0.5);
  assert.equal(CifStructure.number('-1/3'), -1 / 3);
  for (const text of ['?', '.', '', 'abc', null, undefined]) assert.ok(Number.isNaN(CifStructure.number(text)), String(text));
  assert.equal(CifStructure.text('?'), '');
  assert.equal(CifStructure.text('.'), '');
  assert.equal(CifStructure.text(' O1 '), 'O1');
});

test('an unknown type or label is empty, and a site whose coordinates are unreadable is counted', () => {
  const r = CifStructure.parse(['data_x',
    '_cell_length_a 5', '_cell_length_b 5', '_cell_length_c 5',
    'loop_', '_atom_site_label', '_atom_site_type_symbol', '_atom_site_fract_x', '_atom_site_fract_y', '_atom_site_fract_z',
    'O1 ? 0.1 0.2 0.3', '. O 0.4 0.5 0.6', 'C1 C ? 0.2 0.3'].join('\n'));
  assert.equal(r.atoms.length, 2);
  assert.equal(r.atoms[0].siteLabel, 'O1');
  assert.equal(r.atoms[0].type, '', 'an unknown type lets the caller derive it from the label');
  assert.equal(r.atoms[1].siteLabel, '');
  assert.equal(r.atoms[1].type, 'O');
  assert.equal(r.atomsSkipped, 1, 'the row without a readable x is counted, not dropped in silence');
});

test('the cell reports every value the file did not give', () => {
  const full = CifStructure.parse('data_x\n_cell_length_a 5\n_cell_length_b 6\n_cell_length_c 7\n_cell_angle_alpha 90\n_cell_angle_beta 100\n_cell_angle_gamma 90\n');
  assert.deepEqual(full.cellMissing, []);
  assert.equal(full.cell.beta, 100);
  const partial = CifStructure.parse('data_x\n_cell_length_a 5\n_cell_length_b 6\n');
  assert.deepEqual(partial.cellMissing, ['c', 'alpha', 'beta', 'gamma']);
  const none = CifStructure.parse('data_x\n_space_group_IT_number 1\n');
  assert.equal(none.cell, null);
  assert.deepEqual(none.cellMissing, []);
});

test('one data block per call, and the block count is reported', () => {
  const r = CifStructure.parse('data_a\n_cell_length_a 5\ndata_b\n_cell_length_b 6\n');
  assert.equal(r.blocks, 2);
  assert.equal(r.blockName, 'a');
  assert.equal(r.cell.a, 5);
  assert.ok(Number.isNaN(r.cell.b), 'the second block is not merged in');
});

// ---------------------------------------------------------------- the space group of a file, through the app
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function app() {
  const root = path.resolve(__dirname, '..'), read = f => fs.readFileSync(path.join(root, f), 'utf8'), storage = new Map();
  const context = vm.createContext({ console: { log() {}, warn() {}, error() {} }, TextDecoder, TextEncoder, performance, setTimeout, clearTimeout, setImmediate, clearImmediate,
    navigator: { hardwareConcurrency: 2 }, localStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    RV: { version: 'test', bus: { emit() {}, on() {} }, ui: { readBuffer: f => f.arrayBuffer(), toast() {}, log() {}, logLoad() {}, progress() {}, confirm: async () => true,
      fmt: String, withEsd: (v, e) => v + ' +/- ' + e, esc: String, stamp: () => 'x', fileStamp: () => 'x' } } });
  context.window = context;
  for (const f of ['constants', 'crystal', 'profile', 'scatterers', 'wppf_linear', 'atomic_constraints', 'wyckoff_limits', 'distance_rules', 'atom_restraints', 'molecule_rules', 'rietveld_core',
    'cif_reader', 'data_io', 'parsers', 'cif_structure', 'sg_convert', 'sg_subgroups']) vm.runInContext(read('js/' + f + '.js'), context, { filename: f + '.js' });
  context.SG_DATABASE = JSON.parse(read('sg/all.json'));
  for (const f of ['js/sg_engine.js', 'js/rietveld/rv_state.js', 'js/rietveld/rv_commands.js']) vm.runInContext(read(f), context, { filename: f });
  context.RV.state.S.sgReady = true;
  return context;
}
const structureCif = (sg, number, cell, sites) => ['data_x', '_cell_length_a ' + cell[0], '_cell_length_b ' + cell[1], '_cell_length_c ' + cell[2],
  '_cell_angle_alpha ' + cell[3], '_cell_angle_beta ' + cell[4], '_cell_angle_gamma ' + cell[5], "_symmetry_space_group_name_H-M '" + sg + "'",
  number ? '_symmetry_Int_Tables_number ' + number : '', 'loop_', '_atom_site_label', '_atom_site_type_symbol', '_atom_site_fract_x', '_atom_site_fract_y', '_atom_site_fract_z'].concat(sites).join('\n') + '\n';

test('short monoclinic symbols (GSAS-II, FullProf) name the b-unique, first-cell-choice setting', () => {
  const ctx = app(), St = ctx.RV.state, cell = { a: 7.1, b: 8.2, c: 9.3, alpha: 90, beta: 105.2, gamma: 90 };
  for (const [symbol, number, want] of [['P 21/c', 14, 'P121/c1'], ['P 21/n', 14, 'P121/n1'], ['C 2/c', 15, 'C12/c1'], ['C 2/m', 12, 'C12/m1'],
    ['C c', 9, 'C1c1'], ['C 2', 5, 'C121'], ['P 2/c', 13, 'P12/c1'], ['P c', 7, 'P1c1'], ['P 21/c', null, 'P121/c1']]) {
    const sg = St.resolveFileSG({ symbol, hall: null, number }, cell);
    assert.equal(sg.symbol, want, symbol);
    assert.equal(sg.how, 'exact', symbol);
  }
  // c unique: the short symbol follows the oblique angle of the cell
  const cUnique = { a: 7, b: 8, c: 9, alpha: 90, beta: 90, gamma: 110 };
  assert.equal(St.resolveFileSG({ symbol: 'P 21/a', number: 14 }, cUnique).symbol, 'P1121/a');
  // P1121 (1 1 21) and P1211 (1 21 1) are both read as P21, so the cell picks the c-unique one, exactly
  for (const [symbol, number, want] of [['P 21', 4, 'P1121'], ['P 2', 3, 'P112'], ['P m', 6, 'P11m']]) {
    const sg = St.resolveFileSG({ symbol, number }, cUnique);
    assert.equal(sg.symbol, want, symbol + ', c unique');
    assert.equal(sg.how, 'exact', symbol + ', c unique');
  }
  // a symbol with no setting on the oblique axis (a c glide, c unique): the cell's axis still decides, approximately
  const glide = St.resolveFileSG({ symbol: 'P 21/c', number: 14 }, cUnique);
  assert.equal(glide.symbol, 'P1121/a');
  assert.equal(glide.how, 'approximate');
  // full and Hall symbols as before
  assert.equal(St.resolveFileSG({ symbol: 'P 1 21/n 1', number: 14 }, cell).symbol, 'P121/n1');
  assert.equal(St.resolveFileSG({ symbol: 'P 21/c', hall: '-P 2yab', number: 14 }, cell).symbol, 'P121/a1');
  // a number alone is the standard setting of International Tables
  for (let n = 1; n <= 230; n++) {
    const std = ctx.SG_DATABASE.space_groups[n].standard_symbol.replace(/\s+/g, '').toUpperCase();
    assert.equal(ctx.SG_ENGINE.resolve(n).symbol.replace(/\s+/g, '').toUpperCase(), std, 'group ' + n);
  }
  const ph = ctx.RV.cmd.phaseFromCif(structureCif('P 21/c', 14, [7.1, 8.2, 9.3, 90, 105.2, 90], ['O1 O 0.1 0.2 0.3']), 'a.cif');
  assert.equal(ph.ph.sg.hall, '-P 2ybc');
});

test('a structure on rhombohedral axes is carried to the hexagonal setting; a contradictory one is refused', () => {
  const ctx = app(), sites = ['Bi1 Bi 0.4 0.4 0.4', 'Te1 Te 0 0 0', 'Te2 Te 0.21 0.21 0.21'], rh = [10.47, 10.47, 10.47, 24.17, 24.17, 24.17];
  for (const [symbol, number] of [['R -3 m :R', 166], ['R -3 m R', null], ['R -3 m', 166]]) {
    const got = ctx.RV.cmd.phaseFromCif(structureCif(symbol, number, rh, sites), 'bi2te3.cif'), ph = got.ph, v = ph.v, k = ph.key + '.';
    const r = Math.PI / 180, a = 10.47 * Math.sqrt(2 - 2 * Math.cos(24.17 * r)), c = 10.47 * Math.sqrt(3 + 6 * Math.cos(24.17 * r));
    assert.equal(ph.sg.symbol, 'R-3m:H', symbol);
    assert.ok(Math.abs(v[k + 'a'] - a) < 1e-9 && Math.abs(v[k + 'c'] - c) < 1e-9, symbol + ': hexagonal a, c');
    assert.deepEqual(Array.from(ph.atoms, at => at.site.wyck + at.site.mult), ['6c6', '3a3', '6c6'], symbol);
    assert.deepEqual(['x', 'y', 'z'].map(q => +v[k + 'Bi1.' + q].toFixed(9)), [0, 0, 0.4]);
    assert.match(got.note, /hexagonal setting/);
  }
  assert.throws(() => ctx.RV.cmd.phaseFromCif(structureCif('R -3 m :R', 166, [4.38, 4.38, 30.5, 90, 90, 120], sites), 'bad.cif'), /rhombohedral axes, but the cell is not rhombohedral/);
  const hex = ctx.RV.cmd.phaseFromCif(structureCif('R -3 m H', 166, [4.38, 4.38, 30.5, 90, 90, 120], ['Bi1 Bi 0 0 0.4']), 'hex.cif');
  assert.equal(hex.note, '');
  assert.equal(hex.ph.atoms[0].site.mult, 6);
});
test('Atoms from CIF converts sites on rhombohedral axes even when the file gives no cell', () => {
  const ctx = app(), St = ctx.RV.state;
  const ph = ctx.RV.cmd.phaseFromCif(structureCif('R -3 m H', 166, [4.38, 4.38, 30.5, 90, 90, 120], ['Bi1 Bi 0 0 0.4']), 'hex.cif').ph;
  St.addPhase(ph);
  const text = ['data_x', "_symmetry_space_group_name_H-M 'R -3 m :R'", '_symmetry_Int_Tables_number 166', 'loop_', '_atom_site_label', '_atom_site_type_symbol',
    '_atom_site_fract_x', '_atom_site_fract_y', '_atom_site_fract_z', 'Bi1 Bi 0.4 0.4 0.4'].join('\n') + '\n';
  assert.equal(ctx.CifStructure.parse(text).cell, null, 'the file has no cell');
  const r = ctx.RV.cmd.atomsFromCifText(ph, text, 'replace'), k = ph.key + '.Bi1.';
  assert.deepEqual(['x', 'y', 'z'].map(q => +ph.v[k + q].toFixed(9)), [0, 0, 0.4], 'rhombohedral (0.4, 0.4, 0.4) is hexagonal (0, 0, 0.4)');
  assert.ok(r.notes.some(n => /hexagonal setting/.test(n)), r.notes.join(' | '));
});

test('a GSAS BANK line without a type is STD (10I8), not ESD', () => {
  const ctx = app(), counts = Array.from({ length: 20 }, (_, i) => 100 + i), row = a => a.map(v => String(v).padStart(8)).join('');
  const text = ['Test pattern', 'BANK 1 20 2 CONST 1000.00 2.00 0 0', row(counts.slice(0, 10)), row(counts.slice(10))].join('\r\n');
  const r = vm.runInContext('detectAndParseFile', ctx)('x.gsa', text);
  assert.equal(r.tth.length, 20);
  assert.deepEqual(Array.from(r.intensity), counts);
  assert.ok(Math.abs(r.tth[19] - 10.38) < 1e-9);
  assert.deepEqual(Array.from(r.warnings || []), []);
  const esd = vm.runInContext('detectAndParseFile', ctx)('y.gsa', ['Test', 'BANK 1 4 1 CONST 1000.00 2.00 0 0 ESD', row([100, 10, 101, 10, 102, 10, 103, 10])].join('\n'));
  assert.deepEqual(Array.from(esd.intensity), [100, 101, 102, 103]);
});
