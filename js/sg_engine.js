

(function (root) {
    'use strict';

    if (!root.SG_DATABASE) {
        throw new Error('SG_ENGINE: SG_DATABASE must be loaded before sg_engine.js');
    }
    const DB = root.SG_DATABASE.space_groups;

    
    // 1. Point-group -> Laue-class map (the 11 centrosymmetric Laue groups).
    //    Source: International Tables Vol. A, Table 3.2.1.4.
    
    const POINT_GROUP_TO_LAUE = {
        '1':    '-1',   '-1':   '-1',
        '2':    '2/m',  'm':    '2/m',  '2/m':  '2/m',
        '222':  'mmm',  'mm2':  'mmm',  'mmm':  'mmm',
        '4':    '4/m',  '-4':   '4/m',  '4/m':  '4/m',
        '422':  '4/mmm','4mm':  '4/mmm','-42m': '4/mmm','4/mmm':'4/mmm',
        '3':    '-3',   '-3':   '-3',
        '32':   '-3m',  '3m':   '-3m',  '-3m':  '-3m',
        '6':    '6/m',  '-6':   '6/m',  '6/m':  '6/m',
        '622':  '6/mmm','6mm':  '6/mmm','-62m': '6/mmm','6/mmm':'6/mmm',
        '23':   'm-3',  'm-3':  'm-3',
        '432':  'm-3m', '-43m': 'm-3m', 'm-3m': 'm-3m',
        // Same classes under the other labels in use (cctbx writes -6m2 for
        // 187-190). Without them the group has no Laue class and the HKL
        // generator returns nothing at all.
        '-4m2': '4/mmm', '-6m2': '6/mmm',
        '312': '-3m', '321': '-3m', '31m': '-3m', '3m1': '-3m', '-31m': '-3m', '-3m1': '-3m'
    };
    const LAUE_LABELS = new Set(Object.values(POINT_GROUP_TO_LAUE));

    /** Laue class of a DB entry: the point-group map first, then the JSON's own field. */
    function laueOf(sgEntry) {
        return POINT_GROUP_TO_LAUE[sgEntry.point_group]
            || (LAUE_LABELS.has(sgEntry.laue_class) ? sgEntry.laue_class : null);
    }

    // The 'system' in the main thread's old code used 'rhombohedral' as a
    // distinct bucket; the cctbx JSON keeps them all under 'trigonal'. The
    // downstream HKL generator branches on system name, so preserve the
    // distinction for R-centred groups.
    function deriveSystem(record) {
        const cs = record.crystal_system;
        if (cs !== 'trigonal') return cs;
        const sym = record.standard_symbol || '';
        return sym.trim().charAt(0).toUpperCase() === 'R' ? 'rhombohedral' : 'trigonal';
    }

    // 2. Symbol normalisation.
    //    The user may type "P 21 21 21", "P212121", "p 2_1 2_1 2_1",
    //    "Fd-3m", "Fd3m", "P63/mmc", "R -3 c :H", etc. Strip everything
    //    that doesn't carry meaning and uppercase the first char of each
    //    "word" for matching purposes.
    function normSymbol(s) {
        if (typeof s != 'string') return '';
        return s
            .replace(/_/g, '')             // 2_1 -> 21
            .replace(/\s+/g, '')           // drop spaces
            .replace(/:[a-zA-Z0-9]+$/, '') // drop :H / :R / :1 / :2 origin tags
            .toUpperCase();
    }

    // Rhombohedral-axes (":R") settings are not supported: the app's
    // d-spacing math and lattice UI assume hexagonal axes for R groups,
    // and the :R reflection conditions differ from :H. They are therefore
    // never indexed; resolve() maps ":R" input to the hexagonal setting
    // with a console warning.
    function isRhombAxesSetting(setting) {
        const sym = (setting && setting.symbol) ? String(setting.symbol) : '';
        const hall = (setting && setting.hall) ? String(setting.hall) : '';
        return /:R$/i.test(sym.replace(/\s+/g, '')) || hall.indexOf('*') !== -1;
    }

    // "Short" Hermann-Mauguin symbol: drop positions that are just "1".
    //   "P 1 21/c 1"   -> "P 21/c"   -> normalised "P21/C"
    //   "P 1 2 1"      -> "P 2"      -> "P2"
    //   "Fd-3m"        -> "Fd-3m"    (no spaces; returned unchanged)
    // Input may or may not have spaces; we work from whatever we've got.
    function shortSymbol(raw) {
        if (typeof raw !== 'string') return '';
        const s = raw.replace(/_/g, '').replace(/:[a-zA-Z0-9]+$/, '');
        // If the symbol has interior spaces, treat them as position delimiters
        // and drop any position that is exactly "1".
        if (/\s/.test(s.trim())) {
            const parts = s.trim().split(/\s+/);
            const kept = [parts[0]];  // centring letter
            for (let i = 1; i < parts.length; i++) {
                if (parts[i] !== '1') kept.push(parts[i]);
            }
            return kept.join('').toUpperCase();
        }
        // No spaces: nothing to shorten safely.
        return s.toUpperCase();
    }

    // The cctbx standard_symbol has embedded spaces (e.g. "P 21 21 21");
    // keep a pre-computed index for fast lookups.
    const BY_NUMBER = {};          // number -> primary setting record
    const BY_SYMBOL = new Map();   // normalised symbol -> setting record
    const BY_HALL   = new Map();   // normalised hall -> setting record

    function pickPrimarySetting(sgEntry) {
        // The setting whose symbol IS the group's standard symbol first
        // ("P 1 21/c 1" -> P121/c1, "P b a n :1" -> Pban:1). The qualifier
        // test below alone took the first description starting with "b":
        // b3 (P121/a1) for 14, b2 (A12/m1) for 12, and "bca" (Pcna:1) for
        // 50, so a number or a short symbol named another cell choice.
        const settings = (sgEntry.settings || []).filter(s => !isRhombAxesSetting(s));
        const full = t => String(t || '').replace(/\s+/g, '').toUpperCase();
        let s = settings.find(x => full(x.symbol) === full(sgEntry.standard_symbol));
        if (s) return s;
        s = settings.find(x => x.description === 'standard');
        if (s) return s;
        // cctbx qualifiers are "b1", "-b2", "c1" and so on -- the letter is
        // the unique axis. The old test was `=== 'b'`, which never matched
        // anything, so monoclinic groups silently fell through to whichever
        // setting happened to sort first.
        s = settings.find(x => /^-?b/i.test(x.description || ''));
        if (s) return s;
        return settings[0];
    }

    function buildRecord(sgEntry, setting) {
        const laue = laueOf(sgEntry);
        if (!laue) {
            // Should not happen for the 230 standard groups, but be defensive.
            console.warn('SG_ENGINE: unknown point group', sgEntry.point_group,
                         'for SG', sgEntry.number);
        }
        return {
            number: sgEntry.number,
            symbol: setting.symbol,
            standard_symbol: sgEntry.standard_symbol,
            setting_description: setting.description,
            hall: setting.hall,
            system: deriveSystem(sgEntry),
            laue_class: laue,
            point_group: sgEntry.point_group,
            centering: (setting.symbol || '').charAt(0).toUpperCase(),
            centrosymmetric: !!sgEntry.centrosymmetric,
            reflection_conditions: setting.reflection_conditions || {},
            sym_ops: setting.sym_ops || null,
            centring_translations: setting.centring_translations || null
        };
    }

    (function buildIndices() {
        Object.keys(DB).forEach(key => {
            const sgEntry = DB[key];
            const primary = pickPrimarySetting(sgEntry);
            if (!primary) return;
            const primaryRec = buildRecord(sgEntry, primary);
            BY_NUMBER[sgEntry.number] = primaryRec;

            // Index every setting of every group by its symbol, Hall name,
            // AND the short-form symbol ("P 1 21/c 1" -> "P21/C").
            (sgEntry.settings || []).forEach(setting => {
                if (isRhombAxesSetting(setting)) return;  // never index :R settings
                const rec = buildRecord(sgEntry, setting);
                const sKey = normSymbol(setting.symbol);
                if (sKey && !BY_SYMBOL.has(sKey)) BY_SYMBOL.set(sKey, rec);
                const shortKey = normSymbol(shortSymbol(setting.symbol));
                if (shortKey && !BY_SYMBOL.has(shortKey)) BY_SYMBOL.set(shortKey, rec);
                const hKey = normSymbol(setting.hall);
                if (hKey && !BY_HALL.has(hKey)) BY_HALL.set(hKey, rec);
            });
            // Also map the canonical "standard_symbol" (and its short form)
            // to the primary record. Short form works because the
            // standard_symbol is stored with spaces, e.g. "P 1 21/c 1".
            const stdKey = normSymbol(sgEntry.standard_symbol);
            if (stdKey && !BY_SYMBOL.has(stdKey)) BY_SYMBOL.set(stdKey, primaryRec);
            const stdShort = normSymbol(shortSymbol(sgEntry.standard_symbol));
            if (stdShort && !BY_SYMBOL.has(stdShort)) BY_SYMBOL.set(stdShort, primaryRec);
        });
    })();

    function resolve(input) {
        if (input == null) return null;
        // Number, or numeric string
        if (typeof input === 'number' && Number.isFinite(input)) {
            return BY_NUMBER[input] || null;
        }
        if (typeof input === 'string') {
            const trimmed = input.trim();
            if (/^\d+$/.test(trimmed)) {
                const n = parseInt(trimmed, 10);
                return BY_NUMBER[n] || null;
            }
            // Rhombohedral-axes input is not supported; fall through to the
            // hexagonal setting (normSymbol strips the :R tag) but say so.
            if (/:R$/i.test(trimmed.replace(/\s+/g, ''))) {
                console.warn('SG_ENGINE: rhombohedral-axes setting ":R" is not supported; resolving to the hexagonal-axes setting.');
            }
            // First try the user's input verbatim (normalised).
            const key = normSymbol(trimmed);
            const direct = BY_SYMBOL.get(key) || BY_HALL.get(key);
            if (direct) return direct;
            // Then try the short form (drops stand-alone "1" positions).
            const shortKey = normSymbol(shortSymbol(trimmed));
            return BY_SYMBOL.get(shortKey) || null;
        }
        return null;
    }

    function listSettings(n) {
    const db = globalThis.SG_DATABASE;
    if (!db || !db.space_groups) return [];
    const sg = db.space_groups[n.toString()];
    if (!sg) return [];

    return sg.settings.filter(s => !isRhombAxesSetting(s)).map(setting => ({
        number: sg.number,
        standard_symbol: sg.standard_symbol,
        system: deriveSystem(sg),   // FIX: was raw crystal_system; R groups need 'rhombohedral'

        point_group: sg.point_group,
        laue_class: laueOf(sg) || sg.point_group,
        centrosymmetric: sg.centrosymmetric,
        symbol: setting.symbol,
        setting_description: setting.description,
        hall: setting.hall,
        centering: setting.symbol.charAt(0),
        reflection_conditions: setting.reflection_conditions,
        sym_ops: setting.sym_ops || null,
        centring_translations: setting.centring_translations || null
    }));
}

    root.SG_ENGINE = {
        resolve:              resolve,
        listSettings:         listSettings
    };
})(typeof self !== 'undefined' ? self : globalThis);
