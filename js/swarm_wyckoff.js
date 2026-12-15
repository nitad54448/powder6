// Updated for Powder 5 version 180, 16 October 2026.
const SHARKO_SWARM_WYCKOFF_VERSION = '1.1.1';

/* ------------------------------------------------------------------
   swarm_wyckoff.js - the whole Wyckoff-constrained structure search.

   wyckoff_worker.js calls runWyckoffSearch() once and gets ranked structures back.
   Everything between - normalising the observations, fixing the temperature
   factor, enumerating Wyckoff assignments, running the swarm and scoring the
   result - lives here rather than in the page.

   Requires, already loaded: symmetry_utils.js, wyckoff_assign.js,
   observations.js, scatterers.js.

   THE SHAPE OF THE SEARCH

   Each particle carries an ASSIGNMENT - a choice of Wyckoff position for every
   independent site - so the cell contents are the requested composition by
   construction and cannot drift. Assignments are searched simultaneously in
   one dispatch, as independent sub-swarms: particles on different assignments
   must never attract each other, or the swarm tears itself between
   incompatible structures.

   Fitness runs in two phases. Phase 1 is the Patterson vector sum already in
   the retired swarm_multi.wgsl, which is smooth and gets particles into the right
   neighbourhood cheaply. Phase 2 is the multiplicity-weighted correlation of
   |F|^2, which IS the Patterson map correlation by Parseval and is what
   actually decides between near-solutions. Measured on real PbSO4 data the
   correct structure scores 0.96 against 0.30 for random ones - a 5.9 sigma
   separation over 200 trials.

   Assignments are raced rather than each given a full budget: most are
   visibly hopeless within a few tens of generations.
   ------------------------------------------------------------------ */

const SW_WG = 64;

// Bytes per particle in bufState / mcmcState. Was 8 float/u32 slots (32
// bytes): fit, cc, pen, stepSize, temp, seed, accepted, pad. Now 12 (48
// bytes): the same eight plus bestFit, bestCC, bestPen, bestPad - the
// per-particle best-ever cache that lets the CPU batch several generations
// of dispatches between readbacks without losing a chain's best discovery
// to a later, worse Metropolis accept. Must match ParticleState in
// swarm_reflection.wgsl exactly.
const SW_STATE_STRIDE = 48;

/* ------------------------------------------------------------------
   Search tunables, in one place.

   These were scattered through the file as `?? 0.002`, `|| 512`, `?? 24` and
   bare locals inside the update loop, which made "what does this default to"
   a question you answered by reading the whole file. Every one is still
   overridable per run through the options object; this is only where the
   fallback lives.
   ------------------------------------------------------------------ */
// TWO THRESHOLDS, because one was doing two jobs badly.
//
// Below WITHHOLD, the model has fewer effective observations than free
// parameters: it reproduces them exactly whatever the structure, the score is
// 1 by construction and the ordering between candidates is arithmetic noise.
// That is a statement about algebra, not about data quality, and it is the
// only case where refusing to rank is certainly right.
//
// Between WITHHOLD and CAUTION the data is thin but can still be informative.
// A single threshold of 3 was withholding the ranking on a correct ab initio
// PbSO4 solution at 1.83 -- Pb and S within 0.001 of the published
// coordinates, S-O at 1.514 A, every bond valence plausible, wR(F^2) 27%. A
// guard that suppresses that answer costs more than the false confidence it
// prevents, so this band now warns and ranks instead of withholding.
const WY_WITHHOLD_OBS_PER_PARAM = 1.0;
const WY_MIN_OBS_PER_PARAM = 3;

const SW_DEFAULTS = Object.freeze({
    // --- Observations ---
    overlapTol: 0.002,      // fractional d spacing within which powder lines are one observation

    // --- Wyckoff enumeration ---
    maxSitesPerElement: 4,  // raised automatically when the composition demands more
    maxRepeatPerPosition: 4,

    // --- Swarm size (js/wyckoff_limits.js) ---
    numParticles: WY_LIMITS.defaults.particles,
    generations: WY_LIMITS.defaults.iterations,
    minParticlesPerAssignment: 24,

    // --- Resolution ramp ---
    rampStart: 0.25,        // fraction of the groups active at generation 0
    rampFull: 0.6,          // fraction of the run by which all groups are active

    // --- Penalties, in fitness units ---
    penClash: 0.05,         // per clashing pair

    // Ranking is withheld below WY_WITHHOLD_OBS_PER_PARAM (1 observation per
    // free parameter); below WY_MIN_OBS_PER_PARAM (3) it carries a caution.
    // Per Angstrom of unmet distance constraint. Raised from 0.02, which was
    // set when the only upper-bound rule was a loose "some O within 1.65 A"
    // nearest-neighbour test. As the restoring force of a coordination
    // constraint it was far too weak to argue with the correlation: it held
    // PbSO4's sulfate at 2.00 A against a window ending at 1.90 for an entire
    // run. The ramp keeps it gentle early - 0.2 x this at generation 0 - so
    // exploration is not what pays for it.
    penBond: 0.10,
    penCoord: 0.03,         // per neighbour missing from, or surplus to, a coordination number
    // The penalty ramp. Everything above is multiplied by a factor sweeping
    // from penRampStart to penRampEnd over the run: soft early, so the swarm
    // has a gradient out of the clashes every random start produces; decisive
    // late, so no impossible structure survives on correlation alone.
    penRampStart: 0.2,
    penRampEnd: 4.0,

    // --- Polyhedron moves ---
    // The share of proposals that move a coordination shell as a unit (translate the centre with its partners,
    // rotate the partners, or snap them to one distance and the ideal shape): see polyPropose() in
    // swarm_reflection.wgsl. Used only when a distance rule has a count; 0 (the default) turns the moves off, which
    // is the search of single sites only. The form sets it (Polyhedron moves, %).
    polyProb: 0,

    // --- Metropolis update ---
    // Replaced particle swarm. PSO's social term pulls every particle of an
    // assignment toward that assignment's best, so the population collapses
    // onto whichever basin was found first and the restarts exist to undo it.
    // On PbSO4 that showed as a run-to-run coin flip between structures with
    // Pb-O at 1.01 A and the true one - the correct answer scores BEST on both
    // a good fitness and a good R when it is found, so the objective was never
    // the sampling was. Independent chains cannot collapse: each one keeps its
    // own state and its own step size, and nothing shares a direction.
    // Replica-exchange ladder, in correlation units. Temperatures are FIXED,
    // not annealed: a single cooling chain that anneals into a wrong basin has
    // no way back out, which is exactly what the PbSO4 logs showed - converged,
    // at the bottom of its basin, 0.016 in fitness below a structure known to exist.
    // A ladder keeps hot replicas roaming for the whole run and swaps their
    // discoveries downward.
    tempHot: 0.05,          // top rung: moves freely, refines nothing
    tempCold: 5e-4,         // bottom rung: refines, barely explores
    rungs: 8,               // geometric between the two
    swapEvery: 10,          // generations between exchange sweeps
    stepInit: 0.08,         // proposal width, fractional coordinates
    stepMin: 2e-4,
    stepMax: 0.5,
    targetAccept: 0.3,      // Robbins-Monro target for the per-chain step size
    stepAdapt: 0.08,        // how hard the step size chases that target
    // The resolution ramp is held constant over a block of generations so a
    // proposal and the state it is tested against share one objective. More
    // steps means a smoother ramp and more re-measurements of the current
    // state: one extra dispatch each.
    rampSteps: 24,

    // --- Final quench ---
    // A greedy descent from each assignment's best, after the restarts. See
    // quench() for why the search cannot produce this itself.
    // Path length, not breadth. A greedy descent walks DOWN a valley one move
    // at a time, so 23 chains of 150 steps and 1 chain of 3450 are not the same
    // purchase: measured on the real PbSO4 data from a rank-1 structure at
    // R 11.9%, 23x150 reached 10.5%, 23x600 reached 10.0%, and 1x10000 reached
    // 9.9% on a third of the evaluations. Chains only help by trying different
    // directions from the same point; they cannot walk further for you.
    quenchSteps: 600,
    quenchStep0: 0.02,      // starting move size, fractional coordinates
    quenchStep1: 5e-5,      // and where it ends: well under the coordinate precision reported

    // --- Reporting ---
    topN: 20
});

/**
 * Largest symmetry-expanded atom count the device's workgroup memory allows.
 *
 * The reflection kernel keeps six arrays per generated atom (x, y, z, type, the
 * centring flag and the reduction scratch), so 24 bytes per atom is the honest
 * figure. The 0.85 factor leaves room for the compiler's
 * own workgroup allocations, which are not visible from here.
 */
function swMaxGenAtoms(device, floor = 128) {
    try {
        const BYTES_PER_ATOM = 24, REDUCTION_BYTES = SW_WG * 4 * 6;   // x, y, z, type, centring flag, reduction scratch
        const budget = device?.limits?.maxComputeWorkgroupStorageSize || 16384;
        const cap = Math.floor((budget * 0.85 - REDUCTION_BYTES) / BYTES_PER_ATOM);
        return Math.max(floor, Math.min(4096, cap));
    } catch (e) {
        return floor;
    }
}

/**
 * The rule and neighbour-slot capacities the kernel is compiled with for one
 * run: the base sizes of js/wyckoff_limits.js, or what the run's restraints
 * need when that is more. Refused above the maxima, which buildRestraintTables
 * enforces first.
 */
function swRestraintCapacity(restraints) {
    const L = WY_LIMITS, rules = (restraints && restraints.nRules) || 0, slots = (restraints && restraints.slotsNeeded) || 0;
    if (rules > L.maxRules || slots > L.maxCoordSlots) {
        throw new Error(`${rules} rules and ${slots} neighbour slots exceed the kernel maxima ` +
                        `(${L.maxRules} rules, ${L.maxCoordSlots} slots).`);
    }
    const capSlots = Math.max(L.baseCoordSlots, slots);
    // shaped shells keep a vector per slot; a run without shapes keeps none
    return { rules: Math.max(L.baseRules, rules), slots: capSlots, geomSlots: restraints && restraints.geometry ? capSlots : 1 };
}

function swInject(src, maxGen, minImageShell = 0, groupStride = 3, countShell = 1, capacity = null, adaptationSettings = SW_DEFAULTS) {
    const d = adaptationSettings;
    if (![d.stepMin, d.stepMax, d.stepInit, d.targetAccept, d.stepAdapt].every(Number.isFinite) ||
        d.stepMin <= 0 || d.stepMax < d.stepMin || d.stepInit < d.stepMin || d.stepInit > d.stepMax ||
        d.targetAccept <= 0 || d.targetAccept >= 1 || d.stepAdapt <= 0) {
        throw new Error('Invalid Wyckoff step adaptation settings.');
    }
    const adaptation = { STEP_MIN: d.stepMin, STEP_MAX: d.stepMax,
        STEP_UP: Math.exp(d.stepAdapt * (1 - d.targetAccept)),
        STEP_DOWN: Math.exp(-d.stepAdapt * d.targetAccept) };
    for (const [name, value] of Object.entries(adaptation)) {
        if (!Number.isFinite(Math.fround(value)) || Math.fround(value) <= 0) throw new Error('Wyckoff adaptation exceeds GPU float limits.');
        const marker = `//__${name}__`;
        if (!src.includes(marker)) throw new Error(`${name} marker not found in the kernel source. Reload without the cache.`);
        src = src.replace(marker, `const ${name}: f32 = ${value.toExponential(9)};`);
    }
    let out = src.replace(
        /const\s+MAX_GEN_ATOMS\s*:\s*u32\s*=\s*\d+u\s*;\s*\/\/__MAX_GEN_ATOMS__/,
        `const MAX_GEN_ATOMS: u32 = ${maxGen}u; //__injected__`);
    if (out === src) throw new Error('MAX_GEN_ATOMS marker not found in the kernel source.');

    const before = out;
    out = out.replace(
        /const\s+MIN_IMAGE_SHELL\s*:\s*i32\s*=\s*-?\d+\s*;\s*\/\/__MIN_IMAGE_SHELL__/,
        `const MIN_IMAGE_SHELL: i32 = ${minImageShell}; //__injected__`);
    if (out === before) throw new Error('MIN_IMAGE_SHELL marker not found in the kernel source.');

    // COUNT_SHELL governs how many lattice translations the COORDINATION
    // COUNTING walks, which is a different question from MIN_IMAGE_SHELL's
    // "is the nearest-image distance trustworthy in this basis". Counting needs
    // the neighbouring cells whatever the basis, because two translates of one
    // atom can both be genuine neighbours; 1 matches expandForContacts() in
    // contacts.js, which is the reference these numbers have to agree with.
    const beforeCount = out;
    out = out.replace(
        /const\s+COUNT_SHELL\s*:\s*i32\s*=\s*-?\d+\s*;\s*\/\/__COUNT_SHELL__/,
        `const COUNT_SHELL: i32 = ${countShell}; //__injected__`);
    if (out === beforeCount) throw new Error('COUNT_SHELL marker not found in the kernel source.');

    // GROUP_STRIDE IS NOT OPTIONAL, AND A MISSING MARKER IS AN ERROR.
    //
    // This used to fall through silently, on the grounds that "the density
    // kernel legitimately has none". swarm_density.wgsl is deleted, so the
    // only kernel this function is ever handed is the reflection one -- and
    // that one cannot run without the substitution. swPackReflections packs
    // groupMeta at a stride of FOUR (start, count, Iobs, 1/sigma^2), while the
    // file on disk ships with `3u` so it reads as the unweighted form. The
    // injection is therefore load-bearing on every single run.
    //
    // Failing quietly here is the worst available outcome: the kernel would
    // walk the group table at stride 3 over data written at stride 4, so every
    // group's start, count and Iobs would come from the wrong offsets and the
    // weight branch would fold away to 1.0. Nothing would throw. The run would
    // finish and report a correlation computed against shifted garbage.
    const beforeStride = out;
    out = out.replace(
        /const\s+GROUP_STRIDE\s*:\s*u32\s*=\s*\d+u\s*;\s*\/\/__GROUP_STRIDE__/,
        `const GROUP_STRIDE: u32 = ${groupStride}u; //__injected__`);
    if (out === beforeStride) throw new Error('GROUP_STRIDE marker not found in the kernel source.');

    // Missing markers mean a kernel older than the host: it would clamp the
    // rules to its own fixed count and drop the rest without a word.
    const cap = capacity || swRestraintCapacity(null);
    const beforeRules = out;
    out = out.replace(
        /const\s+MAX_BOND_RULES\s*:\s*u32\s*=\s*\d+u\s*;\s*\/\/__MAX_BOND_RULES__/,
        `const MAX_BOND_RULES: u32 = ${cap.rules}u; //__injected__`);
    if (out === beforeRules) throw new Error('MAX_BOND_RULES marker not found in the kernel source: swarm_reflection.wgsl is older than this page. Reload without the cache.');
    const beforeSlots = out;
    out = out.replace(
        /const\s+MAX_COORD_SLOTS\s*:\s*u32\s*=\s*\d+u\s*;\s*\/\/__MAX_COORD_SLOTS__/,
        `const MAX_COORD_SLOTS: u32 = ${cap.slots}u; //__injected__`);
    if (out === beforeSlots) throw new Error('MAX_COORD_SLOTS marker not found in the kernel source: swarm_reflection.wgsl is older than this page. Reload without the cache.');
    const beforeGeom = out;
    out = out.replace(
        /const\s+MAX_GEOM_SLOTS\s*:\s*u32\s*=\s*\d+u\s*;\s*\/\/__MAX_GEOM_SLOTS__/,
        `const MAX_GEOM_SLOTS: u32 = ${cap.geomSlots || 1}u; //__injected__`);
    if (out === beforeGeom) throw new Error('MAX_GEOM_SLOTS marker not found in the kernel source: swarm_reflection.wgsl is older than this page. Reload without the cache.');
    // the polyhedron moves change Params: a kernel without them would read a shorter uniform and never move a shell
    if (!/const\s+POLY_MOVES\s*:\s*u32\s*=\s*1u\s*;\s*\/\/__POLY_MOVES__/.test(out)) throw new Error('POLY_MOVES marker not found in the kernel source: swarm_reflection.wgsl is older than this page. Reload without the cache.');
    return out;
}

/**
 * Is (-I | 0) one of the space group's operators?
 *
 * If it is, the cell contents the kernel generates are closed under inversion
 * through the origin: every atom at r has a partner at -r of the same element,
 * their sine terms cancel exactly, and F is real. The kernel then skips the
 * imaginary part outright - half the transcendentals in its hottest loop.
 *
 * TESTED, NOT ASSUMED, for two reasons. Being a centrosymmetric group is not
 * enough: the inversion centre has to be AT THE ORIGIN, and a setting that puts
 * it elsewhere carries (-I | t) with t nonzero, for which F is complex. And
 * powder data does not make this true by itself - Friedel's law makes the
 * PATTERN centrosymmetric, |F(h)| = |F(-h)|, which is a statement about
 * measured intensities and says nothing about whether F has an imaginary part.
 * A non-centrosymmetric structure measured on a powder still has one, and it
 * sits inside |F|^2 where it cannot be dropped.
 */
function hasInversionAtOrigin(symOps) {
    const nearInt = v => Math.abs(v - Math.round(v)) < 1e-6;
    return (symOps || []).some(op => {
        const r = op.r, t = op.t || [0, 0, 0];
        if (!r || r.length < 9) return false;
        for (let i = 0; i < 9; i++) {
            const want = (i % 4 === 0) ? -1 : 0;    // -I, row-major
            if (Math.abs(r[i] - want) > 1e-6) return false;
        }
        return nearInt(t[0]) && nearInt(t[1]) && nearInt(t[2]);
    });
}

/**
 * One standard normal deviate, Marsaglia polar.
 *
 * A Gaussian proposal rather than a uniform one because the acceptance test
 * assumes a symmetric kernel and a Gaussian keeps that property under the
 * projection onto a Wyckoff subspace, which a box does not - an axis-aligned
 * box projected onto a slanted subspace is no longer axis-aligned or uniform.
 *
 * WHY THIS FORM. This function is the single most expensive thing in the whole
 * search, which is not obvious and was measured rather than guessed: at 8192
 * chains the host-side half of a generation costs about 9 ms and 8.6 ms of that
 * is here. It is called once per coordinate per chain per step - 123,000 times
 * a generation at 8192 chains and five sites.
 *
 * Box-Muller was costing a log, a sqrt, a cos and two Math.random() calls per
 * deviate, and throwing away the sine half of the pair it computes. The polar
 * form has no trigonometry at all: it rejects about 21% of its samples for
 * landing outside the unit circle, and that is still cheaper than a cosine.
 * Both deviates are kept. Measured at 8192 chains: 8.6 ms -> 6.1 ms.
 *
 * The distribution is exactly normal, not an approximation. That matters: a
 * bounded proposal kernel would never make a long jump, and long jumps are how
 * a hot replica leaves a basin.
 */
/* ---------------------------------------------------------------------------
 * REPRODUCIBLE RANDOMNESS
 *
 * Every host-side draw in this file comes from RANDOM(): the initial
 * coordinates, the restarts, the replica exchanges, the Gaussian deviates and
 * the per-chain seeds handed to the kernel. It is Math.random() until a run
 * supplies a seed, then a mulberry32 stream from that seed, so two runs of the
 * same seed, settings and starting assignments search the same starts in the
 * same order. Without it a GPU seed alone reproduced nothing: the starts were
 * already different by the time the kernel saw the data, and two proposal
 * strategies could not be compared on anything but luck.
 *
 * The GPU draws from its own per-chain stream, seeded from this one, so the
 * whole run is reproducible from the single number reported with it.
 * --------------------------------------------------------------------------- */
let RANDOM = Math.random, swSeedUsed = null;
function swRng(seed) {
    let s = seed >>> 0;
    return function () {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
/**
 * Seed every host-side draw of the searches.
 * @param {number|null|undefined} seed 32-bit unsigned; null, absent or invalid keeps Math.random().
 * @returns {number|null} The seed in force, null when unseeded.
 */
function swSetSeed(seed) {
    const s = Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xFFFFFFFF ? seed >>> 0 : null;
    RANDOM = s === null ? Math.random : swRng(s);
    swSeedUsed = s;
    swHasSpare = false;                     // a new stream must not hand out a deviate of the old one
    return swSeedUsed;
}
/** @returns {number|null} The seed in force, or null when the run is unseeded. */
function swSeed() { return swSeedUsed; }

let swSpareGaussian = 0, swHasSpare = false;
function swGaussian() {
    if (swHasSpare) { swHasSpare = false; return swSpareGaussian; }
    let u, v, q;
    do {
        u = 2 * RANDOM() - 1;
        v = 2 * RANDOM() - 1;
        q = u * u + v * v;
    } while (q === 0 || q >= 1);
    const f = Math.sqrt(-2 * Math.log(q) / q);
    swSpareGaussian = v * f;
    swHasSpare = true;
    return u * f;
}

function swBuffer(device, data, usage) {
    const buf = device.createBuffer({
        size: Math.max(4, Math.ceil(data.byteLength / 4) * 4),
        usage: usage | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(buf, 0, data);
    return buf;
}

/* ------------------------------------------------------------------ */
/*  Grouping and packing                                               */
/* ------------------------------------------------------------------ */

/**
 * Groups reflections a powder pattern cannot resolve, and packs for the kernel.
 *
 * WPPF's split of intensity between overlapped lines is a fitting artefact,
 * not a measurement, so lines closer in d than the overlap tolerance are summed
 * and compared as one observation. Groups come out sorted by d* ascending,
 * which makes the resolution ramp a single bound on the group index.
 *
 * The observation is the multiplicity-WEIGHTED |Fo|^2. That weighting is not a
 * choice: Parseval sums over the full sphere, where each unique reflection
 * appears m times, so m-weighting is exactly what makes this the map
 * correlation. Weighting by m*Lp instead - comparing raw peak areas - looks
 * better (0.99 against 0.96) but discriminates worse (3.2 sigma against 5.9),
 * because Lp spans a factor of 47 across the pattern and a handful of strong
 * low-angle lines come to dominate both the true and the random structures.
 */
function swPackReflections(rows, options = {}) {
    const tol = options.overlapTol ?? SW_DEFAULTS.overlapTol;
    // --------------------------------------------------------------------
    //  WHAT COUNTS AS ONE OBSERVATION: THE PROFILE WIDTH, NOT A FIXED
    //  FRACTION OF d.
    //
    //  A flat 0.2% in d is a statement about the LATTICE. Whether two lines
    //  are separable is a statement about the PATTERN: it depends on the peak
    //  width at that angle, which is the instrument and the sample, not the
    //  cell. The two disagree badly. On a real LaCoO3 Pnma dataset this rule
    //  produced 42 independent observations while the WPPF covariance
    //  analysis -- the one the report prints, using the real profile widths
    //  and the off-diagonal terms -- found ONE cluster spanning the whole
    //  pattern with 36 of 64 reflections carrying a sigma larger than their
    //  own intensity.
    //
    //  The report then says, in as many words, "use I_cluster, not the
    //  individual intensities, for anything downstream" -- and the search was
    //  the downstream consumer that ignored it. It was fitting 42 numbers of
    //  which the extraction could determine a handful.
    //
    //  `fwhmAt(tth)` is supplied by the caller when the profile is known.
    //  Without it the fractional rule stands, because a wrong width is worse
    //  than a crude one: too large merges genuinely separate lines and throws
    //  away real information.
    // --------------------------------------------------------------------
    const fwhmAt = (typeof options.fwhmAt === 'function') ? options.fwhmAt : null;
    // Fraction of a FWHM below which two lines are treated as inseparable.
    // Rayleigh-like: peaks closer than about half a width have no resolved
    // minimum between them and their intensities trade off almost freely.
    const sepFrac = options.overlapFwhmFrac ?? 0.5;

    const sorted = [...rows].sort((a, b) => b.d - a.d);   // d descending = d* ascending

    const groups = [];
    let cur = null;
    let widthMisses = 0;
    for (const r of sorted) {
        // normaliseObservations calls it twoTheta; other callers use tth.
        // Reading only one of the two is how this rule silently fell back.
        const rt = Number.isFinite(r.tth) ? r.tth : r.twoTheta;
        let same;
        if (cur && fwhmAt && Number.isFinite(rt) && Number.isFinite(cur.lastTth)) {
            // Compared in 2-theta, where the width is defined. Against the
            // group's LAST member rather than its first, so a chain of lines
            // each within half a width of the previous one becomes a single
            // cluster -- which is exactly the transitive linking the covariance
            // analysis finds, and the reason it can return one cluster for a
            // whole pattern.
            const w = fwhmAt(rt);
            if (Number.isFinite(w) && w > 0) {
                same = Math.abs(rt - cur.lastTth) < sepFrac * w;
            } else {
                // NO WIDTH FOR THIS ANGLE -> FALL BACK, never "not merged".
                // A NaN width is not evidence that two lines are resolved. If
                // this returned false the reflection became its own group, and
                // a profile function that failed for every angle would split
                // the pattern into one group per line -- the maximum possible
                // observation count, from the maximum possible ignorance. That
                // is the opposite of what a missing measurement should buy.
                same = Math.abs(r.d - cur.d) / cur.d < tol;
                widthMisses++;
            }
        } else {
            same = cur && Math.abs(r.d - cur.d) / cur.d < tol;
        }
        if (same) {
            cur.members.push(r);
            if (Number.isFinite(rt)) cur.lastTth = rt;
        } else {
            cur = { members: [r], d: r.d, tth: rt, lastTth: rt };
            groups.push(cur);
        }
    }

    const nGroups = groups.length;
    const nRefl = sorted.length;
    const reflPack = new Uint32Array(nRefl * 2);
    // FOUR floats per group, not three: start, count, Iobs, WEIGHT.
    //
    // An intensity of 200 with an ESD of 500 is consistent with anything from
    // -300 to 700, and giving it the same say as one known to a few percent
    // over-trusts it exactly as badly as clamping it to zero would bias it.
    // The fourth slot is 1/sigma^2 on the group total, so a reflection that
    // measured nothing contributes almost nothing.
    const GROUP_STRIDE = 4;
    const groupMeta = new Float32Array(nGroups * GROUP_STRIDE);
    const groupD = new Float32Array(nGroups);
    // 1/d of every packed reflection: a group spans several d, and the scattering table is per reflection
    const reflS = new Float32Array(nRefl);
    const problems = [];
    let nUnweighted = 0;

    let w = 0;
    groups.forEach((g, gi) => {
        let io = 0, varSum = 0, haveSigma = true;
        groupMeta[gi * GROUP_STRIDE] = w;
        groupMeta[gi * GROUP_STRIDE + 1] = g.members.length;
        for (const r of g.members) {

if (Math.abs(r.h) > 511 || Math.abs(r.k) > 511 || Math.abs(r.l) > 511) {
    throw new Error(
        `Reflection ${r.h} ${r.k} ${r.l} exceeds the +/-511 Wyckoff ` +
        `packing range. Exclude it before swPackReflections(), or widen ` +
        `the packed reflection format.`);
}


            reflPack[w * 2] = ((r.h + 512) & 0x3FF) | (((r.k + 512) & 0x3FF) << 10)
                            | (((r.l + 512) & 0x3FF) << 20);
            reflPack[w * 2 + 1] = r.mult;
            reflS[w] = 1 / r.d;
            io += r.mult * r.Fo2;
            w++;
        }
        // The group is a SUM: its variance is the members' variances plus
        // twice their covariances from the WPPF fit (obsGroupVariance), which
        // are large and negative for overlapped lines. Without covariances in
        // the input it is the independent sum, as before.
        varSum = obsGroupVariance(g.members);
        haveSigma = varSum !== null;
        groupMeta[gi * GROUP_STRIDE + 2] = io;

        // A GROUP WITHOUT A USABLE SIGMA IS NOT AN UNWEIGHTED OBSERVATION,
        // IT IS NOT AN OBSERVATION.
        //
        // The unit-weight fallback below is right when NO reflection in the
        // dataset carries a sigma -- an unweighted fit is a defensible default
        // and a fabricated weight is not. Applying it per GROUP is a different
        // thing entirely: it hands a group the decomposition could not
        // determine the same influence as one it measured well.
        //
        // A sigma of exactly zero out of a WPPF refinement means the
        // parameter was fixed or the normal matrix was singular there, which
        // is the extraction saying it learned nothing about that intensity.
        // Such reflections cluster at high angle where they are also densely
        // overlapped, and their I comes back as 0.0; giving them full weight
        // charges the model the whole of a calculated intensity against an
        // observation that was never made. On PbSO4 that is dozens of
        // reflections, and it is why the search residual and the refinement
        // residual disagreed threefold on identical coordinates.
        //
        // They are dropped instead. The kernel already skips any group with
        // weight <= 0, and swCorrelationLeverage does not count them, so a
        // dropped group is absent from N_eff as well -- which is the honest
        // accounting: it was never information.
        if (haveSigma && varSum > 0) {
            groupMeta[gi * GROUP_STRIDE + 3] = 1 / varSum;
        } else {
            groupMeta[gi * GROUP_STRIDE + 3] = 0;
            nUnweighted++;
        }
        groupD[gi] = 1 / g.d;
    });

    // Weights are only ever compared with each other, so their absolute scale
    // is free. Normalising to a mean of one keeps them in a range float32
    // represents comfortably: raw 1/sigma^2 on strong data can otherwise run
    // to 1e-8 or smaller and lose most of its precision in the kernel.
    let wSum = 0, wN = 0;
    for (let g = 0; g < nGroups; g++) {
        const v = groupMeta[g * GROUP_STRIDE + 3];
        if (v > 0) { wSum += v; wN++; }
    }
    if (wN > 0) {
        // LEFT AT ZERO, not promoted to 1.0. Some groups having sigmas and
        // others not is not an unweighted dataset; it is a weighted one with
        // holes, and a hole is not an observation of zero.
        const mean = wSum / wN;
        for (let g = 0; g < nGroups; g++) {
            const v = groupMeta[g * GROUP_STRIDE + 3];
            groupMeta[g * GROUP_STRIDE + 3] = (v > 0) ? v / mean : 0.0;
        }
    } else {
        // Nothing in the dataset carries a sigma. THIS is the unweighted case,
        // and unit weight throughout is the defensible default for it.
        for (let g = 0; g < nGroups; g++) groupMeta[g * GROUP_STRIDE + 3] = 1.0;
    }
    if (nUnweighted && wN > 0) {
        problems.push(`${nUnweighted} of ${nGroups} group(s) carry no usable standard ` +
                      `uncertainty and were DROPPED, not given unit weight: a sigma of zero ` +
                      `from the decomposition means that intensity was never determined, and ` +
                      `charging the model against it inflates the residual. They are absent ` +
                      `from the effective-observation count as well.`);
    }

    return { reflPack, groupMeta, groupD, reflS, nRefl: w, nGroups, overlapTol: tol, groupStride: GROUP_STRIDE,
             weighted: wN > 0,
             leverage: swCorrelationLeverage(groupMeta, groups, GROUP_STRIDE, nGroups),
             // Which rule actually ran. Reported rather than assumed: the
             // profile-width rule needs a width from the caller, and a silent
             // fallback to the d rule is precisely the failure that let a
             // search treat unresolvable lines as independent observations.
             groupedBy: (fwhmAt && widthMisses === 0) ? 'profile-width'
                      : (fwhmAt ? 'profile-width-partial' : 'd-tolerance'),
             widthMisses,
             overlapped: groups.filter(g => g.members.length > 1).length, problems };
}

/**
 * How many observations the FITNESS actually rests on.
 *
 * A count of reflections is the wrong number. wR2 is WEIGHTED, so a group's
 * influence is its share of the weighted variance, w_i * (I_i - Ibar)^2, not
 * its presence in the list. Those shares are wildly uneven: 1/sigma^2 rewards
 * the sharp low-angle reflections, whose sigma is small, and all but erases
 * the high-angle overlaps a WPPF fit could not partition, whose sigma can
 * exceed their own value. A list of 35 groups can be three groups wearing a
 * disguise.
 *
 * The number returned is the inverse participation ratio, 1 / sum(p_i^2) with
 * p_i each group's share: N for N equal shares, 1 when one share is
 * everything.
 *
 * A model with more free parameters than effective observations fits them
 * exactly whatever the structure, and every candidate then scores alike. The
 * search cannot detect that from the inside -- a good score looks like success
 * -- so it is measured here, before the search is asked a question its data
 * cannot answer.
 *
 * @param {Float32Array} groupMeta packed [start, count, Iobs, weight] per group
 * @param {Array}  groups   the group records, for reporting which ones dominate
 * @param {number} stride   GROUP_STRIDE
 * @param {number} nGroups
 * @returns {{nEff:number, nGroups:number, top:Array, share:number}}
 */
/**
 * Recomputes the kernel's fitness on the CPU, from the same packed arrays.
 *
 * The kernel returns a single float and the host cannot tell from it which
 * quantity produced it -- two different figures of merit are the same bits.
 * A stale shader, a changed reduction or a mis-read state slot would all be
 * silent. This is the check that makes them loud.
 *
 * The check is only worth anything if it is INDEPENDENT of the kernel and
 * IDENTICAL in inputs. So it replays the very arrays that were uploaded --
 * genPack for the orbit expansion, the packed symmetry operators, the same
 * scattering table, the same group metadata -- rather than rebuilding any of
 * them from the model. Anything it rebuilt could be rebuilt wrongly in the
 * same way twice and agree for the wrong reason.
 *
 * Run once, for the winner only: it is O(atoms * reflections) in scalar JS,
 * which is the kernel's whole inner loop without the parallelism.
 *
 * @param {Object} args
 * @param {Float32Array} args.coords    the winner's asymmetric-unit x,y,z
 * @param {Uint32Array}  args.genPack   site | op<<8 | type<<20, per generated atom
 * @param {Float32Array} args.symPacked 12 floats per operator: r[9] then t[3]
 * @param {Float32Array} args.groupMeta [start, count, Iobs, weight] per group
 * @param {Uint32Array}  args.reflPack  packed hkl, then multiplicity
 * @param {Float32Array} args.fTab      nRefl * nElem scattering factors
 * @param {number} args.nElem
 * @param {number} args.nGroups
 * @param {number} args.stride
 * @returns {number} fitness in [0,1], i.e. 1 - wR2
 */
function swFitnessOnCpu(args) {
    const { coords, genPack, symPacked, groupMeta, reflPack, fTab,
            nElem, nGroups, stride, siteProj, projBase, nSites } = args;
    const nTot = genPack.length;

    // --- PROJECT ONTO THE WYCKOFF SUBSPACE FIRST.
    //
    // The kernel does this before it expands anything (project_onto_wyckoff),
    // and it is not a refinement -- it is what turns a free 3-vector into a
    // point that actually lies on the site. A 4c coordinate only has x and z;
    // its y is pinned to 1/4 by the projector, not by the search. Expanding the
    // raw vector instead builds a DIFFERENT STRUCTURE, and the residual
    // computed for it is a true residual of the wrong thing -- which is worse
    // than a wrong number, because it looks like a disagreement with the
    // kernel rather than a bug here.
    const proj = new Float64Array(nSites * 3);
    for (let sIdx = 0; sIdx < nSites; sIdx++) {
        const b12 = projBase + sIdx * 12;
        const x = coords[sIdx * 3], y = coords[sIdx * 3 + 1], z = coords[sIdx * 3 + 2];
        let ox = siteProj[b12 + 0] * x + siteProj[b12 + 1] * y + siteProj[b12 + 2] * z + siteProj[b12 + 9];
        let oy = siteProj[b12 + 3] * x + siteProj[b12 + 4] * y + siteProj[b12 + 5] * z + siteProj[b12 + 10];
        let oz = siteProj[b12 + 6] * x + siteProj[b12 + 7] * y + siteProj[b12 + 8] * z + siteProj[b12 + 11];
        proj[sIdx * 3]     = ox - Math.floor(ox);
        proj[sIdx * 3 + 1] = oy - Math.floor(oy);
        proj[sIdx * 3 + 2] = oz - Math.floor(oz);
    }

    // --- expand the orbit exactly as the kernel's generation loop does
    const gx = new Float64Array(nTot), gy = new Float64Array(nTot),
          gz = new Float64Array(nTot), gT = new Int32Array(nTot), gSkip = new Uint8Array(nTot);
    for (let i = 0; i < nTot; i++) {
        const pk = genPack[i];
        gSkip[i] = (pk >>> 24) & 1;   // a centring translate: left out of the reflection sums, as by the kernel
        const site = pk & 0xFF, op = (pk >>> 8) & 0xFFF, ty = (pk >>> 20) & 0xF;
        const px = proj[site * 3], py = proj[site * 3 + 1], pz = proj[site * 3 + 2];
        const b = op * 12;
        let nx = px * symPacked[b + 0] + py * symPacked[b + 1] + pz * symPacked[b + 2] + symPacked[b + 9];
        let ny = px * symPacked[b + 3] + py * symPacked[b + 4] + pz * symPacked[b + 5] + symPacked[b + 10];
        let nz = px * symPacked[b + 6] + py * symPacked[b + 7] + pz * symPacked[b + 8] + symPacked[b + 11];
        gx[i] = nx - Math.floor(nx); gy[i] = ny - Math.floor(ny); gz[i] = nz - Math.floor(nz);
        gT[i] = Math.min(ty, Math.max(nElem, 1) - 1);
    }

    // --- the same sums the kernel reduces
    let scc = 0, soo = 0, sco = 0;
    for (let g = 0; g < nGroups; g++) {
        const gb = g * stride;
        const start = groupMeta[gb] | 0, count = groupMeta[gb + 1] | 0;
        const iObs = groupMeta[gb + 2];
        const wgt = stride >= 4 ? groupMeta[gb + 3] : 1;
        if (!(wgt > 0)) continue;
        let iCalc = 0;
        for (let m = 0; m < count; m++) {
            const r = start + m;
            const pk = reflPack[r * 2];
            const h = (pk & 0x3FF) - 512, k = ((pk >>> 10) & 0x3FF) - 512,
                  l = ((pk >>> 20) & 0x3FF) - 512;
            const mult = reflPack[r * 2 + 1];
            const fBase = r * nElem;
            let fr = 0, fi = 0;
            for (let a = 0; a < nTot; a++) {
                if (gSkip[a]) continue;
                const q = h * gx[a] + k * gy[a] + l * gz[a];
                const ph = 2 * Math.PI * (q - Math.floor(q));
                const f = fTab[fBase + gT[a]];
                fr += f * Math.cos(ph); fi += f * Math.sin(ph);
            }
            iCalc += mult * (fr * fr + fi * fi);
        }
        scc += wgt * iCalc * iCalc;
        soo += wgt * iObs * iObs;
        sco += wgt * iCalc * iObs;
    }
    
const den = scc * soo;

if (!(den > 1e-20) || !(sco > 0)) return 0;

const explained = Math.min(
    1,
    Math.max(0, (sco * sco) / den)
);

return Math.min(
    1,
    Math.max(0, 1 - Math.sqrt(Math.max(0, 1 - explained)))
);

}

function swCorrelationLeverage(groupMeta, groups, stride, nGroups) {
    // Contribution to the denominator of the actual scale-only
    // residual, rather than centered variance.
    const contrib = new Float64Array(nGroups);
    let total = 0;

    for (let g = 0; g < nGroups; g++) {
        const weight = groupMeta[g * stride + 3];
        if (!(weight > 0)) continue;

        const iObs = groupMeta[g * stride + 2];
        contrib[g] = weight * iObs * iObs;
        total += contrib[g];
    }

    if (!(total > 0)) {
        return {
            nEff: 0,
            nGroups,
            top: [],
            share: 0
        };
    }

    let sumSq = 0;
    for (let g = 0; g < nGroups; g++) {
        const p = contrib[g] / total;
        sumSq += p * p;
    }

    const nEff = sumSq > 0 ? 1 / sumSq : 0;

    const order = Array.from(
        { length: nGroups },
        (_, g) => g
    ).sort((a, b) => contrib[b] - contrib[a]);

    const top = order
        .filter(g => contrib[g] > 0)
        .slice(0, 10)
        .map(g => ({
            group: g,
            d: groups[g] ? groups[g].d : NaN,
            iObs: groupMeta[g * stride + 2],
            weight: groupMeta[g * stride + 3],
            share: contrib[g] / total
        }));

    const share = top
        .slice(0, 3)
        .reduce((sum, item) => sum + item.share, 0);

    return {
        nEff,
        nGroups,
        top,
        share
    };
}

/**
 * Restraints counted as PSEUDO-OBSERVATIONS.
 *
 * A distance window is information about the structure that did not come from
 * the diffraction pattern, and a refinement that uses it is fitting more data
 * than the reflection list alone contains. Rietveld practice has counted
 * restraints in the observation total for decades, for exactly the reason that
 * matters here: they are what makes an otherwise underdetermined model
 * determined, and leaving them out of the count understates what the fit
 * actually rests on.
 *
 * WHAT COUNTS AS ONE. A coordination-shell rule asking for n partners in a
 * window is n statements about n distances, so it contributes n per
 * INDEPENDENT SITE of that element -- not per atom in the cell. The symmetry
 * images of a site are not independent observations; they are the same
 * distance seen again, and counting the orbit would inflate the total by the
 * multiplicity. A bare nearest-neighbour rule with no count is one statement.
 *
 * They are reported SEPARATELY from N_eff rather than folded into it, because
 * a structure held up by restraints is a different claim from one determined
 * by the data, and a single summed number would hide which of the two you have.
 *
 * @param {Object} restraints from buildRestraintTables: { rules, nRules }
 * @param {Array}  sites      the candidate's sites, [{ elementIdx, w }]
 * @returns {{count:number, detail:Array}}
 */
function swRestraintObservations(restraints, sites) {
    const rules = (restraints && restraints.rules) || [];
    if (!rules.length || !sites || !sites.length) return { count: 0, detail: [] };

    // Independent sites per element type, which is what a rule applies to once.
    const perType = new Map();
    for (const s of sites) {
        const t = s.elementIdx;
        perType.set(t, (perType.get(t) || 0) + 1);
    }

    let count = 0;
    const detail = [];
    for (const r of rules) {
        // [aType, bType, dmin, dmax, count, mode]; mode 0 is the bare
        // nearest-neighbour form, which is one statement rather than r[4].
        const aType = r[0], mode = r[5], want = r[4];
        const nSites = perType.get(aType) || 0;
        if (!nSites) continue;
        // a shell shape adds the 2n - 3 angles that fix n directions once their distances are set
        const per = ((mode !== 0 && want > 0) ? want : 1) + (r[6] > 0 && want >= 2 ? 2 * want - 3 : 0);
        count += per * nSites;
        detail.push({ aType, bType: r[1], perSite: per, sites: nSites, total: per * nSites });
    }
    return { count, detail };
}

/**
 * Scattering factors per (reflection, element type), folded with exp(-B s^2/4).
 *
 * On the MODEL side, never as a rescaling of the observations. Normalising the
 * data shell by shell to match point atoms was an earlier version of this and
 * it is wrong in a way that is easy to miss: it puts the true structure's
 * correlation at 0.88 instead of 1.000, because the data has been distorted and
 * the model has not.
 */
function swScatteringTable(refl, demand, options = {}) {
    const B = options.overallB ?? 0;
    const ff = options.formFactor || (() => null);
    const nElem = demand.length;
    const table = new Float32Array(refl.nRefl * nElem);

    const sOf = new Float32Array(refl.nRefl);
    for (let g = 0; g < refl.nGroups; g++) {
        const gs = refl.groupStride || 3;
        const st = refl.groupMeta[g * gs], c = refl.groupMeta[g * gs + 1];
        for (let m = 0; m < c; m++) sOf[st + m] = refl.reflS && refl.reflS[st + m] > 0 ? refl.reflS[st + m] : refl.groupD[g];
    }

    const missing = new Set();
    for (let r = 0; r < refl.nRefl; r++) {
        const s = sOf[r];
        const dw = B > 0 ? Math.exp(-B * s * s / 4) : 1;
        for (let e = 0; e < nElem; e++) {
            let f = ff(demand[e].element, s);
            if (!Number.isFinite(f)) { f = demand[e].z; missing.add(demand[e].element); }
            table[r * nElem + e] = f * dw;
        }
    }
    return { table, nElem, missing: [...missing] };
}

/**
 * How many reflection groups are active at a given point in the run.
 *
 * The |F|^2 landscape is far more oscillatory than the Patterson vector sum, so
 * a swarm turned loose on the full reflection set tends to stall in a local
 * maximum. Starting with the low-order data gives a smooth surface with few
 * maxima, and adding shells as the run proceeds sharpens it around whatever
 * basin the swarm has already found. Measured on real PbSO4 data at a 0.10
 * heavy-atom error, the full set reads 0.67 while the low-resolution quarter
 * reads 0.86 - the coarse surface still points uphill where the fine one has
 * begun to break up.
 *
 * Groups arrive sorted by d* ascending, so this is a single bound on the index.
 *
 * The kernel reads the count the host puts in Params.nGroupsActive; there is no second copy of this formula
 * to keep in step (the WGSL has none, and the old cc_fitness.js reference point is gone).
 */
function rampedGroupCount(nGroups, generation, maxGen, startFrac = 0.25, fullBy = 0.6) {
    const t = Math.min(1, generation / Math.max(1, maxGen * fullBy));
    const frac = startFrac + (1 - startFrac) * t;
    return Math.max(8, Math.min(nGroups, Math.round(nGroups * frac)));
}

/**
 * The generation-0 sanity check of the kernel's output.
 *
 * A kernel that compiles, dispatches and writes nothing leaves no finite
 * fitness at all; one that does not discriminate scores every chain alike.
 * The second test only means something when the chains CAN differ: when no
 * assignment of the wave has a free coordinate (NaCl in Fm-3m, CaF2), every
 * chain of an assignment holds the same structure and equal scores are right.
 *
 * @param {Float32Array} fitArr  fitness per chain
 * @param {number} n             chains
 * @param {boolean} canVary      some assignment of the wave has a free coordinate
 * @param {Object} refl          { nGroups, nRefl }, for the message
 * @returns {{lo:number, hi:number, finite:number}}
 */
function swCheckSpread(fitArr, n, canVary, refl) {
    let lo = Infinity, hi = -Infinity, finite = 0;
    for (let i = 0; i < n; i++) {
        const f = fitArr[i];
        if (!Number.isFinite(f)) continue;
        finite++; if (f < lo) lo = f; if (f > hi) hi = f;
    }
    if (finite === 0) {
        throw new Error('The GPU returned no finite fitness values. The kernel ran but ' +
                        'produced NaN or Inf everywhere - check the browser console for ' +
                        'WGSL validation errors.');
    }
    if (canVary && hi - lo < 1e-9) {
        throw new Error(`Every chain scored exactly ${hi.toFixed(6)}. The kernel is not ` +
                        `discriminating between structures, so any ranking would be the ` +
                        `enumeration order rather than a result. Check the console for ` +
                        `WGSL errors and that the reflection buffers are non-empty ` +
                        `(${refl.nGroups} groups, ${refl.nRefl} reflections).`);
    }
    return { lo, hi, finite };
}

/**
 * The order of the search's results: every fully searched assignment before
 * any that a stopped run left not fully searched (screenedOnly: only screened,
 * or in the full-search wave the stop cut short), each group by fitness,
 * best first. So a stopped run's pick is the best fully searched candidate
 * whenever there is one.
 */
function swResultOrder(a, b) {
    return (!!a.screenedOnly - !!b.screenedOnly) || (b.cc - a.cc);
}

/* ------------------------------------------------------------------ */
/*  The search                                                         */
/* ------------------------------------------------------------------ */

/**
 * Runs the whole thing.
 *
 * @param {Object} o
 *   device            GPUDevice (already requested by the caller)
 *   ccShaderSource    text of swarm_reflection.wgsl
 *   setting           one entry from sg/<n>.json settings[]
 *   cell              {a,b,c,alpha,beta,gamma}
 *   reflections       parsed rows, whatever columns the file had
 *   wavelength        Angstrom, from the UI
 *   formula, Z        e.g. 'PbSO4', 4
 *   atomData          {PB:{z,r}, S:{...}, O:{...}}
 *   windows           [{a,b,dmin,dmax,bothWays}]
 *   harkerSites       consolidated candidate positions, optional
 *   scatterTables     from loadScatteringTables(), optional
 *   radiation         'xray' | 'neutron'
 *   generations, numParticles, topN
 *   onProgress(info)  called each generation
 *   shouldStop()      polled at the start of each generation, at each quench
 *                     step and at the end of every wave but the last; a stop
 *                     seen in the generations marks that wave not fully
 *                     searched, one seen in the quench or at a wave's end does not
 */
async function runWyckoffSearch(o) {
    const fullRestarts = wyckoffRestartCount(o.restarts);
    const log = [];
    const say = m => { log.push(m); if (o.onLog) o.onLog(m); };

    // Auto-Tuner: Probes hardware limits and prevents WebGPU/TDR crashes.
    //
    // THIS SIZES bufPos, AND bufPos DOES NOT HOLD ATOMS.
    //
    // It used to be `maxExpectedAtoms = 150` at 24 bytes each, described as
    // "generated XYZ atoms per structure". A particle's coordinate vector is
    // coordsPerParticle = T.maxSites * 3 -- the free coordinates of the
    // ASYMMETRIC UNIT, one triple per independent Wyckoff site. The
    // symmetry-expanded atoms never reach a storage buffer at all: the kernel
    // regenerates them into gx/gy/gz each dispatch, which is what
    // MAX_GEN_ATOMS and swMaxGenAtoms() bound, against WORKGROUP memory.
    //
    // So the old figure was in the wrong units and disagreed by 4.7x with the
    // check at bufPosBytes below, which is derived correctly. It erred toward a
    // tighter cap, so it never let through a swarm that would crash - but two
    // places computing the size of one buffer and getting different answers is
    // how the next edit introduces a real one.
    //
    // T does not exist yet (buildAssignmentTables runs after the enumeration,
    // which needs the composition, which needs this cap not to have thrown), so
    // the kernel's ceiling stands in for T.maxSites. WY_MAX_SITES is the most
    // any assignment can carry - buildAssignmentTables throws above it - so
    // this is the true worst case rather than a guess, and being an upper bound
    // it keeps the cap conservative.
    const FLOATS_PER_SITE = 3;      // x, y, z
    const POS_COPIES = 2;           // bufPos holds current + best-ever
    const bytesPerParticle = WY_MAX_SITES * FLOATS_PER_SITE * POS_COPIES * 4;
    const limitMem = Math.floor(o.device.limits.maxStorageBufferBindingSize / bytesPerParticle);
    // One particle is one dispatched workgroup.
    const limitCompute =
    o.device.limits.maxComputeWorkgroupsPerDimension;
    const safeMax = Math.floor(Math.min(limitMem, limitCompute) * 0.95); // 5% safety margin
    
    // o.numParticles, NOT o.swarmParticles.
    //
    // The caller passes `numParticles`, and every consumer downstream reads
    // `numParticles` -- so this block was testing an undefined property
    // (`undefined > safeMax` is false, so nothing was ever capped) and then
    // assigning the result to a property nobody reads. It also left
    // o.swarmParticles as NaN, since Math.floor(undefined / 64) is NaN. The
    // auto-tuner was a no-op in both directions: it could not cap a request
    // that would crash the device, and it could not snap one to the workgroup
    // size either.
    let want = Number.isFinite(o.numParticles) ? o.numParticles : SW_DEFAULTS.numParticles;
    if (want > safeMax) {
        say(`Hardware limit detected. Auto-capped chains from ${want} to ${safeMax} ` +
            `to stay inside this device's storage-buffer and dispatch limits.`);
        want = safeMax;
    }
    // numParticles is a workgroup count, not an invocation count.
    o.numParticles = Math.max(1, Math.floor(want));

    /* ---- 1. Composition ---- */
    const comp = parseFormula(o.formula, o.Z);


    const demand = comp.map(c => {
        const ad = (o.atomData || {})[c.element];
        if (!ad) throw new Error(`No atomic data for element "${c.element}".`);
        if (!Number.isInteger(c.count)) {
            throw new Error(`${c.element} needs ${c.count} atoms per cell, which is not a whole ` +
                            `number. Partial occupancy is not supported by this search.`);
        }
        // `r` is the covalent radius (van der Waals only where none is listed).
        // It no longer sets the clash floor - that is the minimum-contact
        // slider, applied to every pair alike, see buildRestraintTables - and
        // is carried here only as per-element metadata for anything that wants
        // a size.
        return { element: c.element, count: c.count, z: ad.z, r: ad.rc ?? ad.r };
    });
    const nTot = demand.reduce((n, d) => n + d.count, 0);
    say(`${o.formula} with Z=${o.Z}: ${demand.map(d => d.element + d.count).join(' ')} ` +
        `= ${nTot} atoms per cell.`);

   /* ---- 2. Observations ---- */
    let obs = { rows: [], errors: [], warnings: [], route: 'CF_Density', dMin: 0, dMax: 0 };
    let overallB = 0;
    let ff = null;

    {
        const rotations = (o.setting.sym_ops || []).map(op => op.r);
        obs = normaliseObservations(o.reflections, {
            rotations, wavelength: o.wavelength, radiation: o.radiation,
            polarisationK: o.polarisationK
        });
        if (obs.errors.length) throw new Error(obs.errors.join(' '));
        obs.warnings.forEach(say);
        say(`${obs.rows.length} reflections, d ${obs.dMin.toFixed(2)}-${obs.dMax.toFixed(2)} A, ` +
            `route "${obs.route}".`);

        /* ---- 3. Temperature factor ---- */
        // Structure independent, so it is fixed once here rather than refined
        // during the search. On real PbSO4 data B is worth 0.31 in correlation
        // (0.65 at B=0 against 0.97 at the optimum), so leaving it at zero is not
        // an option; but the peak is broad, so a good estimate is enough.
        ff = o.scatterTables
            ? makeFormFactor(o.scatterTables, { radiation: o.radiation || 'xray', ions: o.ions })
            : null;
        const wil = wilsonB(obs.rows, demand, ff);
        if (wil.note) say(wil.note);
        
        if (Number.isFinite(o.overallB)) {
            overallB = o.overallB;
            say(`Overall B = ${overallB.toFixed(2)} (User defined). Wilson plot estimates ${wil.B.toFixed(2)}.`);
        } else {
            overallB = wil.B;
            say(`Overall B = ${overallB.toFixed(2)}${wil.ok ? ` (Wilson, ${wil.shells} shells)` : ''}.`);
        }
    }

    /* ---- 4. Assignments ---- */
    if (!o.setting.wyckoff || !o.setting.wyckoff.length) {
        throw new Error(`Setting ${o.setting.symbol} carries no Wyckoff table. ` +
                        `Regenerate the database with cctbx_Harko_v1.py.`);
    }
    // What each element's coordination has to look like, read off the same
    // distance windows the kernel penalises against, so the combinatorial
    // filter and the energy cannot disagree about what the user asked for.
    // Only windows that state a COUNT say anything about the shape of a
    // coordination shell; a bare distance range does not. An "at least" count
    // keeps its mode, so it is not filtered as if it were exact.
    const coordination = coordinationFromWindows(o.windows);

    // The coordination filter is CORRECT and stays on. Checked against PbSO4 in
    // Pnma: without it the enumeration returns 35 assignments, with it 19, and
    // the true one (Pb 4c / S 4c / O 8d + O 4c + O 4c) is present either way.
    // All it removes is sulfur on 4a and 4b, both of which have an inversion
    // centre that no tetrahedron can sit on -- exactly what it claims to do.
    const en = enumerateAssignments(o.setting.wyckoff, demand, {
        maxSites: o.maxSitesPerElement ?? SW_DEFAULTS.maxSitesPerElement,
        maxRepeat: o.maxRepeat ?? SW_DEFAULTS.maxRepeatPerPosition,
        ceiling: o.wyckoffCapCeiling,
        coordination,
        symOps: o.setting.sym_ops
    });
    if (en.error) throw new Error(en.error);
    if (en.siteSymmetryExcluded && en.siteSymmetryExcluded.length) {
        // Report once per distinct reason rather than once per position: the
        // same rule usually rejects several positions and the repetition
        // buries anything else in the log.
        for (const m of [...new Set(en.siteSymmetryExcluded)]) say(`Site symmetry: ${m}`);
    }
    let assignments = en.assignments;
    if (!assignments.length) throw new Error('No Wyckoff assignment matches this composition.');
    // The enumeration drops assignments that need more independent sites than
    // the kernel can hold, and stops at maxTotal. Both are legitimate, and both
    // make the candidate list shorter than the combinatorics -- so both are
    // said out loud rather than leaving the count unexplained.
    if (en.droppedTooManySites) {
        say(`${en.droppedTooManySites} assignment(s) skipped: they need more than ` +
            `${WY_MAX_SITES} independent sites, which is the most the search kernel holds.`);
    }
    if (en.truncated) {
        say(`The enumeration hit its ${en.assignments.length}-assignment ceiling; ` +
            `plausible assignments beyond it were not searched.`);
    }
    const dd = dedupeEquivalentAssignments(assignments, o.setting.wyckoff, o.setting.sym_ops);
    if (dd.dropped) {
        assignments = dd.assignments;
        say(`${dd.dropped} assignment(s) left out as equivalent to another under an origin shift or ` +
            `the inversion of the group: they give the same intensities and distances.`);
    }

    // Reduced basis, so every distance in this run - the pre-search ranking
    // here, and the kernel's contact tests below - uses the same, correct,
    // nearest-image convention.
    const red = sharkoReducedCell(o.cell);
    rankAssignments(assignments, {
        orth: red, harkerSites: o.harkerSites || [],
        heavyZ: Math.max(...demand.map(d => d.z)) * 0.7
    });
    say(`${assignments.length} Wyckoff assignment(s) consistent with the composition.`);


    /* ---- 5. Pack ---- */
    const T = buildAssignmentTables(assignments, (o.setting.sym_ops || []).length, demand, o.setting.sym_ops || []);
    T.warnings.forEach(say);
    // The reflection sums run over one image per centring class (genPack bit 24), which is exact only for the
    // reflections the centring allows; the forbidden ones have Icalc = 0 in the full cell and are left out.
    let packRows = obs.rows;
    if (T.centring.length) {
        packRows = obs.rows.filter(r => T.centring.every(c => { const p = r.h * c[0] + r.k * c[1] + r.l * c[2]; return Math.abs(p - Math.round(p)) < 1e-6; }));
        if (packRows.length < obs.rows.length) say(`${obs.rows.length - packRows.length} reflection(s) forbidden by the lattice centring left out of the fitness.`);
        say(`Structure factors summed over one image per centring class (${T.centring.length + 1} classes).`);
    }
    
    let refl = { reflPack: new Uint32Array(0), groupMeta: new Float32Array(0), groupD: new Float32Array(0), nRefl: 0, nGroups: 0, groupStride: 3 };
    let ftab = { table: new Float32Array(0), missing: [] };
    
    {
        refl = swPackReflections(packRows, {
            overlapTol: o.overlapTol,
            fwhmAt: o.fwhmAt,
            overlapFwhmFrac: o.overlapFwhmFrac
        });
        refl.problems.forEach(say);
        say(`${refl.nGroups} reflection group(s), ${refl.overlapped} containing overlaps ` +
            `(grouped by ${refl.groupedBy}).`);
        if (refl.groupedBy === 'profile-width-partial') {
            say(`The profile returned no width for ${refl.widthMisses} reflection(s); ` +
                `those fell back to the d rule. A profile that fails at every angle ` +
                `would otherwise have made every line its own observation.`);
        }
        if (refl.groupedBy === 'd-tolerance') {
            say(`No peak width was available, so lines were grouped on a fixed fraction ` +
                `of d -- a property of the lattice, not of the pattern. Reflections the ` +
                `data cannot separate may be counted here as independent observations.`);
        }

        ftab = swScatteringTable(refl, demand, { overallB, formFactor: ff });
        if (ftab.missing.length) {
            say(`No tabulated scattering factor for ${ftab.missing.join(', ')}; using f = Z. ` +
                `A missing element is indistinguishable from a wrong structure once it reaches ` +
                `the fitness, so check scatters/ is present.`);
        }
    }
    // o.minContact is the Minimum contact distance slider. It was passed in
    // here and never read - it reached a params slot the kernel's struct does
    // not have, so it landed in padding. The slider moved and nothing changed,
    // while the post-search filter DID use it, which is how a run could spend
    // itself on contacts that were then all rejected.
    const restraints = buildRestraintTables(demand, o.windows || [],
                                            { minContact: o.minContact });
    restraints.problems.forEach(say);
    say(`Contact floor ${Number.isFinite(o.minContact) ? o.minContact.toFixed(2) : '1.00'} A on ` +
        `every pair${(o.windows || []).some(w => Number.isFinite(w.dmin))
            ? ', except pairs given their own dmin' : ''}.`);

    /* ---- 6. Device ---- */
    const device = o.device;
    if (!device) throw new Error('No GPUDevice supplied.');
    const maxGen = swMaxGenAtoms(device);
    if (nTot > maxGen) {
        throw new Error(`${nTot} atoms per cell exceeds this GPU's workgroup budget of ${maxGen}. ` +
                        `Reduce Z, or use a device with more workgroup storage.`);
    }

    // Minimum image. The kernel works in a reduced basis for the same lattice,
    // where rounding each fractional component independently is provably the
    // nearest image out to red.safeRadius. That covers every threshold for
    // almost any cell; for a genuinely thin one - a layered structure with a
    // short in-plane repeat - it does not, and the kernel is compiled to search
    // the 27 neighbouring translations instead, which is exact at any distance
    // and costs 27x in the contact loop only when it is actually needed.
    const needExact = restraints.maxDistance > red.safeRadius;
    const minImageShell = needExact ? 1 : 0;
    if (red.changed) {
        say(`Contact distances use a reduced lattice basis (safe to ` +
            `${red.safeRadius.toFixed(2)} A); in the cell's own basis the ` +
            `minimum-image convention is not reliable for a skewed cell.`);
    }
    if (needExact) {
        say(`This cell is thin: the reduced basis is only exact to ` +
            `${red.safeRadius.toFixed(2)} A and the restraints reach ` +
            `${restraints.maxDistance.toFixed(2)} A. The kernel will search the ` +
            `neighbouring lattice translations as well - correct, but slower.`);
    }

    const module = device.createShaderModule({
        code: swInject(o.ccShaderSource, maxGen, minImageShell,
                       o.groupStride || refl.groupStride || 3, 1, swRestraintCapacity(restraints))
    });
    const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });

    // Particle budget. Every assignment needs a floor of particles to behave as
    // a sub-swarm at all; that floor sets how many can run at once, and the
    // rest are queued into later waves in prior order.
    const numParticles = Math.max(SW_WG, o.numParticles || SW_DEFAULTS.numParticles);
    const minPer = o.minParticlesPerAssignment ?? SW_DEFAULTS.minParticlesPerAssignment;
    // Particles are shared out in proportion to the DIMENSIONALITY of each
    // assignment, not equally.
    //
    // An equal split systematically favours low-parameter models. A site on 4a
    // has no free parameter at all and a handful of particles finds its
    // optimum immediately; an assignment with eleven free parameters searching
    // the same budget is still wandering when the run ends, and reports a
    // correlation well below what it can actually reach. The ranking then
    // measures how hard each assignment was to search rather than how well it
    // fits - which is precisely backwards, since the extra parameters exist to
    // fit the data better.
    //
    // Weighting by parameter count is the cheapest correction that removes the
    // bias's direction. It does not remove it entirely - search difficulty
    // grows faster than linearly with dimension - so a close ranking between
    // assignments of very different size still deserves a longer run.
    const dims = assignments.map(A => Math.max(1, A.sites.reduce((n, s) => n + wyckoffFreedom(s.w), 0)));
    const dimRange = `${Math.min(...dims)}-${Math.max(...dims)}`;

    // TWO STAGES WHEN THE ASSIGNMENTS DO NOT FIT IN A FEW WAVES. Every wave
    // costs restarts x generations, and pruning only acts inside a wave, so a
    // long enumeration (hundreds of waves) gave every hopeless assignment a
    // full search. Screening runs each one briefly, re-scores it at full
    // resolution, and only the best fullWaves waves' worth are searched in
    // full, starting from what the screening found.
    const fullGenerations = o.generations || SW_DEFAULTS.generations;
    const perWave = assignmentsPerWave(numParticles, minPer, true);
    const screening = Math.ceil(assignments.length / perWave) > WY_LIMITS.fullWaves;
    const screenGenerations = Math.min(fullGenerations,
        Math.max(WY_LIMITS.screenMinIterations, Math.round(fullGenerations * WY_LIMITS.screenFraction)));
    const keepCount = screening ? Math.min(assignments.length, perWave * WY_LIMITS.fullWaves) : assignments.length;
    const stageWaves = (list, stage) => allocateWaves(list, numParticles, minPer, dims).map(w => Object.assign(w, {
        stage, generations: stage === 'screen' ? screenGenerations : fullGenerations,
        restarts: stage === 'screen' ? 1 : fullRestarts }));
    const waves = stageWaves(assignments.map((_, k) => k), screening ? 'screen' : 'search');
    const nScreenWaves = screening ? waves.length : 0;
    const nFullWaves = Math.ceil(keepCount / perWave);
    const totalCost = nScreenWaves * screenGenerations + nFullWaves * fullGenerations * fullRestarts;
    let doneCost = 0;
    say(screening
        ? `${numParticles} particles. Screening ${assignments.length} assignments in ${nScreenWaves} wave(s) of ` +
          `${screenGenerations} generations each; the best ${keepCount} then get the full search ` +
          `(${nFullWaves} wave(s), ${fullRestarts} restart(s) of ${fullGenerations} generations). Assignments carry ` +
          `${dimRange} free parameters and receive particles in proportion.`
        : `${numParticles} particles over ${waves.length} wave(s); assignments carry ` +
          `${dimRange} free parameters and receive particles in proportion.`);

/* ---- 7. Static buffers ---- */
    const symPacked = packSymOps(o.setting.sym_ops);
    // groupData and the scattering table share one binding: WebGPU guarantees
    // only eight storage buffers per stage and this kernel uses all eight.
    const groupData = new Float32Array(refl.groupMeta.length + ftab.table.length);
    groupData.set(refl.groupMeta, 0);
    groupData.set(ftab.table, refl.groupMeta.length);
    const fTabOff = refl.groupMeta.length;





// ------------------------------------------------------------------
    //  EVERY GPU BUFFER BELOW IS RELEASED WHETHER THIS FUNCTION RETURNS OR
    //  THROWS.
    //
    //  The ten destroy() calls used to sit on the normal exit path only, and
    //  there are two explicit `throw`s and ten `await`s between here and there
    //  -- any of which (a lost device, a failed mapAsync, a validation error)
    //  skipped the cleanup entirely.
    //
    //  That was invisible while a run did ONE search: the caller destroyed the
    //  whole device afterwards and the buffers went with it. It stopped being
    //  invisible when the caller began scanning Z, because the device is now
    //  created once and reused across every candidate, and a candidate that
    //  fails is CAUGHT AND SWALLOWED so the scan can continue. Each failed Z
    //  therefore stranded ten buffers in a context that stayed alive for the
    //  rest of the scan.
    //
    //  Declared with `let` before the try so the finally can see them; each is
    //  guarded because the throw may happen before the later ones exist.
    // ------------------------------------------------------------------
    const S = GPUBufferUsage.STORAGE;
    let bufGen, bufRefl, bufGroup, bufStatic, bufPos, bufAssign,
        bufState, bufPosRead, bufStateRead, bufParams;
    try {
    bufGen   = swBuffer(device, T.genPack, S);
    bufRefl  = swBuffer(device, refl.reflPack, S);
    
    bufGroup = swBuffer(device, groupData, S);
    
    const symLen = symPacked.length;
    const tabLen = restraints.tables.length;
    const projLen = T.siteProj.length;
    const staticFloats = new Float32Array(symLen + tabLen + projLen);
    staticFloats.set(symPacked, 0);
    staticFloats.set(restraints.tables, symLen);
    staticFloats.set(T.siteProj, symLen + tabLen);
    bufStatic = swBuffer(device, staticFloats, S);

    const coordsPerParticle = T.maxSites * 3;
    const totalCoordFloats = numParticles * coordsPerParticle;
    const positions = new Float32Array(totalCoordFloats);
    const proposals = new Float32Array(totalCoordFloats);
    // GPU-side best-ever coordinates for each chain, mirrored to the CPU
    // only at a Replica Exchange sync. See bufPos below: the GPU buffer is
    // twice this length, current half then best half.
    const bestPositions = new Float32Array(totalCoordFloats);
    const stepSize = new Float32Array(numParticles);
    const curFit = new Float32Array(numParticles);
    const curCC  = new Float32Array(numParticles).fill(NaN);
    const curPen = new Float32Array(numParticles);
    // CPU mirror of the GPU per-particle best cache, valid only right after
    // readStateFromGPU(). bestFit <= -1e29 means "nothing recorded yet",
    // matching the sentinel written in syncStateToGPU() and read in WGSL.
    const bestFit = new Float32Array(numParticles).fill(-1e30);
    const bestCC  = new Float32Array(numParticles);
    const bestPen = new Float32Array(numParticles);
    const tempOf = new Float32Array(numParticles);
    let acceptRate = NaN, swapRate = NaN;
    // MCMC dispatches since the last syncStateToGPU(). The kernel's per-chain
    // `accepted` counter is zeroed by that sync, so the denominator of the
    // acceptance rate is the number of proposals made in the same window --
    // which is exactly this. Without it acceptRate was declared, reported to
    // the UI on every progress message, and never assigned: NaN for the whole
    // run, so "are the chains moving at all" had no answer.
    let mcmcSinceSync = 0;

    // bufPos holds CURRENT coordinates in its first half and the GPU's
    // BEST-EVER coordinates per chain in its second half (see
    // swarm_reflection.wgsl). Doubling it is what lets the search go many
    // generations between CPU readbacks without silently losing a structure
    // a chain later moved away from.
    const bufPosBytes = totalCoordFloats * 2 * 4;
    if (bufPosBytes > device.limits.maxStorageBufferBindingSize) {
        throw new Error(`The current + best-ever position buffer needs ` +
            `${bufPosBytes} bytes per swarm (numParticles=${numParticles}, ` +
            `${coordsPerParticle} coordinate floats each, doubled for the ` +
            `best-ever cache), which exceeds this device's ` +
            `maxStorageBufferBindingSize of ${device.limits.maxStorageBufferBindingSize}. ` +
            `Reduce numParticles or the number of sites per assignment.`);
    }
    bufPos = device.createBuffer({
        size: bufPosBytes,
        usage: S | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    bufAssign = swBuffer(device, new Uint32Array(numParticles), S);
    // Persistent readback buffers, reused for every synchronous readback
    // instead of being created and destroyed inside the generation loop -
    // creating a MAP_READ buffer per sync was another source of driver
    // overhead this design removes.
    bufPosRead = device.createBuffer({
        size: bufPosBytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    bufStateRead = device.createBuffer({
        size: numParticles * SW_STATE_STRIDE,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });

    const PARAM = Object.freeze({
        o0: 0, o1: 4, o2: 8,          
        r0: 12, r1: 16, r2: 20,       
        nTot: 24, maxSites: 25, numParticles: 26, nGroupsActive: 27,
        nElem: 28, nBondRules: 29, rMinOff: 30, ruleOff: 31,
        fTabOff: 32, nRefl: 33, penClash: 34, penBond: 35,
        penCoord: 36, penScale: 37, centro: 38, pad0: 39,
        symOff: 40, tablesOff: 41, projOff: 42, penGeom: 43,
        i0: 44, i1: 48, i2: 52, polyProb: 56
    });
    const params = new Float32Array(60);
    
    bufParams = device.createBuffer({
        size: params.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    for (let i = 0; i < 3; i++) {
        const o4 = PARAM.o0 + i * 4, r4 = PARAM.r0 + i * 4;
        for (let k = 0; k < 3; k++) {
            params[o4 + k] = red.orth[i * 3 + k];
            params[r4 + k] = red.xform[i * 3 + k];
        }
    }
    // Cartesian -> fractional of the cell's own basis, for the polyhedron moves (they rotate shells in Cartesian
    // space and put the partners back in fractional coordinates).
    {
        const m = sharkoOrthMatrix(o.cell);
        const c00 = m[4] * m[8] - m[5] * m[7], c01 = m[5] * m[6] - m[3] * m[8], c02 = m[3] * m[7] - m[4] * m[6];
        const det = m[0] * c00 + m[1] * c01 + m[2] * c02;
        const inv = [c00, m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4],
                     c01, m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5],
                     c02, m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3]].map(v => v / det);
        for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) params[PARAM.i0 + i * 4 + k] = inv[i * 3 + k];
    }
    const counted = (o.windows || []).some(w => w && Number.isFinite(w.count) && w.count > 0);
    params[PARAM.polyProb] = counted ? Math.min(1, Math.max(0, o.polyProb ?? SW_DEFAULTS.polyProb)) : 0;
    if (params[PARAM.polyProb] > 0) say(`Polyhedron moves: ${Math.round(params[PARAM.polyProb] * 100)} % of the proposals move a coordination shell as a unit.`);
    params[PARAM.nTot] = nTot;
    params[PARAM.maxSites] = T.maxSites;
    params[PARAM.numParticles] = numParticles;
    params[PARAM.nElem] = restraints.nElem;
    params[PARAM.nBondRules] = restraints.nRules;
    params[PARAM.rMinOff] = restraints.rMinOff;
    params[PARAM.ruleOff] = restraints.ruleOff;
    params[PARAM.fTabOff] = fTabOff;
    params[PARAM.nRefl] = refl.nRefl;
    params[PARAM.penClash] = o.penClash ?? SW_DEFAULTS.penClash;

    // THE BOND PENALTY IS PER CHARGED NEIGHBOUR SLOT, NOT A RAW SUM.
    //
    // penBond and penCoord are documented as being in FITNESS units, and they were
    // not: the kernel accumulates them over every atom carrying a rule and every
    // neighbour slot that rule tracks, and hands the total to a score that is
    // (1 - wR2) minus the penalty, with the fitness confined to [0, 1]. On PbSO4 with the one
    // reasonable rule "S O 4 1.35/1.65" that is four sulfurs times four slots,
    // and at a random start with the nearest oxygens near 3 A the raw penalty
    // is 13.8 -- multiplied by the ramp, between 2.8 and 55. Against a
    // correlation that can only move by 1.0 in total, the diffraction data is
    // switched off: the sampler optimises geometry alone until a tetrahedron
    // exists, and only then does the fitness begin to matter, by which point the chain
    // is in whatever basin the geometry led it to.
    //
    // The symptom is a search that gets WORSE when given correct chemistry. The
    // run that produced this fix returned a fitness of 0.699 with the constraint and
    // 0.993 without, and the structure it chose satisfied the constraint less
    // well than the one it rejected -- zero oxygens in the window against four,
    // penalty 0.87 against 0.00. It lost on both terms, which can only happen
    // if the objective it was actually descending was neither of them.
    //
    // Dividing by the number of charged slots restores the documented meaning:
    // one unit of penBond per Angstrom of error PER BOND. The same PbSO4 start
    // then costs 0.17 early and 3.46 late, so the data leads while the swarm is
    // choosing a basin and the geometry closes it out -- which is what the
    // ramp was written to do. A structure that satisfies its constraints is
    // charged nothing either way, so the answer's score is unchanged.
    //
    // Applied on the host, to penBond and penCoord only. Those two params
    // appear nowhere in the kernel except the rule branches, so the clash term
    // -- which is tuned, unnormalised, and works -- is untouched.
    const nOf = (el) => {
        const d = demand.find(x => String(x.element).toUpperCase() === String(el).toUpperCase());
        return d ? d.count : 0;
    };
    let bondSlots = 0, coordCentres = 0;
    for (const w of (o.windows || [])) {
        const nA = nOf(w.a);
        if (!nA) continue;
        const hasCount = Number.isFinite(w.count) && w.count > 0;
        const hasMax = Number.isFinite(w.dmax);
        if (hasCount) {
            bondSlots += nA * w.count;      // one slot per demanded neighbour
            coordCentres += nA;             // the surplus term charges once per centre
        } else if (hasMax) {
            bondSlots += nA;                // nearest-neighbour rule: one charge per centre
            // buildRestraintTables mirrors a bare upper bound, so B is charged too.
            if (w.bothWays !== false && String(w.a).toUpperCase() !== String(w.b).toUpperCase()) {
                bondSlots += nOf(w.b);
            }
        }
    }
    const bondNorm = Math.max(1, bondSlots);
    const coordNorm = Math.max(1, coordCentres);
    params[PARAM.penBond] = (o.penBond ?? SW_DEFAULTS.penBond) / bondNorm;
    params[PARAM.penCoord] = (o.penCoord ?? SW_DEFAULTS.penCoord) / coordNorm;
    // the Shape weight: multiplies penBond for the angles of shaped shells only
    params[PARAM.penGeom] = Number.isFinite(o.shapeWeight) && o.shapeWeight >= 0 ? o.shapeWeight : WY_LIMITS.defaults.shapeWeight;
    if ((o.windows || []).some(w => w && w.geometry)) say(`Shaped shells: angle errors weighted ${params[PARAM.penGeom]} x the bond penalty.`);
    if (bondSlots > 0) {
        say(`Distance restraints charge ${bondSlots} neighbour slot(s) across the cell; ` +
            `penBond is divided by that, so the penalty is per bond and stays commensurate ` +
            `with the correlation instead of swamping it.`);
    }
    params[PARAM.penScale] = SW_DEFAULTS.penRampStart;
    params[PARAM.nGroupsActive] = refl.nGroups;
    
    params[PARAM.centro] = hasInversionAtOrigin(o.setting.sym_ops) ? 1 : 0;
    if (params[PARAM.centro]) {
        say('Centrosymmetric group: F is real, so the kernel skips the imaginary part.');
    }

    params[PARAM.symOff] = 0;
    params[PARAM.tablesOff] = symLen;
    params[PARAM.projOff] = symLen + tabLen;

    bufState = device.createBuffer({
        size: numParticles * SW_STATE_STRIDE,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });

    const bindEntries = [
        { binding: 0, resource: { buffer: bufPos } },
        { binding: 1, resource: { buffer: bufAssign } },
        { binding: 2, resource: { buffer: bufGen } },
        { binding: 3, resource: { buffer: bufStatic } },
        { binding: 5, resource: { buffer: bufGroup } },
        { binding: 6, resource: { buffer: bufState } },
        { binding: 7, resource: { buffer: bufParams } }
    ];
    
    bindEntries.push({ binding: 4, resource: { buffer: bufRefl } });

    const bind = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: bindEntries
    });
    // ...

        /**
         * Enqueues one dispatch - proposal, fitness, and (if isMCMC) the
         * accept/reject test - and returns immediately. No readback, no
         * await: this is what lets the CPU queue up many generations
         * without forcing the GPU to stop and report back on every one.
         * The WebGPU queue is ordered, so a run of these plus the
         * params/bufPos writes ahead of each stays correctly sequenced.
         */
        function dispatchCoords(coords, isMCMC = false) {
            if (isMCMC) mcmcSinceSync++;
            params[PARAM.pad0] = isMCMC ? 1.0 : 0.0;
            device.queue.writeBuffer(bufParams, 0, params);
            if (coords) device.queue.writeBuffer(bufPos, 0, coords);

            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bind);
            pass.dispatchWorkgroups(numParticles);
            pass.end();
            device.queue.submit([enc.finish()]);
        }



        // ONE lost-chain for the whole run, not one per call.
        //
        // device.lost settles at most once, so every `device.lost.then(...)` a
        // call made stayed on its reaction list for the life of the device. At
        // one or two per generation over a long search that is thousands of
        // retained promise objects that can never fire. Built once here and
        // shared; the semantics are identical because the promise is immutable.
        const lostPromise = device.lost.then(info => {
            throw new Error('WebGPU device lost: ' + (info?.message || info?.reason || 'unknown'));
        });
        lostPromise.catch(() => {});

        /**
         * Safely awaits mapAsync against TDR hangs and device loss,
         * without leaking floating promise rejections.
         */
        async function safeMapAsync(buffers) {
            const WATCHDOG_MS = 30000;
            let timer = null;
            
            const guard = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(
                    `The GPU stopped responding (no result for ${WATCHDOG_MS / 1000} s). ` +
                    `This usually means the driver reset the device.`
                )), WATCHDOG_MS);
            });

            // Catch floating rejections in case the race resolves via guard or device.lost
            const mapPromise = Promise.all(buffers.map(b => b.mapAsync(GPUMapMode.READ)));
            mapPromise.catch(() => {}); 

            try {
                await Promise.race([mapPromise, lostPromise, guard]);
            } catch (err) {
                // A LOST RACE CAN STILL LEAVE A BUFFER MAPPED, and that is
                // sticky: mapAsync on an already-mapped buffer rejects, so one
                // watchdog trip used to make every later readback fail for a
                // reason unrelated to the original fault.
                //
                // Promise.all rejects on the first failure but does not cancel
                // the others, and the watchdog does not cancel anything at all,
                // so at this point a buffer may be mapped or still pending.
                // unmap() is the correct handling for both: it releases a mapped
                // buffer and aborts a pending map (whose rejection the catch
                // above already swallows). Guarded individually because a
                // destroyed buffer must not throw out of an error path.
                for (const b of buffers) {
                    try { if (b.mapState !== 'unmapped') b.unmap(); } catch (e) { /* already gone */ }
                }
                throw err;
            } finally {
                if (timer) clearTimeout(timer);
            }
        }




        /**
         * Dispatch, then read back only fit/cc, immediately. This is the
         * old evaluateCoords()'s exact behaviour and return shape, kept for
         * the two callers that need a synchronous answer for one dispatch:
         * quench(), which is a CPU-driven greedy descent and has to see
         * each step's result before proposing the next, and the rare
         * resolution-ramp / reassignment re-score below, which needs a real
         * number to run checkSpread() and recordBest() against right away.
         * Neither is the per-generation hot path this file exists to fix.
         */
        async function evaluateCoordsSync(coords, isMCMC = false) {
            dispatchCoords(coords, isMCMC);

            const enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(bufState, 0, bufStateRead, 0, bufState.size);
            device.queue.submit([enc.finish()]);

            await safeMapAsync([bufStateRead]);
            // UNMAPPED IN A FINALLY. The copy out is plain arithmetic on a
            // fixed-size view, but a buffer left mapped is not a recoverable
            // state: every later map on it rejects, so a single throw here would
            // surface as a cascade of unrelated failures for the rest of the run.
            const out = new Float32Array(numParticles * 2);
            try {
                const stateF32 = new Float32Array(bufStateRead.getMappedRange());
                const S32 = SW_STATE_STRIDE / 4;
                for (let i = 0; i < numParticles; i++) {
                    out[i] = stateF32[i * S32 + 0];               // fit
                    out[numParticles + i] = stateF32[i * S32 + 1]; // cc
                }
            } finally {
                bufStateRead.unmap();
            }
            return out;
        }

        /**
         * The ONE synchronization point for the normal generation loop.
         * Pulls back current AND best-ever positions plus the full particle
         * state - everything CPU-side code (Replica Exchange, best-tracking)
         * needs - in one copy + one pair of mapAsync calls, using the
         * persistent readback buffers rather than allocating new ones.
         */
        async function readStateFromGPU() {
            const enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(bufPos, 0, bufPosRead, 0, bufPos.size);
            enc.copyBufferToBuffer(bufState, 0, bufStateRead, 0, bufState.size);
            device.queue.submit([enc.finish()]);

            await safeMapAsync([bufPosRead, bufStateRead]);

            // UNMAPPED IN A FINALLY, and both of them unconditionally. This is
            // the one synchronisation point of the generation loop, so a throw
            // between the map and the unmap -- a length mismatch in the set()
            // calls below, say -- would leave the readback buffers mapped and
            // every subsequent generation would then fail on mapAsync instead of
            // on whatever actually went wrong.
            try {
                const posF32 = new Float32Array(bufPosRead.getMappedRange());
                positions.set(posF32.subarray(0, totalCoordFloats));
                bestPositions.set(posF32.subarray(totalCoordFloats, totalCoordFloats * 2));

                const range = bufStateRead.getMappedRange();
                const stateF32 = new Float32Array(range);
                const stateU32r = new Uint32Array(range);
                const S32 = SW_STATE_STRIDE / 4;
                let accepted = 0;
                for (let i = 0; i < numParticles; i++) {
                    const b = i * S32;
                    curFit[i]   = stateF32[b + 0];
                    curCC[i]    = stateF32[b + 1];
                    curPen[i]   = stateF32[b + 2];
                    stepSize[i] = stateF32[b + 3];
                    accepted   += stateU32r[b + 6];
                    bestFit[i]  = stateF32[b + 8];
                    bestCC[i]   = stateF32[b + 9];
                    bestPen[i]  = stateF32[b + 10];
                }
                if (mcmcSinceSync > 0) {
                    acceptRate = accepted / (numParticles * mcmcSinceSync);
                }
            } finally {
                // Guarded individually so a failure on the first does not strand
                // the second still mapped.
                try { bufPosRead.unmap(); } catch (e) { /* already gone */ }
                try { bufStateRead.unmap(); } catch (e) { /* already gone */ }
            }
        }

    /* ---- 8. Run ---- */
    // Heavy-atom seeding lived here: it started a fraction of the particles
    // with the heaviest site on a consolidated Harker peak. Removed with the
    // checkbox that drove it. It existed to collapse the hardest part of a
    // GENERAL-POSITION search - finding the heavy atom's three free
    // coordinates - and the Wyckoff route does not have that problem, because
    // the assignment is what fixes the position. `harkerSites` is still
    // accepted and still used, by rankAssignments, to order the assignments
    // before the search; that use is unaffected.


    const results = [];
    const pushedIds = new Set();   // the assignments already in results
    let screenKept = null;         // once the screening has ended: the assignments it sent on to the full search
    let stopped = false;

    // Per-assignment global bests, kept for the whole run: a screened
    // assignment enters the full search with what the screening found.
    // Particles on different assignments are solving different problems, so a
    // single shared best would pull each sub-swarm toward a structure it
    // cannot express.
    const gBestFit = new Float32Array(assignments.length).fill(-Infinity);
    const gBestCC  = new Float32Array(assignments.length).fill(NaN);
    const gBestPen = new Float32Array(assignments.length);   // raw, at weight 1
    const gBestPos = new Float32Array(assignments.length * coordsPerParticle);

    // Best over the WHOLE run, not the current wave. Reporting the wave's own
    // best made the fitness trace saw-tooth downwards: wave 1 holds the
    // most plausible assignments and scores highest, wave 4 holds the least
    // and starts from nothing, so the chart appeared to show the search
    // getting worse when it was simply starting a new problem.
    let runBestFit = -Infinity, runBestCC = NaN;

    for (let wi = 0; wi < waves.length && !stopped; wi++) {
        const wave = waves[wi], generations = wave.generations, restarts = wave.restarts;
        const stageIndex = wave.stage === 'screen' ? wi + 1 : wi + 1 - nScreenWaves;
        const stageCount = wave.stage === 'screen' ? nScreenWaves : nFullWaves;
        let ids = wave.ids.slice();
        // No assignment of this wave has a free coordinate: one evaluation scores it, there is nothing to sample.
        const frozen = !wave.ids.some(A => assignments[A].sites.some(s => wyckoffFreedom(s.w) > 0));
        const assignOf = wave.assignOf;

        for (let i = 0; i < numParticles; i++) {
            const base = i * coordsPerParticle;
            for (let k = 0; k < coordsPerParticle; k++) positions[base + k] = RANDOM();
            projectSites(positions, i, assignOf[i], T);
            curFit[i] = -Infinity; curCC[i] = NaN; curPen[i] = 0;
            stepSize[i] = SW_DEFAULTS.stepInit;
        }
        device.queue.writeBuffer(bufAssign, 0, assignOf);
        let ladders = [];

        /**
         * Builds the replica ladders and hands every chain its temperature.
         *
         * A ladder is `rungs` chains OF THE SAME ASSIGNMENT holding the
         * geometric temperature sequence from tempCold to tempHot. Chains of
         * different assignments are solving different problems in different
         * subspaces and their coordinates are not interchangeable, so an
         * exchange between them would be meaningless - the grouping by
         * assignment is what makes a swap legal.
         *
         * An assignment with a partial ladder left over puts those chains on the
         * COLD end. A partial ladder cannot exchange usefully, so the useful
         * thing for it to do is refine.
         */
        function buildLadders() {
            const byAssign = new Map();
            for (let i = 0; i < numParticles; i++) {
                const A = assignOf[i];
                if (!byAssign.has(A)) byAssign.set(A, []);
                byAssign.get(A).push(i);
            }
            const R = Math.max(2, SW_DEFAULTS.rungs);
            const ratio = Math.pow(SW_DEFAULTS.tempHot / SW_DEFAULTS.tempCold, 1 / (R - 1));
            const rungTemp = Array.from({ length: R },
                (_, r) => SW_DEFAULTS.tempCold * Math.pow(ratio, r));

            const out = [];
            for (const chains of byAssign.values()) {
                let c = 0;
                while (c + R <= chains.length) {
                    const lad = chains.slice(c, c + R);
                    lad.forEach((ci, r) => { tempOf[ci] = rungTemp[r]; });
                    out.push(lad);
                    c += R;
                }
                for (; c < chains.length; c++) tempOf[chains[c]] = rungTemp[0];
            }
            return out;
        }

        /**
         * One exchange sweep over every ladder.
         *
         * Adjacent rungs only, alternating which pairs are tried, which is the
         * standard way to keep the sweep a valid sequence of independent
         * two-body moves rather than a scramble.
         *
         *     P(swap) = min(1, exp[ (beta_cold - beta_hot) (f_hot - f_cold) ])
         *
         * So a hot replica that has found something better than the cold one
         * below it hands the structure down, and the cold replica's worse
         * structure goes up to be knocked about further. Nothing is lost and
         * nothing is duplicated: the two configurations trade places, the
         * temperatures stay with the rungs.
         */
        function exchangeSweep(parity, scale) {
            let tried = 0, taken = 0;
            const energy = i => Number.isFinite(curCC[i]) ? curCC[i] - curPen[i] * scale : curFit[i];
            for (const lad of ladders) {
                for (let r = parity; r + 1 < lad.length; r += 2) {
                    const a = lad[r], b = lad[r + 1];          // a colder than b
                    const fa = energy(a), fb = energy(b);
                    if (!Number.isFinite(fa) || !Number.isFinite(fb)) continue;
                    tried++;
                    const d = (1 / tempOf[a] - 1 / tempOf[b]) * (fb - fa);
                    if (d < 0 && RANDOM() >= Math.exp(d)) continue;
                    taken++;
                    const ba = a * coordsPerParticle, bb = b * coordsPerParticle;
                    for (let k = 0; k < coordsPerParticle; k++) {
                        const t = positions[ba + k];
                        positions[ba + k] = positions[bb + k];
                        positions[bb + k] = t;
                    }
                    let t = curFit[a]; curFit[a] = curFit[b]; curFit[b] = t;
                    t = curCC[a];  curCC[a]  = curCC[b];  curCC[b]  = t;
                    t = curPen[a]; curPen[a] = curPen[b]; curPen[b] = t;
                    // The step size belongs to the RUNG, not to the structure:
                    // it is the move scale that rung's temperature accepts.
                }
            }
            if (tried) swapRate = taken / tried;
        }

        /**
         * One dispatch: coordinates in, score and fitness out.
         *
         * `duringWait` runs after the work is submitted and before the readback
         * is awaited - i.e. in the window where the GPU is busy and the main
         * thread would otherwise be idle. See fillDeviates().
         */
  

        /**
         * Records anything evaluated against the per-assignment best.
         *
         * Separate from the accept/reject test on purpose. A chain may refuse a
         * proposal and that proposal still be the best structure the run has
         * produced; throwing it away because one Markov chain declined to move
         * there would lose answers the search had already found.
         */
        function recordBest(fitArr, coords, scale, forceRecord) {
            for (let i = 0; i < numParticles; i++) {
                const A = assignOf[i], base = i * coordsPerParticle;
                const f = fitArr[i];
                if (!Number.isFinite(f)) continue;
                const cc = fitArr[numParticles + i];
                const rawPen = Number.isFinite(cc) ? (cc - f) / scale : 0;
                // Re-score the archived entry at the current weight before
                // comparing: what is stored came from an older, gentler ramp.
                const gRef = Number.isFinite(gBestCC[A]) ? gBestCC[A] - gBestPen[A] * scale
                                                        : gBestFit[A];
                // FORCED: at full resolution the stored value is not a rival,
                // it is a stale measurement of the SAME coordinates on a
                // smaller reflection set. Comparing them keeps whichever set
                // was easier, and the ramped subset always is -- so a correct
                // full-resolution score loses to the number it was meant to
                // replace, and the ramped one survives to be reported as
                // "full res." That is not a tie-break, it is a unit error.
                if (forceRecord || f > gRef) {
                    gBestFit[A] = f; gBestCC[A] = cc; gBestPen[A] = rawPen;
                    gBestPos.set(coords.subarray(base, base + coordsPerParticle),
                                 A * coordsPerParticle);
                } else if (Number.isFinite(gRef)) {
                    gBestFit[A] = gRef;
                }
            }
        }

        /**
         * Same job as recordBest(), but reading the GPU's per-particle best
         * cache (bestFit/bestCC/bestPen/bestPositions, just filled in by
         * readStateFromGPU()) instead of a single generation's current fit.
         * That cache holds, for each chain, the best structure the GPU ever
         * accepted since the last sync - including ones a later Metropolis
         * step accepted away from - so calling this once per sync recovers
         * exactly what per-generation recordBest() used to catch every
         * generation.
         *
         * bestFit/bestCC/bestPen are stored RAW (weight 1), same as
         * gBestPen, so both sides are re-scored to the CURRENT penScale
         * before comparing - never compare the GPU's raw bestFit straight
         * across, it was written at whatever scale was active when that
         * particular structure was found.
         */
        function updateGlobalBestFromGPU(scale) {
            for (let i = 0; i < numParticles; i++) {
                if (bestFit[i] <= -1e29) continue;   // nothing recorded for this chain yet

                const A = assignOf[i], base = i * coordsPerParticle;
                const cc = bestCC[i], rawPen = bestPen[i];
                const fCandidate = cc - rawPen * scale;
                const gRef = Number.isFinite(gBestCC[A]) ? gBestCC[A] - gBestPen[A] * scale
                                                          : gBestFit[A];
                if (fCandidate > gRef) {
                    gBestFit[A] = fCandidate; gBestCC[A] = cc; gBestPen[A] = rawPen;
                    gBestPos.set(bestPositions.subarray(base, base + coordsPerParticle),
                                 A * coordsPerParticle);
                } else if (Number.isFinite(gRef)) {
                    gBestFit[A] = gRef;
                }
            }
        }

        /**
         * Greedy descent from every assignment's best, once the restarts are done.
         *
         * WHY THE SEARCH CANNOT DO THIS ITSELF. What an assignment stores is the
         * best structure ever PROPOSED for it - and a proposal is accepted or
         * rejected by one chain, at the temperature of the moment, under a
         * partial reflection set. Nothing ever goes back and refines that
         * particular structure. Each restart anneals a fresh set of chains and
         * the winner is whichever anneal happened to finish nearest a minimum,
         * which is why a run could return the right assignment with the sulfate
         * stretched to 1.65 A: the right basin, not the bottom of it.
         *
         * Three things are different here from the search proper:
         *
         *   - T = 0. Only improvements are kept. This is not sampling and makes
         *     no pretence of being; it is the last descent.
         *   - The FINAL objective: every reflection group, full penalty weight.
         *     That is what the results are reported at, so it is what the last
         *     refinement should be against. The stored correlation came from
         *     somewhere along the ramp and is re-measured before anything is
         *     compared to it.
         *   - The step shrinks geometrically to well below the precision the
         *     coordinates are printed at, so the descent actually finishes
         *     rather than rattling around the minimum.
         *
         * Every assignment in the wave is quenched, not only those that survived
         * pruning. The candidate table ranks on R, and quenching some structures
         * and not others would put "did it survive the prune" into that ranking -
         * which is the same bias against high-dimensional assignments that the
         * particle weighting and the late prune point exist to remove.
         */
        /**
         * Re-score every archived best at FULL RESOLUTION, without optimising.
         *
         * The quench needs this before it compares anything, but so does an
         * ABANDONED run: a stored best was scored on whatever ramped subset was
         * active when it was found, and that number is systematically better
         * than the full-resolution one because the subset is easier. Reporting
         * it under a "full res." label is a unit error, not a caveat -- a
         * stopped run showed wR2 = 13.04% for a structure whose real residual
         * was 97.31%.
         *
         * One evaluation dispatch, no MCMC steps, so it costs a fraction of a
         * quench and is affordable on the path where the user has just asked
         * the search to stop.
         *
         * @param {number[]} candidateIds
         * @returns {Promise<void>}
         */
        async function rescoreAtFullResolution(candidateIds) {
            const live = candidateIds.filter(A => Number.isFinite(gBestFit[A]) &&
                                                  Number.isFinite(gBestCC[A]));
            if (!live.length) return;
            params[PARAM.nGroupsActive] = refl.nGroups;
            const scale = SW_DEFAULTS.penRampEnd;
            params[PARAM.penScale] = scale;

            // EVERY CANDIDATE, NOT ONLY THOSE STILL HOLDING CHAINS. An
            // assignment retired by the prune has no particle left, and
            // reading assignOf alone left its best at the score of the easier
            // partial reflection set -- ranked above full-resolution scores.
            const saved = assignOf.slice();
            const archived = new Float32Array(numParticles * coordsPerParticle);
            for (let start = 0; start < live.length; start += numParticles) {
                const chunk = live.slice(start, start + numParticles);
                for (let i = 0; i < numParticles; i++) {
                    const A = chunk[i % chunk.length];
                    assignOf[i] = A;
                    archived.set(
                        gBestPos.subarray(A * coordsPerParticle, (A + 1) * coordsPerParticle),
                        i * coordsPerParticle);
                }
                device.queue.writeBuffer(bufAssign, 0, assignOf);
                const fArch = await evaluateCoordsSync(archived);
                recordBest(fArch, archived, scale, true);   // forced, not compared
            }
            assignOf.set(saved);
            device.queue.writeBuffer(bufAssign, 0, assignOf);
        }

        async function quench(candidateIds) {
            const live = candidateIds.filter(A => Number.isFinite(gBestFit[A]) &&
                                                  Number.isFinite(gBestCC[A]));
            if (!live.length) return;

// Per assignment, not just the leader. Reporting only the best score
            // hides the case that matters: the leader is already converged and
            // eleven others move. Those others are what the R ranking compares.
            // The quench scores every candidate at FULL resolution, so the
            // ramp is over and the whole group list is in play.
            params[PARAM.nGroupsActive] = refl.nGroups;
            const scale = SW_DEFAULTS.penRampEnd;
            params[PARAM.penScale] = scale;

            // RE-MEASURE THE ARCHIVE FIRST, before `before` is taken and before
            // any quenched coordinate is compared against it. Every stored best
            // was scored on a ramped subset; until each is re-scored here, none
            // of them is on the same footing as anything produced below, and
            // `before` would be a snapshot of the wrong quantity -- making the
            // "N improved" line a comparison between two different reflection
            // sets rather than between two structures.
            await rescoreAtFullResolution(candidateIds);

            const before = new Float32Array(assignments.length);
            live.forEach(A => { before[A] = gBestCC[A]; });

            // Spread the chains over the assignments and start every one of them
            // on its own assignment's best. Chains sharing a start diverge
            // immediately, since each draws its own moves.
            for (let i = 0; i < numParticles; i++) assignOf[i] = live[i % live.length];
            device.queue.writeBuffer(bufAssign, 0, assignOf);
            for (let i = 0; i < numParticles; i++) {
                const base = i * coordsPerParticle, gb = assignOf[i] * coordsPerParticle;
                positions.set(gBestPos.subarray(gb, gb + coordsPerParticle), base);
            }

            for (let i = 0; i < numParticles; i++) curFit[i] = gBestFit[assignOf[i]]; const movableOf = assignments.map((_, A) => { const m = [], nS = T.siteCount[A]; for (let s = 0; s < nS; s++) { const pb = (A * T.maxSites + s) * 12; if (T.siteProj[pb] + T.siteProj[pb + 4] + T.siteProj[pb + 8] > 1e-6) m.push(s); } return m; }); const quenchPropose = (i, base, sd) => { const mov = movableOf[assignOf[i]]; proposals.set(positions.subarray(base, base + coordsPerParticle), base); const pick = mov.length > 1 && RANDOM() < 0.75 ? [mov[Math.floor(RANDOM() * mov.length)]] : mov; for (let m = 0; m < pick.length; m++) for (let c = 0; c < 3; c++) { const k = pick[m] * 3 + c, x = positions[base + k] + swGaussian() * sd; proposals[base + k] = x - Math.floor(x); } };

            const steps = SW_DEFAULTS.quenchSteps;
            let interruptedAt = -1;    // the step at which Stop ended the quench, if it did
            for (let q = 0; q < steps; q++) {
                if (o.shouldStop && o.shouldStop()) { stopped = true; interruptedAt = q; break; }
                const t = steps > 1 ? q / (steps - 1) : 1;
                const sd = SW_DEFAULTS.quenchStep0 *
                    Math.pow(SW_DEFAULTS.quenchStep1 / SW_DEFAULTS.quenchStep0, t);

                for (let i = 0; i < numParticles; i++) {
                    const base = i * coordsPerParticle;
                    // One proposal per particle: quenchPropose writes the whole coordinate block (a single
                    // movable site 75 % of the time, every movable site otherwise), so there was never a
                    // second thing to do per coordinate.
                    quenchPropose(i, base, sd);
                    projectSites(proposals, i, assignOf[i], T);
                }

                const fq = await evaluateCoordsSync(proposals);
                recordBest(fq, proposals, scale);
                for (let i = 0; i < numParticles; i++) {
                    const f = fq[i];
                    if (!Number.isFinite(f) || !(f > curFit[i])) continue;
                    const base = i * coordsPerParticle;
                    positions.set(proposals.subarray(base, base + coordsPerParticle), base);
                    curFit[i] = f;
                }

                if (o.onProgress && q % 25 === 0) await new Promise(r => setTimeout(r, 0));
            }

            let moved = 0, biggest = 0, leadBefore = -Infinity, leadAfter = -Infinity;
            for (const A of live) {
                const g = gBestCC[A] - before[A];
                if (g > 5e-5) { moved++; if (g > biggest) biggest = g; }
                if (before[A] > leadBefore) leadBefore = before[A];
                if (gBestCC[A] > leadAfter) leadAfter = gBestCC[A];
            }
            // A quench ended by Stop says so, and draws no conclusion from the steps it did not run.
            const cut = interruptedAt >= 0;
            say((cut ? `Quench interrupted by Stop after ${interruptedAt} of ${steps} step(s): `
                     : 'Quench: ') +
                `${live.length} assignment(s) at full resolution; ` +
                (moved
                    ? `${moved} improved, largest ${(biggest * 100).toFixed(2)} pts of wR2; `
                    : 'none improved; ') +
                (leadAfter - leadBefore > 5e-5
                    ? `best wR2 ${((1 - leadBefore) * 100).toFixed(2)}% -> ${((1 - leadAfter) * 100).toFixed(2)}%.`
                    : cut
                    ? `best wR2 unchanged at ${((1 - leadAfter) * 100).toFixed(2)}%; the coordinates are not fully polished.`
                    : `best wR2 unchanged at ${((1 - leadAfter) * 100).toFixed(2)}%. The coordinates are at the ` +
                      `bottom of their basins, so anything still wrong is the basin, not the polish.`));
        }

        /**
         * A kernel that compiles, dispatches and writes nothing leaves the
         * fitness buffer at zero for every chain. That is not an obvious
         * failure: the ranking still returns candidates, the assignments are
         * still valid Wyckoff choices, and the list looks entirely reasonable -
         * it is just the enumeration order with a correlation of zero attached.
         */
        function checkSpread(fitArr) {
            // A wave whose assignments have no free coordinate (NaCl in Fm-3m: Na 4b, Cl 4a) puts every chain
            // of an assignment on the same structure, so equal scores are the right answer there, not a fault.
            const canVary = !frozen;
            const { lo, hi, finite } = swCheckSpread(fitArr, numParticles, canVary, refl);
            say(`Generation 0 fitness spread ${lo.toFixed(4)} to ${hi.toFixed(4)} ` +
                `across ${finite} chain(s)` + (canVary ? '.' : '; no assignment has a free coordinate, so ' +
                `there is nothing to search and the scores are those of the fixed positions.`));
    }

      for (let restart = 0; restart < restarts && !stopped; restart++) {
        if (restart > 0) {
            // A restart re-seeds the chains but keeps every assignment's
            // global best, so the run accumulates rather than throwing away
            // what it found. The chain states themselves are discarded: they
            // are the end of a cooling schedule and would not move again.
            for (let i = 0; i < numParticles; i++) {
                const base = i * coordsPerParticle;
                for (let k = 0; k < coordsPerParticle; k++) positions[base + k] = RANDOM();
                projectSites(positions, i, assignOf[i], T);
                curFit[i] = -Infinity; curCC[i] = NaN; curPen[i] = 0;
                stepSize[i] = SW_DEFAULTS.stepInit;
            }
            say(`${wave.stage === 'screen' ? 'screening wave' : 'wave'} ${stageIndex}, restart ${restart + 1} of ${restarts}` +
                (Number.isFinite(acceptRate) ? `; acceptance ${(acceptRate * 100).toFixed(0)}%` : '') +
                (Number.isFinite(swapRate) ? `, exchange ${(swapRate * 100).toFixed(0)}%.` : '.'));
        }

        // Each generation is one dispatch of PROPOSALS, so the GPU cost per
        // generation is identical to the swarm it replaced. The extra
        // evaluations of the current state are the few marked below.
let needCurrentEval = true, firstEval = (wi === 0);
        let lastRampLevel = -1;
        // Rebuilt per restart because a prune may have moved chains between
        // assignments, and a ladder that spans two assignments would be
        // exchanging structures between incompatible subspaces.
        ladders = buildLadders();
        
        const S32 = SW_STATE_STRIDE / 4;
        const stateData = new ArrayBuffer(numParticles * SW_STATE_STRIDE);
        const stateF32 = new Float32Array(stateData);
        const stateU32 = new Uint32Array(stateData);

        const syncStateToGPU = () => {
            for (let i = 0; i < numParticles; i++) {
                const b = i * S32;
                stateF32[b + 0] = curFit[i];
                stateF32[b + 1] = curCC[i];
                stateF32[b + 2] = curPen[i];
                stateF32[b + 3] = stepSize[i];
                stateF32[b + 4] = tempOf[i];
                stateU32[b + 5] = Math.floor(RANDOM() * 4294967296);
                stateU32[b + 6] = 0;
                // Reset the GPU's per-particle best cache. Safe to reset here
                // because every call site harvests it (updateGlobalBestFromGPU)
                // before calling syncStateToGPU() - see readStateFromGPU()'s
                // callers below. A fresh block of generations starts a fresh
                // cache.
                stateF32[b + 8]  = -1e30;  // bestFit: "nothing recorded yet"
                stateF32[b + 9]  = 0;      // bestCC
                stateF32[b + 10] = 0;      // bestPen
                stateF32[b + 11] = 0;      // bestPad
            }
            device.queue.writeBuffer(bufState, 0, stateData);
            device.queue.writeBuffer(bufPos, 0, positions);
            // The kernel's accept counters were just zeroed, so the window the
            // acceptance rate is measured over restarts here too.
            mcmcSinceSync = 0;
        };
        syncStateToGPU();

        if (wi === 0 && restart === 0) {
            const R = Math.max(2, SW_DEFAULTS.rungs);
            say(`Replica exchange: ${ladders.length} ladder(s) of ${R} rungs, ` +
                `T ${SW_DEFAULTS.tempCold} to ${SW_DEFAULTS.tempHot}, ` +
                `swapping every ${SW_DEFAULTS.swapEvery} step(s).`);
        }

        // Start with one queued generation and measure drains. Keep bursts
        // short independently of the replica-exchange interval; draining does
        // not change particle states, best caches or the exchange schedule.
        let drainEvery = 1, pendingGenerations = 0, burstStart = performance.now();
        // The run's one device-lost chain (lostPromise), not a new reaction on device.lost for every restart.
        async function drainComputeQueue() {
            let timer;
            try {
                await Promise.race([
                    device.queue.onSubmittedWorkDone(),
                    lostPromise,
                    new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Wyckoff GPU queue timed out; reduce particles or the reflection range.')),5000);})
                ]);
                const elapsed = Math.max(1,performance.now()-burstStart);
                drainEvery = Math.max(1,Math.min(10,Math.floor(150 * pendingGenerations / elapsed)));
            } finally { if(timer)clearTimeout(timer); }
            pendingGenerations=0; burstStart=performance.now();
            await new Promise(resolve=>setTimeout(resolve,0));
        }
        for (let gen = 0; gen < generations; gen++) {
            if (o.shouldStop && o.shouldStop()) { stopped = true; break; }

            const t = generations > 1 ? gen / (generations - 1) : 1;

            const rampLevel = Math.min(SW_DEFAULTS.rampSteps - 1,
                Math.floor(t * SW_DEFAULTS.rampSteps));
                
            params[PARAM.nGroupsActive] = rampedGroupCount(
                refl.nGroups, rampLevel, SW_DEFAULTS.rampSteps - 1,
                o.rampStart ?? SW_DEFAULTS.rampStart, o.rampFull ?? SW_DEFAULTS.rampFull);
            if (rampLevel !== lastRampLevel) { lastRampLevel = rampLevel; needCurrentEval = true; }

            const scale = SW_DEFAULTS.penRampStart +
                t * (SW_DEFAULTS.penRampEnd - SW_DEFAULTS.penRampStart);
            params[PARAM.penScale] = scale;

            if (needCurrentEval) {
                // Rare - a resolution-ramp step or a post-prune reassignment,
                // not every generation - so a synchronous round trip here is
                // not the cost this file exists to remove. dispatchCoords()
                // re-scores the CURRENT GPU state under the objective that
                // just changed; readStateFromGPU() pulls that back AND
                // harvests whatever the per-particle best cache accumulated
                // during the generations since the last sync, so nothing
                // found in that window is lost to the reset syncStateToGPU()
                // is about to do.
                dispatchCoords(null, false);
                await readStateFromGPU();
                if (firstEval) { checkSpread(curFit); firstEval = false; }
                updateGlobalBestFromGPU(scale);
                // The freshly re-measured CURRENT state, packed the way
                // recordBest() expects, so it too is tested against gBestPos:
                // the GPU cache only tracks MCMC accepts, and this state was
                // just measured outside that path.
                const f0 = new Float32Array(numParticles * 2);
                f0.set(curFit, 0);
                f0.set(curCC, numParticles);
                recordBest(f0, positions, scale);
                syncStateToGPU();
                needCurrentEval = false;
            }
            // Nothing can move: every site of every assignment here is a fixed point. The structure has just been
            // scored and recorded; the full-resolution re-score after the restarts is what gets reported.
            if (frozen) break;

            /* ---- GPU-resident MCMC dispatch: enqueue and move on ---- */
            dispatchCoords(null, true);

            pendingGenerations++;
            const atSwap = ladders.length && (gen + 1) % SW_DEFAULTS.swapEvery === 0;
            if (!atSwap && pendingGenerations >= drainEvery) await drainComputeQueue();

            if (atSwap) {
                // The ONE synchronization point for a normal generation. The
                // GPU has been proposing, accepting, and caching its own
                // per-particle best for up to swapEvery generations; pull
                // that back now, fold it into gBestPos, do the CPU-side
                // Replica Exchange swap, then push the (possibly swapped)
                // state back down with a freshly reset best cache.
                await readStateFromGPU();
                updateGlobalBestFromGPU(scale);
                pendingGenerations=0; burstStart=performance.now();
                exchangeSweep(((gen + 1) / SW_DEFAULTS.swapEvery) % 2, scale);
                syncStateToGPU();
            }

            // Successive halving. Most assignments are visibly hopeless within
            // a few tens of generations, and the budget is far better spent on
            // the few that are not.
            //
            // Pruned once per WAVE, not once per restart. `ids` persists across
            // restarts, so a per-restart prune compounds: on PbSO4 it went
            // 35 -> 18 -> 9 -> 5 -> 4 over the first four restarts of ten, and
            // the field was decided before any restart had a chance to
            // converge. Worse, it is biased - an assignment with eleven free
            // parameters needs longer to look good than one with six, so the
            // flexible ones, which include the right answer for anything but
            // the simplest structure, are retired first.
            const pruneAt = Math.max(20, Math.round(generations * 0.45));
            if (restart === 0 && gen > 0 && gen === pruneAt && ids.length > 4) {
                // gBestFit is only as fresh as the last sync, and pruneAt has
                // no reason to land on a swapEvery boundary. Force one now
                // rather than prune on stale numbers - up to swapEvery - 1
                // generations of "which assignments are hopeless" would
                // otherwise be missing from the decision.
                if (!atSwap) {
                    await readStateFromGPU();
                    updateGlobalBestFromGPU(scale);
                }
                const keep = pruneAssignments(ids, gBestFit, 0.5, 4);
                if (keep.length < ids.length) {
                    ids = keep;
                    // Reallocate by dimension, not round-robin. This is where the
                    // budget finally becomes generous - half the assignments have
                    // just retired - so distributing it uniformly here would undo
                    // the weighting at the moment it matters most.
                    const fresh = weightedAssign(ids, numParticles, minPer, dims);
                    for (let i = 0; i < numParticles; i++) {
                        const A = fresh[i];
                        if (assignOf[i] === A) continue;
                        assignOf[i] = A;
                        const base = i * coordsPerParticle;
                        // A reassigned chain starts fresh: its state belongs to a
                        // different subspace and is not a point of the new one.
                        for (let k = 0; k < coordsPerParticle; k++) {
                            positions[base + k] = RANDOM();
                        }
                        projectSites(positions, i, A, T);
                        stepSize[i] = SW_DEFAULTS.stepInit;
                        curFit[i] = -Infinity; curCC[i] = NaN; curPen[i] = 0;
                    }
                    device.queue.writeBuffer(bufAssign, 0, assignOf);
                    // Push the reassigned chains' fresh random coordinates to
                    // the GPU immediately. needCurrentEval alone is not
                    // enough: the next needCurrentEval dispatch passes
                    // coords=null and would otherwise re-score whatever
                    // stale, pre-reassignment coordinates are still sitting
                    // in bufPos instead of these.
                    syncStateToGPU();
                    // Those chains have no energy for their new subspace, so the
                    // next generation has to measure one before it can test
                    // anything against it.
                    needCurrentEval = true;
                    ladders = buildLadders();
                    say(`gen ${gen}: ${ids.length} assignment(s) still in contention.`);
                }
            }

            if (o.onProgress && (gen % 10 === 0 || gen === generations - 1)) {
                let best = -Infinity, bestA = -1;
                for (const a of ids) if (gBestFit[a] > best) { best = gBestFit[a]; bestA = a; }
                if (best > runBestFit) {
                    runBestFit = best; runBestCC = gBestCC[bestA];
                }

                // Hand out the running best as sites, so the caller can rebuild
                // the calculated and difference maps as the search proceeds.
                // Watching those two panes converge is how a wrong atom shows
                // itself - a correlation climbing on its own says only that
                // something is improving, not what.
                // zn is the atomic number; x, y, z are fractional coordinates.
                // Naming both "z" is how the two get silently swapped.
                let bestSites = null;
                if (bestA >= 0) {
                    const A = assignments[bestA];
                    const gb = bestA * coordsPerParticle;
                    bestSites = A.sites.map((st, si) => ({
                        element: st.element,
                        zn: st.z,
                        multiplicity: st.w.multiplicity,
                        wyckoff: `${st.w.multiplicity}${st.w.letter}`,
                        siteSymmetry: st.w.site_symmetry,
                        x: gBestPos[gb + si * 3],
                        y: gBestPos[gb + si * 3 + 1],
                        z: gBestPos[gb + si * 3 + 2]
                    }));
                }
                o.onProgress({ wave: stageIndex, waves: stageCount, stage: wave.stage, generation: gen,
                               generations, restart: restart + 1, restarts,
                               // Of this Z's whole plan, screening and full search together.
                               fraction: Math.min(1, (doneCost + restart * generations + gen) / Math.max(1, totalCost)),
                               // Whether the chains are moving at all. Without
                               // it a stuck run and a working one look the same
                               // from outside: both report a fitness that is not
                               // going up.
                               acceptRate, swapRate,
                               // `best` is the run's best so far, so the trace
                               // only ever climbs; `waveBest` is this wave's own.
                               best: runBestFit, waveBest: best,
                               cc: runBestCC, active: ids.length,
                               assignment: bestA >= 0
                                   ? assignments[bestA].sites.map(x => `${x.element} ${x.w.multiplicity}${x.w.letter}`).join(', ')
                                   : null,
                               bestSites });
                await new Promise(r => setTimeout(r, 0));
            }
        }

      }

        // Whether the stop came during the generations and restarts: the quench below
        // polls Stop too and sets `stopped`, but a wave stopped there was fully searched.
        const searchCut = stopped;
        if (!stopped && wave.stage === 'screen') {
            await rescoreAtFullResolution(wave.ids);
        } else if (!stopped) {
            await quench(waves[wi].ids);
        } else {
            // ABANDONED, BUT STILL MEASURED. Skipping the quench is right --
            // the user asked it to stop and the quench is the expensive part --
            // but skipping the re-score meant the figure reported for a stopped
            // run was whatever ramped subset happened to be active, presented as
            // full resolution. The scores are what the caller ranks and reports;
            // they have to be on one footing whether the run finished or not.
            await rescoreAtFullResolution(waves[wi].ids);
            say('Stopped: re-scored the best of each assignment at full ' +
                'resolution before reporting, so the figures below are ' +
                'comparable with a completed run. No quench was run, so the ' +
                'coordinates are not polished.');
        }

        doneCost += generations * restarts;
        // A search wave cut short by Stop had only part of its search: it ranks with the
        // screened-only assignments (as not fully searched), not ahead of them as if complete.
        // One stopped in its quench had all of it.
        if (wave.stage === 'search') pushResults(wave.ids, searchCut);

        // The screening is over: the best go on, in the order of their scores.
        if (!stopped && wave.stage === 'screen' && wi === nScreenWaves - 1) {
            const ranked = assignments.map((_, A) => A)
                .filter(A => Number.isFinite(gBestCC[A]))
                .sort((a, b) => (gBestCC[b] - gBestPen[b]) - (gBestCC[a] - gBestPen[a]));
            const kept = ranked.slice(0, keepCount);
            screenKept = new Set(kept);
            if (!kept.length) throw new Error('The screening produced no finite score for any assignment.');
            say(`Screening done:${ranked.length} assignment(s) scored at full resolution; the best ${kept.length} ` +
                `(wR2 ${((1 - gBestCC[kept[0]]) * 100).toFixed(1)}% to ${((1 - gBestCC[kept[kept.length - 1]]) * 100).toFixed(1)}%) ` +
                `go on to the full search.`);
            waves.push(...stageWaves(kept, 'search'));
        }
        // A Stop that came while nothing polled it (a re-score, or a quench with nothing to
        // polish) ends the run here, not at the first generation of the next wave. After the
        // last wave there is nothing left to skip: the run is complete, not stopped.
        if (!stopped && wi < waves.length - 1 && o.shouldStop && o.shouldStop()) stopped = true;
    }
    // Stopped before every assignment had its full search -- during the
    // screening, or during an early full-search wave with the screened winners
    // still queued for a later one: their screening scores, re-scored at full
    // resolution, are all there is, and they stay in the list, marked as not
    // fully searched, rather than vanishing because the user pressed Stop.
    if (nScreenWaves && (stopped || !results.length)) {
        const before = results.length;
        // once the screening has ended, only the assignments it kept: those it ranked out stay out
        pushResults(assignments.map((_, A) => A).filter(A => !pushedIds.has(A) && (!screenKept || screenKept.has(A))), true);
        if (results.length > before) {
            say(`${results.length - before} assignment(s) kept with their screening scores only: the run was ` +
                `stopped before their full search.`);
        }
    }

    function pushResults(list, screenedOnly = false) {
        for (const A of list) {
            if (!Number.isFinite(gBestFit[A]) || gBestFit[A] <= -Infinity) continue;
            pushedIds.add(A);
            // The reported penalty is the RAW one, at weight 1. Reporting it at
            // whatever the ramp happened to reach makes two candidates recorded
            // at different moments incomparable, and makes the number depend on
            // a tuning constant rather than on the structure.
            results.push({ assignIdx: A, score: gBestCC[A] - gBestPen[A],
                           cc: Number.isFinite(gBestCC[A]) ? gBestCC[A] : gBestFit[A],
                           penalty: Number.isFinite(gBestCC[A]) ? gBestPen[A] : 0,
                           coords: gBestPos.slice(A * coordsPerParticle,
                                                  (A + 1) * coordsPerParticle),
                           screenedOnly });
        }
    }

    /* ---- 9. Report ---- */
    // Ranked by the fitness alone - the agreement between the observed and
    // calculated intensities, which is the quantity that actually means
    // something.
    //
    // The penalty weights are arbitrary: 0.05 per clash, 0.02 per Angstrom, no
    // more principled than any other pair of numbers. They earn their place
    // inside the search, where they keep particles away from nonsense and cost
    // nothing if slightly wrong, but ranking on them would let an arbitrary
    // constant decide which structure is reported. Distance windows are
    // enforced afterwards as a filter, which needs no weight at all.
    // Fully searched assignments first: a screening score (a stopped run's
    // queued assignments) is a shorter search, not a rival on equal terms.
    results.sort(swResultOrder);
    // More than the UI shows. Chemistry filtering happens in the caller, where
    // the contact code lives, and filtering a list of five can leave one.
    const topN = o.topN ?? SW_DEFAULTS.topN;
    const top = results.slice(0, topN).map(r => {
        const A = assignments[r.assignIdx];
        const sites = A.sites.map((s, si) => ({
            element: s.element,
            wyckoff: `${s.w.multiplicity}${s.w.letter}`,
            multiplicity: s.w.multiplicity,
            siteSymmetry: s.w.site_symmetry,
            // Occupancy is 1.0 and the multiplicity comes from the Wyckoff
            // letter. Scaling occupancy by mult/order - which a general-position
            // model needs - would double-count here.
            occupancy: 1.0,
            // Carried out so a downstream coordinate refinement can rebuild
            // the structure factor and stay on the subspace without having to
            // re-derive either. `zn` is the ATOMIC NUMBER and x, y, z are
            // fractional coordinates - naming both "z" is how the two get
            // silently swapped, so they are never both called z here.
            zn: s.z,
            w: s.w,
            x: r.coords[si * 3], y: r.coords[si * 3 + 1], z: r.coords[si * 3 + 2]
        }));
        const nFreeParams = A.sites.reduce((n, s) => n + wyckoffFreedom(s.w), 0);
        const restr = swRestraintObservations(restraints, A.sites);
        const nEff = (refl.leverage && refl.leverage.nEff) || 0;
        return { cc: r.cc, score: r.score, penalty: r.penalty, assignment: A.sites.map(s => `${s.element} ${s.w.multiplicity}${s.w.letter}`).join(', '),
                 harkerResidual: A.harkerResidual, sites, nFreeParams,
                 // True when the run was stopped before this assignment had its
                 // full search: the score is the screening's, or that of the part
                 // of the full search it had, at full resolution.
                 screenedOnly: !!r.screenedOnly,
                 // What this candidate's score actually rests on. Carried per
                 // candidate because nFreeParams is per candidate; nEff is a
                 // property of the data and is the same for all of them.
                 nEff, nRestraints: restr.count, restraintDetail: restr.detail,
                 obsPerParam: nFreeParams > 0
                     ? (nEff + restr.count) / nFreeParams : Infinity };
    });

    // ------------------------------------------------------------------
    //  CAN THIS DATA RANK ANYTHING?
    //
    //  Asked here, once, before the table is presented as a result. A model
    //  with more free parameters than effective observations reproduces them
    //  exactly whatever the structure, so every candidate scores ~1 and the
    //  ordering between them is noise. The search cannot notice this from the
    //  inside: a perfect score looks like success, and reporting the
    //  winner of a meaningless ordering is worse than reporting no winner,
    //  because only one of the two is believed.
    //
    //  A REFUSAL, NOT A FILTER. The candidates are still returned -- they may
    //  be the right answer, and the coordinates are still worth looking at --
    //  but `ranked` says the ordering carries no weight, so the caller states
    //  that instead of presenting a best.
    // ------------------------------------------------------------------
    // ------------------------------------------------------------------
    //  CROSS-CHECK THE WINNER'S FITNESS ON THE CPU.
    //
    //  Two numbers that must agree. They come from the same uploaded arrays by
    //  two independent routes, so a disagreement localises the fault to the
    //  kernel, the state read-back, or the buffers -- and an agreement rules
    //  all three out, which is just as useful when the search and the
    //  refinement disagree and only one of them can be wrong.
    //
    //  f32 in the kernel against f64 here, over sums that can span many orders
    //  of magnitude, so the tolerance is loose. It is sized to catch a
    //  DIFFERENT QUANTITY, not a rounding difference: two different figures
    //  of merit for the same structure are nowhere near 1e-3 apart.
    // ------------------------------------------------------------------
    let cpuCheck = null;
    if (top.length && results.length) {
        try {
            const best = results[0];
            const cpu = swFitnessOnCpu({
                coords: best.coords,
                // Same row the kernel reads: (A * siteStride + s) * 12, with
                // siteStride the host's allocation width, not the clamped one.
                siteProj: T.siteProj,
                projBase: best.assignIdx * T.maxSites * 12,
                nSites: T.maxSites,
                // genPack is one flat table, assignment A occupying
                // [A*nTot, (A+1)*nTot) -- the same `gBase = A * params.nTot`
                // the kernel computes. Sliced the same way rather than
                // re-derived, so an error in the layout would show up as a
                // disagreement instead of being reproduced identically here.
                genPack: T.genPack.subarray(best.assignIdx * T.nTot,
                                            (best.assignIdx + 1) * T.nTot),
                symPacked, groupMeta: refl.groupMeta, reflPack: refl.reflPack,
                fTab: ftab.table, nElem: ftab.nElem,
                nGroups: refl.nGroups, stride: refl.groupStride
            });
            const gpu = best.cc;
            cpuCheck = { gpu, cpu, delta: Math.abs(gpu - cpu) };
            if (Number.isFinite(cpu) && Number.isFinite(gpu)) {
                if (cpuCheck.delta > 1e-3) {
                    say(`FITNESS CROSS-CHECK FAILED: the kernel returned ` +
                        `${gpu.toFixed(4)} (wR2 ${((1 - gpu) * 100).toFixed(2)}%) and the same ` +
                        `arrays recomputed on the CPU give ${cpu.toFixed(4)} ` +
                        `(wR2 ${((1 - cpu) * 100).toFixed(2)}%). They should agree to 1e-3. ` +
                        `The reported figure of merit is not the residual of this structure ` +
                        `-- suspect a stale swarm_reflection.wgsl, or a changed state layout.`);
                } else {
                    say(`Fitness cross-check OK: kernel ${gpu.toFixed(4)}, CPU ${cpu.toFixed(4)}.`);
                }
            }
        } catch (e) {
            say(`Fitness cross-check could not run: ${e && e.message}.`);
        }
    }

    const lev = refl.leverage || { nEff: 0, nGroups: refl.nGroups, top: [], share: 0 };
    const worstRatio = top.length
        ? Math.min(...top.map(t => t.obsPerParam)) : Infinity;
    const ranked = !(worstRatio < WY_WITHHOLD_OBS_PER_PARAM);
    const thin = worstRatio < WY_MIN_OBS_PER_PARAM;

    if (lev.nEff > 0 && lev.nEff < lev.nGroups * 0.5) {
        say(`Effective observations ${lev.nEff.toFixed(1)} out of ${lev.nGroups} groups: ` +
            `the fitness is weighted, so a group counts for its share of the ` +
            `weighted variance, not for being in the list.`);
        if (lev.top.length) {
            // A group has no single hkl (it may hold several overlapped reflections), so it is named by its d.
            say(`  ${lev.top.slice(0, 3).map(t => `d ${Number.isFinite(t.d) ? t.d.toFixed(3) : '?'} A ${(100 * t.share).toFixed(0)}%`).join(', ')}` +
                ` -- top three carry ${(100 * lev.share).toFixed(0)}% of it.`);
        }
    }
    if (top.length && top[0].nRestraints > 0) {
        say(`Restraints add ${top[0].nRestraints} pseudo-observation(s) to the ` +
            `${lev.nEff.toFixed(1)} from the pattern.`);
    }

    if (ranked && thin && top.length) {
        say(`THIN DATA. ${top[0].nFreeParams} free parameter(s) against ` +
            `${(lev.nEff + top[0].nRestraints).toFixed(1)} effective observation(s) -- ` +
            `${top[0].obsPerParam.toFixed(2)} per parameter. The ranking below is kept, ` +
            `because a correct structure can and does appear at this ratio, but the gap ` +
            `between the leading candidates carries little weight: check the chemistry ` +
            `and the refinement wR before accepting one.`);
    }
    if (!ranked && top.length) {
        say(`RANKING WITHHELD. The best candidate has ${top[0].nFreeParams} free ` +
            `parameter(s) against ${(lev.nEff + top[0].nRestraints).toFixed(1)} ` +
            `effective observation(s) -- ${top[0].obsPerParam.toFixed(2)} per parameter, ` +
            `below the ${WY_WITHHOLD_OBS_PER_PARAM} at which the model can reproduce ` +
            `every observation exactly whatever the structure. ` +
            `Every candidate will score near 1 here regardless of whether it is right. ` +
            `The list below is unordered: treat it as candidates to test, not as a result.`);
        say(`  To rank these: extract more reflections (the high-angle overlaps ` +
            `whose sigma exceeds their own value carry almost no weight), or add ` +
            `distance constraints, which count as observations.`);
    } else {
        say(top.length ? `Best score ${top[0].score.toFixed(4)} (wR2 ${((1 - top[0].cc) * 100).toFixed(2)}%) for ${top[0].assignment}.`
                       : 'No candidate produced a finite score.');
    }
    return { candidates: top, all: results.length, assignments: assignments.length,
             // False when the data cannot support an ordering; the caller must
             // not present candidates[0] as "the" answer in that case.
             ranked, thin, leverage: lev,
             minObsPerParam: WY_WITHHOLD_OBS_PER_PARAM,
             cautionObsPerParam: WY_MIN_OBS_PER_PARAM,
             // {gpu, cpu, delta} or null. Carried out so the report can state
             // that the number it prints was independently reproduced, rather
             // than leaving the reader to trust it.
             cpuCheck,
             // How many the solver kept, so the caller can say so rather than
             // leaving the user to wonder why the table is shorter than the
             // number of assignments searched.
             kept: top.length, topN,
             // The clash floors the search actually enforced, so the caller's
             // filter can reject on the same numbers instead of its own.
             floors: restraints.floors,
             overallB, route: obs.route, reflections: obs.rows.length,
             groups: refl.nGroups, stopped, log,
             // The seed this search ran from (null when it was unseeded): with it, and these settings, the turn
             // comes out the same.
             seed: swSeed(),
             // The caller has to group the reflections the same way to count
             // independent observations for a significance test; handing back
             // the tolerance keeps the two from drifting apart.
             overlapTol: refl.overlapTol,
             // Kept so the caller can compute an R factor for whichever
             // candidate is selected, without re-normalising the file.
             obsRows: obs.rows, demand };
    } finally {
        // Guarded individually: a throw before the later buffers were created
        // leaves those undefined, and a cleanup that itself throws would mask
        // the error that caused it.
        for (const b of [bufGen, bufStatic, bufRefl, bufGroup, bufPos, bufAssign,
                         bufState, bufPosRead, bufStateRead, bufParams]) {
            if (b) { try { b.destroy(); } catch (e) {} }
        }
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SHARKO_SWARM_WYCKOFF_VERSION, runWyckoffSearch, swPackReflections, swScatteringTable,
                       swMaxGenAtoms, rampedGroupCount, swSetSeed, swSeed, swRng, swCheckSpread, swResultOrder };
}
