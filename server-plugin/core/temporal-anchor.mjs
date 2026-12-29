/**
 * Pure, Zero-Dependency Two-Layer Temporal Anchoring Module (`v3` RavenVault).
 *
 * Strictly pure ES2022 JavaScript with ZERO imports (no third-party packages,
 * no `node:*` built-ins, no local timezone or wall-clock calls) so it executes
 * identically in Node v22.5+ and browser NimoFramework WASM Service Workers.
 *
 * Layer 1 — Universal Pseudo-Unix Narrative Clock:
 *   Tracks monotonic `(timeEpoch, storyDay)` scene coordinates plus optional signed
 *   per-edge `eventDay` (anchored to post-transition `endClock.storyDay`). Works across
 *   100% of worlds with zero calendar assumptions, deterministic `<0.01 ms` render-time
 *   aging, and zero-token invariance on legacy Day-0 `(0, 0)` chats.
 *
 * Layer 2 — Pure UTC Gregorian / `Day N` / Verbatim `event_time_label` Resolver:
 *   Resolves unambiguous relative tokens via strict UTC integer/calendar math on 4-digit
 *   Gregorian anchors (`1000..9999`) or `Day N` (`N >= 1`, exact day offsets only),
 *   preserves explicit fantasy/sci-fi dates verbatim, fails closed on fantasy/sci-fi/
 *   ambiguous numeric calendars, and extracts FTS5-safe date phrases.
 */

export const MAX_DAY_DELTA = 3650;
export const MIN_EVENT_DAY = -MAX_DAY_DELTA;
export const MAX_EVENT_DAY = 1_000_000;
export const MAX_EVENT_TIME_LABEL_CHARS = 80;

export const DEFAULT_NARRATIVE_CLOCK = Object.freeze({
    timeEpoch: 0,
    storyDay: 0,
});

const MS_PER_UTC_DAY = 86_400_000;
const MIN_GREGORIAN_YEAR = 1000;
const MAX_GREGORIAN_YEAR = 9999;
const MAX_DAY_NUMBER_ANCHOR = 1_000_000;
const MAX_WEEK_DELTA = 520;
const MAX_MONTH_DELTA = 1200;
const MAX_YEAR_DELTA = 200;
const MAX_FTS_PHRASES = 24;

const MONTH_NAMES = Object.freeze([
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
]);
const MONTH_LOWER_NAMES = Object.freeze(MONTH_NAMES.map(name => name.toLowerCase()));
const MAX_DAYS_PER_MONTH = Object.freeze([0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);

const MONTH_LOOKUP = Object.freeze({
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
    apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
    aug: 8, august: 8, sep: 9, sept: 9, september: 9,
    oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
});

const MONTH_PATTERN = 'january|february|march|april|may|june|july|august|september|sept|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec';
const STRICT_NUMERIC_RE = /^[+-]?\d+(?:\.\d+)?$/;
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;
const BARE_FOUR_DIGIT_YEAR_RE = /^\d{4}$/;

// Fail-closed markers for fictional, fantasy, sci-fi, and pre-CE calendars.
const FANTASY_OR_SCIFI_CALENDAR_RE = new RegExp(
    [
        '(?:^|[^\\p{L}\\d])[1-9]E\\s+\\d+',
        '\\b\\d+\\s+[1-9]E\\b',
        '\\b(?:morning\\s+star|sun[\'’]?s\\s+(?:dawn|height|dusk)|first\\s+seed|rain[\'’]?s\\s+hand|second\\s+seed|midyear|last\\s+seed|hearthfire|frostfall|evening\\s+star)\\b',
        '\\b(?:morndas|tirdas|middas|turdas|fredas|loredas|sundas)\\b',
        '\\b(?:tenday|alturiak|ches|tarsakh|mirtul|kythorn|flamerule|eleasis|eleint|marpenoth|uktar|nightal|greengrass|highharvestide|feast\\s+of\\s+the\\s+moon)\\b',
        '\\b\\d{1,5}\\s*DR\\b',
        '\\b(?:lightday|highstorm|the\\s+weeping)\\b',
        '\\b(?:jes|nan|chach|vev|palah|shash|betab|kak|tanat|ishi)\\s+\\d+\\b',
        '\\b(?:stardate|sol\\s*#?\\d+|cycle\\s*#?\\d+)\\b',
        '\\b\\d{1,5}\\s*(?:BBY|ABY|BC|BCE)\\b',
    ].join('|'),
    'iu',
);

// Slash/dot/non-ISO numeric dates (`05/06/2023`, `05.06.2023`, `05-06-2023`).
// Leading `(?<![\p{L}\d/.-])` avoids flagging semver strings like `v2.0.0`.
const AMBIGUOUS_NUMERIC_DATE_SOURCE = '(?<![\\p{L}\\d/.-])(?:\\d{1,4}[/.]\\d{1,2}[/.]\\d{1,4}|\\d{1,2}-\\d{1,2}-\\d{2,4})(?![\\p{L}\\d]|[/.]\\d|-\\d)';
const AMBIGUOUS_NUMERIC_DATE_RE = new RegExp(AMBIGUOUS_NUMERIC_DATE_SOURCE, 'u');
const AMBIGUOUS_NUMERIC_DATE_GLOBAL_RE = new RegExp(AMBIGUOUS_NUMERIC_DATE_SOURCE, 'gu');
const AMBIGUOUS_SHORT_NUMERIC_DATE_RE = /^\d{1,2}[/.]\d{1,2}$/;

const COARSE_WEEK_QUALIFIER_RE = /\bweek(?:end)?\s+of\b/i;

const WEEKDAY_LOOKUP = Object.freeze({
    sunday: 0, sun: 0,
    monday: 1, mon: 1,
    tuesday: 2, tue: 2, tues: 2,
    wednesday: 3, wed: 3,
    thursday: 4, thu: 4, thur: 4, thurs: 4,
    friday: 5, fri: 5,
    saturday: 6, sat: 6,
});
const WEEKDAY_PATTERN = 'sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues|tue|wed|thurs|thur|thu|fri|sat';
const PAST_WEEKDAY_RE = new RegExp(`^(?:(?:this\\s+)?past|last|(?:the\\s+)?previous|(?:the\\s+)?prior)\\s+(${WEEKDAY_PATTERN})$`);
const NEXT_WEEKDAY_RE = new RegExp(`^(?:next|coming|upcoming|(?:the\\s+)?following)\\s+(${WEEKDAY_PATTERN})$`);
const PAST_WEEKEND_RE = /^(?:(?:this\s+)?past|last|(?:the\s+)?previous|(?:the\s+)?prior)\s+weekend$/;
const NEXT_WEEKEND_RE = /^(?:next|coming|upcoming|(?:the\s+)?following)\s+weekend$/;

// Vague relative prose and bare time-of-day echoes that must NEVER be stored verbatim in `event_time_label`.
const VAGUE_RELATIVE_PROSE_RE = new RegExp(
    '^(?:' + [
        'recently', 'lately', 'earlier(?:\\s+today)?', 'previously', 'formerly',
        'before(?:hand)?', 'after(?:wards?)?', 'later(?:\\s+on)?', 'soon(?:\\s+after)?',
        'shortly(?:\\s+after)?', 'now', 'right\\s+now', 'just\\s+now', 'currently', 'presently',
        'tonight',
        // Bare time-of-day words & scene-local references that would otherwise shadow Layer-1 aging
        '(?:(?:early|late)\\s+)?(?:dawn|sunrise|morning|noon|midday|afternoon|dusk|sunset|twilight|evening|night|midnight)',
        '(?:that|the\\s+same)\\s+(?:dawn|morning|afternoon|dusk|evening|night|day)',
        '(?:the\\s+)?next\\s+(?:dawn|morning|afternoon|dusk|evening|night)',
        '(?:earlier|later)\\s+that\\s+(?:day|morning|afternoon|evening|night)',
        'last\\s+(?:night|evening|morning|afternoon|time|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)',
        'this\\s+(?:morning|afternoon|evening|night|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)',
        'next\\s+(?:time|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)',
        '(?:the\\s+)?other\\s+day',
        '(?:a\\s+)?(?:moment|moments|minute|minutes|hour|hours|while|long\\s+time|ages?)\\s+ago',
        '(?:some|(?:a\\s+)?few|a\\s+couple(?:\\s+of)?|several|many)\\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\\s+(?:ago|earlier|before|later|from\\s+now)',
        'in\\s+(?:a\\s+)?(?:moment|moments|minute|minutes|hour|hours|while|few\\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)|several\\s+(?:days?|weeks?|months?|years?))',
        '\\d+\\s+(?:seconds?|minutes?|hours?)\\s+(?:ago|earlier|before|later|from\\s+now)',
        'in\\s+\\d+\\s+(?:seconds?|minutes?|hours?)',
        '(?:a|an|\\d+)\\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)',
        'long\\s+ago', 'ages\\s+ago', 'in\\s+the\\s+(?:past|future)',
        'someday', 'eventually', 'once', 'ongoing', 'unknown', 'unspecified', 'none', 'n\\/a', 'null',
    ].join('|') + ')$',
    'i',
);

// Explicit Gregorian regexes shared by `parseGregorianAnchor` and `extractTemporalFtsPhrases`.
const ISO_DATE_GLOBAL_RE = /(?<![\d/.-])(\d{4})-(\d{1,2})-(\d{1,2})(?!\d|[/.]\d|-\d)/g;
const DMY_NAMED_GLOBAL_RE = new RegExp(
    `(?<![\\p{L}\\d/.-])(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+(${MONTH_PATTERN})\\.?,?\\s+(\\d{4})(?!\\d|[/.]\\d|-\\d)`,
    'giu',
);
const MDY_NAMED_GLOBAL_RE = new RegExp(
    `(?<![\\p{L}\\d/.-])(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d|[/.]\\d|-\\d)`,
    'giu',
);
const YMD_NAMED_GLOBAL_RE = new RegExp(
    `(?<![\\d/.-])(\\d{4})\\s+(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\p{L}\\d]|[/.]\\d|-\\d)`,
    'giu',
);
const MONTH_YEAR_GLOBAL_RE = new RegExp(
    `(?<![\\p{L}\\d/.-])(${MONTH_PATTERN})\\.?,?\\s+(\\d{4})(?!\\d|[/.]\\d|-\\d)`,
    'giu',
);
const PURE_MONTH_YEAR_RE = new RegExp(`^(${MONTH_PATTERN})\\.?,?\\s+(\\d{4})$`, 'iu');
const DM_PARTIAL_GLOBAL_RE = new RegExp(
    `(?<![\\p{L}\\d/.-])(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+(${MONTH_PATTERN})\\.?(?![\\p{L}\\d])`,
    'giu',
);
const MD_PARTIAL_GLOBAL_RE = new RegExp(
    `(?<![\\p{L}\\d/.-])(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\p{L}\\d]|\\.\\d)`,
    'giu',
);

const DAY_NUMBER_GLOBAL_RE = /(?<![\p{L}\d-])day\s+#?(\d{1,7})(?![\p{L}\d])/giu;
const PURE_DAY_NUMBER_RE = /^day\s+#?(\d{1,7})$/i;
const INVALID_DAY_NUMBER_REF_RE = /^day\s+#?(?:0+|-\d+)(?:[\s,·:-].*)?$/i;
const DAY_NUMBER_TRAILING_UNIT_RE = /^\s*(?:of\b|times\b|hours?\b|minutes?\b|seconds?\b|weeks?\b|months?\b|years?\b|days?\b|ago\b|later\b|before\b|after\b)/i;
const FTS_DAY_TRAILING_UNIT_RE = /^\s*(?:times|hours?|minutes?|seconds?|weeks?|months?|years?|days?|ago|later|before|after)\b/i;
const PRECEDING_DAY_WORD_RE = /\bday\s+#?$/i;

const RELATIVE_UNIT_SPECS = Object.freeze([
    { kind: 'exact_day', shortRe: /^([+-])\s*(\d+)\s*d(?:ays?)?$/, zeroRe: /^[+-]?0d$/, unit: 'day', plural: 'days?' },
    { kind: 'coarse_week', shortRe: /^([+-])\s*(\d+)\s*w(?:eeks?)?$/, zeroRe: /^[+-]?0w$/, unit: 'week', plural: 'weeks?' },
    { kind: 'coarse_month', shortRe: /^([+-])\s*(\d+)\s*(?:m|mo|mos|months?)$/, zeroRe: /^[+-]?0m$/, unit: 'month', plural: 'months?' },
    { kind: 'coarse_year', shortRe: /^([+-])\s*(\d+)\s*(?:y|yr|yrs|years?)$/, zeroRe: /^[+-]?0y$/, unit: 'year', plural: 'years?' },
].map(spec => ({
    ...spec,
    agoRe: new RegExp(`^(.+?)\\s+${spec.plural}\\s+(?:ago|earlier|before|prior)$`),
    inFutureRe: new RegExp(`^in\\s+(.+?)\\s+${spec.plural}$`),
    suffixFutureRe: new RegExp(`^(.+?)\\s+${spec.plural}\\s+(?:later|from\\s+now|ahead|hence)$`),
})));

const CARDINAL_UNITS = Object.freeze({
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
    sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
});
const CARDINAL_TENS = Object.freeze({
    twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
});
const BARE_DURATION_RE = /^(.+?)\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)$/;
const SIGNLESS_SHORTHAND_DURATION_RE = /^\d+\s*(?:[dwmy]|mo|mos|yr|yrs|hr|hrs|min|mins|sec|secs)$/;
const SUBDAY_AGO_RE = /^(.+?)\s+(?:seconds?|minutes?|hours?)\s+(?:ago|earlier|before|prior|later|from\s+now|ahead|hence)$/;
const SUBDAY_IN_RE = /^in\s+(.+?)\s+(?:seconds?|minutes?|hours?)$/;
const APPROX_RELATIVE_RE = /^(?:about|around|roughly|approximately|nearly|almost|over)\s+.+\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+(?:ago|earlier|before|prior|later|from\s+now|ahead|hence)$/;

function parseCardinalQuantity(rawQty) {
    const s = rawQty.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
        const n = Number.parseInt(s, 10);
        return Number.isSafeInteger(n) ? n : null;
    }
    if (s === 'a' || s === 'an') return 1;
    if (s === 'couple' || s === 'a couple' || s === 'couple of' || s === 'a couple of') return 2;
    if (s === 'dozen' || s === 'a dozen') return 12;
    if (Object.hasOwn(CARDINAL_UNITS, s)) return CARDINAL_UNITS[s];
    if (Object.hasOwn(CARDINAL_TENS, s)) return CARDINAL_TENS[s];
    const parts = s.split(' ');
    if (
        parts.length === 2
        && Object.hasOwn(CARDINAL_TENS, parts[0])
        && Object.hasOwn(CARDINAL_UNITS, parts[1])
        && CARDINAL_UNITS[parts[1]] <= 9
    ) {
        return CARDINAL_TENS[parts[0]] + CARDINAL_UNITS[parts[1]];
    }
    return null;
}

function isVagueOrDurationRelativeProse(cleanRef) {
    const norm = cleanRef.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (VAGUE_RELATIVE_PROSE_RE.test(cleanRef) || VAGUE_RELATIVE_PROSE_RE.test(norm)) return true;
    if (SIGNLESS_SHORTHAND_DURATION_RE.test(norm) || APPROX_RELATIVE_RE.test(norm)) return true;
    for (const re of [SUBDAY_IN_RE, SUBDAY_AGO_RE, BARE_DURATION_RE]) {
        const m = re.exec(norm);
        if (m && parseCardinalQuantity(m[1]) !== null) return true;
    }
    return false;
}

function normalizeZero(n) {
    return n === 0 ? 0 : n;
}

function truncateSurrogateSafe(str, maxChars) {
    if (str.length <= maxChars) return str;
    let end = maxChars;
    const prev = str.charCodeAt(end - 1);
    if (prev >= 0xD800 && prev <= 0xDBFF) end -= 1;
    return str.slice(0, Math.max(0, end)).trimEnd();
}

function parseStrictFiniteNumber(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed || !STRICT_NUMERIC_RE.test(trimmed)) return NaN;
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
}

/**
 * Sanitizes an untrusted temporal label into a single-line NFC string bounded to
 * `MAX_EVENT_TIME_LABEL_CHARS` (80) code units without splitting UTF-16 surrogates.
 * Non-string inputs fail closed to `''`.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeEventTimeLabel(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw
        .normalize('NFC')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned ? truncateSurrogateSafe(cleaned, MAX_EVENT_TIME_LABEL_CHARS) : '';
}

/**
 * Sanitizes a signed narrative `event_day` coordinate into a finite integer clamped
 * to `[MIN_EVENT_DAY, MAX_EVENT_DAY]` (`[-3650, 1_000_000]`), or `null` when empty
 * or invalid.
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function sanitizeEventDay(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    const num = parseStrictFiniteNumber(raw);
    if (!Number.isFinite(num)) return null;
    const truncated = Math.trunc(num);
    if (truncated < MIN_EVENT_DAY) return MIN_EVENT_DAY;
    if (truncated > MAX_EVENT_DAY) return MAX_EVENT_DAY;
    return normalizeZero(truncated);
}

/**
 * Normalizes a narrative clock coordinate into `{ timeEpoch, storyDay }` non-negative
 * safe integers. Accepts both camelCase and snake_case objects.
 *
 * @param {unknown} clock
 * @returns {{ timeEpoch: number, storyDay: number }}
 */
export function normalizeNarrativeClock(clock) {
    if (!clock || typeof clock !== 'object') return { timeEpoch: 0, storyDay: 0 };
    const epochNum = parseStrictFiniteNumber(clock.timeEpoch !== undefined ? clock.timeEpoch : clock.time_epoch);
    const dayNum = parseStrictFiniteNumber(clock.storyDay !== undefined ? clock.storyDay : clock.story_day);
    return {
        timeEpoch: normalizeZero(Number.isFinite(epochNum) && epochNum > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(epochNum)) : 0),
        storyDay: normalizeZero(Number.isFinite(dayNum) && dayNum > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(dayNum)) : 0),
    };
}

/**
 * Lexicographically compares two narrative clocks `(timeEpoch, storyDay)`.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1}
 */
export function compareNarrativeClocks(a, b) {
    const na = normalizeNarrativeClock(a);
    const nb = normalizeNarrativeClock(b);
    if (na.timeEpoch !== nb.timeEpoch) return na.timeEpoch < nb.timeEpoch ? -1 : 1;
    if (na.storyDay !== nb.storyDay) return na.storyDay < nb.storyDay ? -1 : 1;
    return 0;
}

/**
 * Returns the lexicographical maximum of two narrative clocks `(timeEpoch, storyDay)`.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {{ timeEpoch: number, storyDay: number }}
 */
export function maxNarrativeClock(a, b) {
    const na = normalizeNarrativeClock(a);
    const nb = normalizeNarrativeClock(b);
    return compareNarrativeClocks(na, nb) >= 0 ? na : nb;
}

/**
 * Validates and clamps an extractor clock-transition payload (`days_elapsed`,
 * `time_skip_unspecified`). Enforces Invariant 3: `timeSkipUnspecified === true`
 * strictly forces `daysElapsed = 0`.
 *
 * @param {unknown} raw
 * @returns {{ daysElapsed: number, timeSkipUnspecified: boolean, warnings: string[] }}
 */
export function sanitizeClockTransition(raw) {
    const warnings = [];
    if (!raw || typeof raw !== 'object') {
        return { daysElapsed: 0, timeSkipUnspecified: false, warnings };
    }

    const rawSkip = raw.time_skip_unspecified !== undefined ? raw.time_skip_unspecified : raw.timeSkipUnspecified;
    const rawDays = raw.days_elapsed !== undefined ? raw.days_elapsed : raw.daysElapsed;

    let timeSkipUnspecified = false;
    if (rawSkip === true) {
        timeSkipUnspecified = true;
    } else if (rawSkip !== undefined && rawSkip !== null && rawSkip !== false) {
        warnings.push('time_skip_unspecified must be a boolean; coerced to false.');
    }

    let daysElapsed = 0;
    if (rawDays !== undefined && rawDays !== null && rawDays !== '') {
        const parsed = parseStrictFiniteNumber(rawDays);
        if (!Number.isFinite(parsed)) {
            warnings.push('days_elapsed must be a non-negative integer; coerced to 0.');
        } else if (parsed < 0) {
            warnings.push('days_elapsed was negative; clamped to 0.');
        } else {
            if (!Number.isInteger(parsed)) warnings.push('days_elapsed was non-integer; truncated toward zero.');
            const truncated = Math.trunc(parsed);
            if (truncated > MAX_DAY_DELTA) {
                warnings.push(`days_elapsed exceeded MAX_DAY_DELTA (${MAX_DAY_DELTA}); clamped.`);
                daysElapsed = MAX_DAY_DELTA;
            } else {
                daysElapsed = normalizeZero(truncated);
            }
        }
    }

    if (timeSkipUnspecified && daysElapsed > 0) {
        warnings.push('time_skip_unspecified is true; forced days_elapsed to 0.');
        daysElapsed = 0;
    }

    return { daysElapsed, timeSkipUnspecified, warnings };
}

/**
 * Pure monotonic batch transition reducer for the Layer 1 narrative clock.
 *
 * @param {unknown} baseClock
 * @param {unknown} transition
 * @returns {{ timeEpoch: number, storyDay: number, advanced: boolean, epochBumped: boolean, daysElapsed: number, warnings: string[] }}
 */
export function advanceNarrativeClock(baseClock, transition) {
    const base = normalizeNarrativeClock(baseClock);
    const { daysElapsed, timeSkipUnspecified, warnings } = sanitizeClockTransition(transition);

    if (timeSkipUnspecified) {
        if (base.timeEpoch >= Number.MAX_SAFE_INTEGER) {
            warnings.push('timeEpoch reached MAX_SAFE_INTEGER; epoch bump saturated.');
            return { timeEpoch: base.timeEpoch, storyDay: 0, advanced: false, epochBumped: false, daysElapsed: 0, warnings };
        }
        return { timeEpoch: base.timeEpoch + 1, storyDay: 0, advanced: true, epochBumped: true, daysElapsed: 0, warnings };
    }

    if (daysElapsed > 0) {
        const nextDay = Math.min(Number.MAX_SAFE_INTEGER, base.storyDay + daysElapsed);
        return { timeEpoch: base.timeEpoch, storyDay: nextDay, advanced: nextDay > base.storyDay, epochBumped: false, daysElapsed, warnings };
    }

    return { timeEpoch: base.timeEpoch, storyDay: base.storyDay, advanced: false, epochBumped: false, daysElapsed: 0, warnings };
}

// -----------------------------------------------------------------------------
// Layer 2: Pure UTC Calendar Math & Shared Gregorian Scanner
// -----------------------------------------------------------------------------

function makeUtcMidnight(year, month, day) {
    const d = new Date(0);
    d.setUTCFullYear(year, month - 1, day);
    d.setUTCHours(0, 0, 0, 0);
    return d;
}

function isValidGregorianDate(year, month, day) {
    if (
        !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)
        || year < MIN_GREGORIAN_YEAR || year > MAX_GREGORIAN_YEAR
        || month < 1 || month > 12 || day < 1 || day > 31
    ) {
        return false;
    }
    const d = makeUtcMidnight(year, month, day);
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function toUtcEpochDay(year, month, day) {
    return Math.round(makeUtcMidnight(year, month, day).getTime() / MS_PER_UTC_DAY);
}

function addUtcDays(year, month, day, deltaDays) {
    const d = makeUtcMidnight(year, month, day + deltaDays);
    const ny = d.getUTCFullYear();
    if (ny < MIN_GREGORIAN_YEAR || ny > MAX_GREGORIAN_YEAR) return null;
    return { year: ny, month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function isoWeekMonday(year, month, day) {
    const dow = makeUtcMidnight(year, month, day).getUTCDay();
    return addUtcDays(year, month, day, -((dow + 6) % 7));
}

function addMonthsPure(year, month, deltaMonths) {
    const totalMonths = year * 12 + (month - 1) + deltaMonths;
    const ny = Math.floor(totalMonths / 12);
    const nm = ((totalMonths % 12) + 12) % 12 + 1;
    return ny >= MIN_GREGORIAN_YEAR && ny <= MAX_GREGORIAN_YEAR ? { year: ny, month: nm } : null;
}

function formatCanonicalGregorianDay(year, month, day) {
    return `${day} ${MONTH_NAMES[month - 1]} ${year}`;
}

function formatCanonicalGregorianMonth(year, month) {
    return `${MONTH_NAMES[month - 1]} ${year}`;
}

function hasFantasyOrSciFiMarkers(text) {
    return FANTASY_OR_SCIFI_CALENDAR_RE.test(text);
}

function hasAmbiguousNumericDate(text) {
    return AMBIGUOUS_NUMERIC_DATE_RE.test(text) || AMBIGUOUS_SHORT_NUMERIC_DATE_RE.test(text);
}

function overlapsAnySpan(start, end, spans) {
    for (let i = 0; i < spans.length; i++) {
        if (start < spans[i][1] && end > spans[i][0]) return true;
    }
    return false;
}

/**
 * Single shared Gregorian date scanner used by both `parseGregorianAnchor` and
 * `extractTemporalFtsPhrases` to eliminate regex-loop duplication and drift.
 */
function scanGregorianDates(clean, { initialSpans = [], rejectPrecedingDayWord = true } = {}) {
    const consumedSpans = initialSpans.slice();
    const fullDates = [];
    const monthYears = [];
    let invalidFullCount = 0;

    const recordFull = (start, end, year, month, day, isStrict = true) => {
        consumedSpans.push([start, end]);
        if (!isStrict || !month || !isValidGregorianDate(year, month, day)) {
            invalidFullCount += 1;
            return;
        }
        fullDates.push({
            kind: 'gregorian_day',
            year,
            month,
            day,
            canonical: formatCanonicalGregorianDay(year, month, day),
        });
    };

    // 1. Strict ISO YYYY-MM-DD
    ISO_DATE_GLOBAL_RE.lastIndex = 0;
    for (const m of clean.matchAll(ISO_DATE_GLOBAL_RE)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (overlapsAnySpan(start, end, consumedSpans)) continue;
        recordFull(start, end, Number(m[1]), Number(m[2]), Number(m[3]), m[2].length === 2 && m[3].length === 2);
    }

    // 2. Named DMY (`8 May 2023`, `8th of May, 2023`, `1:56 pm on 8 May, 2023`)
    DMY_NAMED_GLOBAL_RE.lastIndex = 0;
    for (const m of clean.matchAll(DMY_NAMED_GLOBAL_RE)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (overlapsAnySpan(start, end, consumedSpans)) continue;
        if (PRECEDING_DAY_WORD_RE.test(clean.slice(0, start))) {
            if (rejectPrecedingDayWord) invalidFullCount += 1;
            continue;
        }
        recordFull(start, end, Number(m[3]), MONTH_LOOKUP[m[2].toLowerCase()], Number(m[1]));
    }

    // 3. Named MDY (`May 8, 2023`, `May 8th 2023`)
    MDY_NAMED_GLOBAL_RE.lastIndex = 0;
    for (const m of clean.matchAll(MDY_NAMED_GLOBAL_RE)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (overlapsAnySpan(start, end, consumedSpans)) continue;
        recordFull(start, end, Number(m[3]), MONTH_LOOKUP[m[1].toLowerCase()], Number(m[2]));
    }

    // 4. Named YMD (`2023 May 8`)
    YMD_NAMED_GLOBAL_RE.lastIndex = 0;
    for (const m of clean.matchAll(YMD_NAMED_GLOBAL_RE)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (overlapsAnySpan(start, end, consumedSpans)) continue;
        recordFull(start, end, Number(m[1]), MONTH_LOOKUP[m[2].toLowerCase()], Number(m[3]));
    }

    // 5. Named Month + 4-digit Year (`May 2023`, `Sept. 2023`)
    MONTH_YEAR_GLOBAL_RE.lastIndex = 0;
    for (const m of clean.matchAll(MONTH_YEAR_GLOBAL_RE)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (overlapsAnySpan(start, end, consumedSpans)) continue;
        consumedSpans.push([start, end]);
        const month = MONTH_LOOKUP[m[1].toLowerCase()];
        const year = Number(m[2]);
        if (month && year >= MIN_GREGORIAN_YEAR && year <= MAX_GREGORIAN_YEAR) {
            monthYears.push({
                kind: 'gregorian_month',
                year,
                month,
                canonical: formatCanonicalGregorianMonth(year, month),
            });
        }
    }

    return { fullDates, monthYears, invalidFullCount, consumedSpans };
}

/**
 * Parses an unambiguous 4-digit Gregorian anchor (`1000..9999`) from a scene or
 * event time label. Fails closed (`null`) on slash/dot/non-ISO numeric dates,
 * impossible dates, coarse week labels, conflicting ranges, and fantasy/sci-fi calendars.
 *
 * @param {unknown} label
 * @returns {null | { kind: 'gregorian_day', year: number, month: number, day: number, canonical: string } | { kind: 'gregorian_month', year: number, month: number, canonical: string }}
 */
export function parseGregorianAnchor(label) {
    const clean = sanitizeEventTimeLabel(label);
    if (!clean || hasFantasyOrSciFiMarkers(clean) || hasAmbiguousNumericDate(clean) || COARSE_WEEK_QUALIFIER_RE.test(clean)) {
        return null;
    }

    const { fullDates, monthYears, invalidFullCount } = scanGregorianDates(clean);
    if (invalidFullCount > 0) return null;

    if (fullDates.length > 0) {
        const first = fullDates[0];
        if (fullDates.some(item => item.canonical !== first.canonical)) return null;
        if (monthYears.length > 0) return null;
        return first;
    }

    if (monthYears.length === 0) return null;
    const firstMonth = monthYears[0];
    return monthYears.some(item => item.canonical !== firstMonth.canonical) ? null : firstMonth;
}

/**
 * Parses an unambiguous ordinal campaign day anchor (`Day N`, `N >= 1`).
 * Fails closed (`null`) on `Day 0`, `Sol 42`, `3E 427`, `Day 3 of Sun's Dusk`,
 * conflicting multi-day ranges, or fantasy/sci-fi labels.
 *
 * @param {unknown} label
 * @returns {null | { kind: 'day_number', dayNumber: number, canonical: string }}
 */
export function parseDayNumberAnchor(label) {
    const clean = sanitizeEventTimeLabel(label);
    if (!clean || hasFantasyOrSciFiMarkers(clean)) return null;

    const matches = [];
    DAY_NUMBER_GLOBAL_RE.lastIndex = 0;
    for (const m of clean.matchAll(DAY_NUMBER_GLOBAL_RE)) {
        const after = clean.slice((m.index ?? 0) + m[0].length);
        if (DAY_NUMBER_TRAILING_UNIT_RE.test(after)) return null;
        const dayNumber = Number.parseInt(m[1], 10);
        if (!Number.isFinite(dayNumber) || dayNumber < 1 || dayNumber > MAX_DAY_NUMBER_ANCHOR) return null;
        matches.push(dayNumber);
    }

    if (matches.length === 0) return null;
    const first = matches[0];
    return matches.some(n => n !== first) ? null : { kind: 'day_number', dayNumber: first, canonical: `Day ${first}` };
}

function parseRelativeTimeToken(cleanRef) {
    const lower = cleanRef.toLowerCase();
    const norm = lower.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (norm === 'today') return { kind: 'exact_day', delta: 0 };
    if (
        norm === 'yesterday'
        || norm === 'the day before'
        || /^yesterday\s+(?:dawn|morning|noon|midday|afternoon|dusk|evening|night)$/.test(norm)
    ) {
        return { kind: 'exact_day', delta: -1 };
    }
    if (
        norm === 'tomorrow'
        || norm === 'the next day'
        || norm === 'next day'
        || /^tomorrow\s+(?:dawn|morning|noon|midday|afternoon|dusk|evening|night)$/.test(norm)
    ) {
        return { kind: 'exact_day', delta: 1 };
    }
    if (norm === 'day before yesterday' || norm === 'the day before yesterday') return { kind: 'exact_day', delta: -2 };
    if (norm === 'day after tomorrow' || norm === 'the day after tomorrow') return { kind: 'exact_day', delta: 2 };

    const pastWeekday = PAST_WEEKDAY_RE.exec(norm);
    if (pastWeekday) {
        return { kind: 'gregorian_weekday', direction: -1, targetDow: WEEKDAY_LOOKUP[pastWeekday[1]] };
    }
    const nextWeekday = NEXT_WEEKDAY_RE.exec(norm);
    if (nextWeekday) {
        return { kind: 'gregorian_weekday', direction: 1, targetDow: WEEKDAY_LOOKUP[nextWeekday[1]] };
    }
    if (PAST_WEEKEND_RE.test(norm)) return { kind: 'gregorian_weekend', direction: -1 };
    if (NEXT_WEEKEND_RE.test(norm)) return { kind: 'gregorian_weekend', direction: 1 };

    for (let i = 0; i < RELATIVE_UNIT_SPECS.length; i++) {
        const spec = RELATIVE_UNIT_SPECS[i];
        if (spec.zeroRe.test(lower) || norm === `this ${spec.unit}`) {
            return { kind: spec.kind, delta: 0 };
        }
        if (
            norm === `last ${spec.unit}`
            || norm === `previous ${spec.unit}`
            || norm === `the previous ${spec.unit}`
            || norm === `prior ${spec.unit}`
            || norm === `the prior ${spec.unit}`
            || norm === `${spec.unit} before`
            || norm === `the ${spec.unit} before`
            || norm === `the ${spec.unit} prior`
            || norm === `the ${spec.unit} earlier`
        ) {
            return { kind: spec.kind, delta: -1 };
        }
        if (
            norm === `next ${spec.unit}`
            || norm === `the next ${spec.unit}`
            || norm === `following ${spec.unit}`
            || norm === `the following ${spec.unit}`
            || norm === `${spec.unit} after`
            || norm === `the ${spec.unit} after`
        ) {
            return { kind: spec.kind, delta: 1 };
        }
        let m = spec.shortRe.exec(lower);
        if (m) {
            return { kind: spec.kind, delta: normalizeZero((m[1] === '-' ? -1 : 1) * Number.parseInt(m[2], 10)) };
        }
        m = spec.agoRe.exec(norm);
        if (m) {
            const qty = parseCardinalQuantity(m[1]);
            if (qty !== null) return { kind: spec.kind, delta: normalizeZero(-qty) };
        }
        m = spec.inFutureRe.exec(norm) ?? spec.suffixFutureRe.exec(norm);
        if (m) {
            const qty = parseCardinalQuantity(m[1]);
            if (qty !== null) return { kind: spec.kind, delta: normalizeZero(qty) };
        }
    }

    return null;
}

/**
 * Layer 2 pure UTC resolver for `event_time_ref` anchored against `storyTimeLabel`.
 *
 * @param {{ eventTimeRef?: unknown, storyTimeLabel?: unknown }} [input]
 * @returns {{
 *   eventTimeLabel: string,
 *   inferredDayOffset: number | null,
 *   resolutionKind: 'empty' | 'gregorian_exact' | 'gregorian_coarse' | 'day_number_exact' | 'verbatim' | 'failed_closed' | 'dropped_vague',
 *   warnings: string[],
 * }}
 */
export function resolveEventTimeLabel({ eventTimeRef = '', storyTimeLabel = '' } = {}) {
    const warnings = [];
    const ok = (eventTimeLabel, inferredDayOffset, resolutionKind) => ({
        eventTimeLabel, inferredDayOffset, resolutionKind, warnings,
    });
    const failClosed = (msg, inferredDayOffset = null) => {
        if (msg) warnings.push(msg);
        return ok('', inferredDayOffset, 'failed_closed');
    };

    const cleanRef = sanitizeEventTimeLabel(eventTimeRef);
    if (!cleanRef) return ok('', null, 'empty');

    const cleanStoryLabel = sanitizeEventTimeLabel(storyTimeLabel);
    const gregorianAnchor = parseGregorianAnchor(cleanStoryLabel);
    const dayAnchor = gregorianAnchor ? null : parseDayNumberAnchor(cleanStoryLabel);

    // 1. Relative token handling (exact day or coarse week/month/year).
    const rel = parseRelativeTimeToken(cleanRef);
    if (rel) {
        if (rel.kind === 'exact_day') {
            if (Math.abs(rel.delta) > MAX_DAY_DELTA) {
                return failClosed(`event_time_ref day offset (${rel.delta}) exceeded MAX_DAY_DELTA (${MAX_DAY_DELTA}); failed closed.`);
            }
            if (gregorianAnchor?.kind === 'gregorian_day') {
                const shifted = addUtcDays(gregorianAnchor.year, gregorianAnchor.month, gregorianAnchor.day, rel.delta);
                if (!shifted) return failClosed('Resolved Gregorian date fell outside supported 4-digit year range (1000..9999); failed closed.', rel.delta);
                return ok(formatCanonicalGregorianDay(shifted.year, shifted.month, shifted.day), rel.delta, 'gregorian_exact');
            }
            if (dayAnchor?.kind === 'day_number') {
                const targetDay = dayAnchor.dayNumber + rel.delta;
                if (targetDay < 1 || targetDay > MAX_DAY_NUMBER_ANCHOR) {
                    return failClosed(`Resolved Day N anchor (${targetDay}) out of valid range; failed closed.`, rel.delta);
                }
                return ok(`Day ${targetDay}`, rel.delta, 'day_number_exact');
            }
            return failClosed('Relative day token had no unambiguous Gregorian day or Day N anchor; failed closed.', rel.delta);
        }

        if (rel.kind === 'gregorian_weekday') {
            if (gregorianAnchor?.kind !== 'gregorian_day') {
                return failClosed('Relative weekday token requires an unambiguous Gregorian day anchor; failed closed.');
            }
            const anchorDow = makeUtcMidnight(gregorianAnchor.year, gregorianAnchor.month, gregorianAnchor.day).getUTCDay();
            const delta = rel.direction < 0
                ? -((((anchorDow - rel.targetDow) + 7) % 7) || 7)
                : ((((rel.targetDow - anchorDow) + 7) % 7) || 7);
            const shifted = addUtcDays(gregorianAnchor.year, gregorianAnchor.month, gregorianAnchor.day, delta);
            if (!shifted) return failClosed('Resolved Gregorian weekday fell outside supported 4-digit year range (1000..9999); failed closed.', delta);
            return ok(formatCanonicalGregorianDay(shifted.year, shifted.month, shifted.day), delta, 'gregorian_exact');
        }

        if (rel.kind === 'gregorian_weekend') {
            if (gregorianAnchor?.kind !== 'gregorian_day') {
                return failClosed('Relative weekend token requires an unambiguous Gregorian day anchor; failed closed.');
            }
            const anchorDow = makeUtcMidnight(gregorianAnchor.year, gregorianAnchor.month, gregorianAnchor.day).getUTCDay();
            // Prior completed weekend's Saturday (Sun->-8, Mon->-2..Sat->-7) or next upcoming weekend's Saturday (Sat->+7, Sun->+6, Mon->+5..Fri->+1).
            const satDelta = rel.direction < 0
                ? (anchorDow === 0 ? -8 : -(anchorDow + 1))
                : (anchorDow === 6 ? 7 : ((6 - anchorDow + 7) % 7));
            const sat = addUtcDays(gregorianAnchor.year, gregorianAnchor.month, gregorianAnchor.day, satDelta);
            if (!sat) return failClosed('Resolved Gregorian weekend fell outside supported 4-digit year range (1000..9999); failed closed.');
            return ok(`weekend of ${formatCanonicalGregorianDay(sat.year, sat.month, sat.day)}`, null, 'gregorian_coarse');
        }

        if (rel.kind === 'coarse_week') {
            if (Math.abs(rel.delta) > MAX_WEEK_DELTA) return failClosed(`event_time_ref week offset (${rel.delta}) exceeded bounds; failed closed.`);
            if (gregorianAnchor?.kind !== 'gregorian_day') return failClosed('Coarse week token requires an unambiguous Gregorian day anchor; failed closed.');
            const shifted = addUtcDays(gregorianAnchor.year, gregorianAnchor.month, gregorianAnchor.day, rel.delta * 7);
            const monday = shifted ? isoWeekMonday(shifted.year, shifted.month, shifted.day) : null;
            if (!monday) return failClosed('Resolved Gregorian week fell outside supported 4-digit year range; failed closed.');
            return ok(`week of ${formatCanonicalGregorianDay(monday.year, monday.month, monday.day)}`, null, 'gregorian_coarse');
        }

        if (rel.kind === 'coarse_month') {
            if (Math.abs(rel.delta) > MAX_MONTH_DELTA) return failClosed(`event_time_ref month offset (${rel.delta}) exceeded bounds; failed closed.`);
            if (!gregorianAnchor) return failClosed('Coarse month token requires an unambiguous Gregorian anchor; failed closed.');
            const shifted = addMonthsPure(gregorianAnchor.year, gregorianAnchor.month, rel.delta);
            if (!shifted) return failClosed('Resolved Gregorian month fell outside supported 4-digit year range; failed closed.');
            return ok(formatCanonicalGregorianMonth(shifted.year, shifted.month), null, 'gregorian_coarse');
        }

        if (rel.kind === 'coarse_year') {
            if (Math.abs(rel.delta) > MAX_YEAR_DELTA) return failClosed(`event_time_ref year offset (${rel.delta}) exceeded bounds; failed closed.`);
            if (!gregorianAnchor) return failClosed('Coarse year token requires an unambiguous Gregorian anchor; failed closed.');
            const targetYear = gregorianAnchor.year + rel.delta;
            if (targetYear < MIN_GREGORIAN_YEAR || targetYear > MAX_GREGORIAN_YEAR) {
                return failClosed('Resolved Gregorian year fell outside supported 4-digit year range; failed closed.');
            }
            return ok(String(targetYear), null, 'gregorian_coarse');
        }
    }

    // 2. Drop vague unanchored relative prose, signless durations, and bare time-of-day echoes.
    if (isVagueOrDurationRelativeProse(cleanRef)) return ok('', null, 'dropped_vague');

    // 3. Fail closed on ambiguous slash/dot/non-ISO numeric dates and non-positive Day 0/-N.
    if (hasAmbiguousNumericDate(cleanRef)) return failClosed('Ambiguous numeric event_time_ref failed closed.');
    if (INVALID_DAY_NUMBER_REF_RE.test(cleanRef)) return failClosed('Non-positive Day N event_time_ref failed closed.');

    // 4. Explicit unambiguous Gregorian dates (normalize for FTS5 + derive `inferredDayOffset`).
    const parsedRefGregorian = parseGregorianAnchor(cleanRef);
    if (parsedRefGregorian?.kind === 'gregorian_day') {
        let inferredDayOffset = null;
        if (gregorianAnchor?.kind === 'gregorian_day') {
            const diff = toUtcEpochDay(parsedRefGregorian.year, parsedRefGregorian.month, parsedRefGregorian.day)
                - toUtcEpochDay(gregorianAnchor.year, gregorianAnchor.month, gregorianAnchor.day);
            if (Math.abs(diff) <= MAX_DAY_DELTA) inferredDayOffset = normalizeZero(diff);
        }
        return ok(parsedRefGregorian.canonical, inferredDayOffset, 'gregorian_exact');
    }
    if (parsedRefGregorian?.kind === 'gregorian_month') {
        return ok(PURE_MONTH_YEAR_RE.test(cleanRef) ? parsedRefGregorian.canonical : cleanRef, null, 'verbatim');
    }

    // Reject impossible Gregorian dates (e.g. `29 Feb 2023`, `2023-02-29`, `31 Apr 2023`).
    if (!hasFantasyOrSciFiMarkers(cleanRef) && !COARSE_WEEK_QUALIFIER_RE.test(cleanRef)) {
        if (scanGregorianDates(cleanRef).invalidFullCount > 0) {
            return failClosed('Invalid Gregorian calendar date in event_time_ref; failed closed.');
        }
    }

    // 5. Explicit `Day N` reference.
    const parsedRefDay = parseDayNumberAnchor(cleanRef);
    if (parsedRefDay?.kind === 'day_number') {
        let inferredDayOffset = null;
        if (dayAnchor?.kind === 'day_number') {
            const diff = parsedRefDay.dayNumber - dayAnchor.dayNumber;
            if (Math.abs(diff) <= MAX_DAY_DELTA) inferredDayOffset = normalizeZero(diff);
        }
        const isPure = PURE_DAY_NUMBER_RE.test(cleanRef);
        return ok(isPure ? parsedRefDay.canonical : cleanRef, inferredDayOffset, isPure ? 'day_number_exact' : 'verbatim');
    }

    // 6. Explicit fantasy / sci-fi / historical date preserved verbatim.
    return ok(cleanRef, null, 'verbatim');
}

/**
 * Resolves all 4 persisted temporal columns for a newly extracted edge, anchoring
 * `dayOffset` strictly to post-transition `endClock.storyDay`.
 *
 * When `eventTimeRef` is empty and an explicit non-zero `dayOffset` is supplied,
 * opportunistically resolves Layer-2 `eventTimeLabel` against unambiguous Gregorian
 * or `Day N` anchors (failing closed silently on fantasy/ambiguous/undated anchors).
 *
 * @param {{ endClock?: unknown, storyTimeLabel?: unknown, dayOffset?: unknown, eventTimeRef?: unknown }} [input]
 * @returns {{ timeEpoch: number, storyDay: number, eventDay: number | null, eventTimeLabel: string, warnings: string[] }}
 */
export function resolveEdgeTemporalFields({
    endClock = DEFAULT_NARRATIVE_CLOCK,
    storyTimeLabel = '',
    dayOffset = undefined,
    eventTimeRef = '',
} = {}) {
    const clock = normalizeNarrativeClock(endClock);
    const resolved = resolveEventTimeLabel({ eventTimeRef, storyTimeLabel });
    const warnings = [...resolved.warnings];

    let explicitOffset = null;
    if (dayOffset !== undefined && dayOffset !== null && dayOffset !== '') {
        const parsed = parseStrictFiniteNumber(dayOffset);
        if (!Number.isFinite(parsed)) {
            warnings.push('day_offset must be a finite integer; ignored.');
        } else {
            if (!Number.isInteger(parsed)) warnings.push('day_offset was non-integer; truncated toward zero.');
            let truncated = Math.trunc(parsed);
            if (truncated < -MAX_DAY_DELTA) {
                warnings.push(`day_offset fell below -MAX_DAY_DELTA (-${MAX_DAY_DELTA}); clamped.`);
                truncated = -MAX_DAY_DELTA;
            } else if (truncated > MAX_DAY_DELTA) {
                warnings.push(`day_offset exceeded MAX_DAY_DELTA (${MAX_DAY_DELTA}); clamped.`);
                truncated = MAX_DAY_DELTA;
            }
            explicitOffset = normalizeZero(truncated);
        }
    }

    let eventTimeLabel = resolved.eventTimeLabel;
    if (
        (resolved.resolutionKind === 'empty' || resolved.resolutionKind === 'dropped_vague')
        && explicitOffset !== null
        && explicitOffset !== 0
    ) {
        const derived = resolveEventTimeLabel({
            eventTimeRef: `${explicitOffset > 0 ? '+' : ''}${explicitOffset}d`,
            storyTimeLabel,
        });
        if (derived.eventTimeLabel) eventTimeLabel = derived.eventTimeLabel;
    }

    let effectiveOffset = 0;
    if (explicitOffset !== null && explicitOffset !== 0) {
        effectiveOffset = explicitOffset;
    } else if (resolved.inferredDayOffset !== null && resolved.inferredDayOffset !== 0) {
        effectiveOffset = resolved.inferredDayOffset;
    }

    let eventDay = null;
    if (effectiveOffset !== 0) {
        const rawTarget = clock.storyDay + effectiveOffset;
        const clamped = sanitizeEventDay(rawTarget);
        if (clamped !== rawTarget) warnings.push(`Computed event_day (${rawTarget}) clamped to ${clamped}.`);
        eventDay = clamped;
    }

    return { timeEpoch: clock.timeEpoch, storyDay: clock.storyDay, eventDay, eventTimeLabel, warnings };
}

function isPostTransitionEdgeMeta(meta, base, end) {
    if (!meta || typeof meta !== 'object') return false;

    const rawEpoch = meta.timeEpoch !== undefined ? meta.timeEpoch : meta.time_epoch;
    if (rawEpoch !== undefined && rawEpoch !== null && rawEpoch !== '') {
        const epochNum = parseStrictFiniteNumber(rawEpoch);
        if (Number.isFinite(epochNum) && Math.trunc(epochNum) < end.timeEpoch) return false;
    }

    const rawOffset = meta.dayOffset !== undefined ? meta.dayOffset : meta.day_offset;
    if (rawOffset !== undefined && rawOffset !== null && rawOffset !== '') {
        const offsetNum = parseStrictFiniteNumber(rawOffset);
        if (Number.isFinite(offsetNum) && Math.trunc(offsetNum) < 0) return false;
    }

    const rawEventDay = meta.eventDay !== undefined ? meta.eventDay : meta.event_day;
    if (rawEventDay !== undefined && rawEventDay !== null && rawEventDay !== '') {
        const edNum = parseStrictFiniteNumber(rawEventDay);
        if (Number.isFinite(edNum)) {
            const ed = Math.trunc(edNum);
            if (base.timeEpoch === end.timeEpoch && ed < end.storyDay) return false;
            if (base.timeEpoch < end.timeEpoch && ed < 0) return false;
        }
    }

    return true;
}

/**
 * Assigns monotonic per-slot `(timeEpoch, storyDay)` clocks across a multi-turn
 * extraction batch so rewinding or swiping to a pre-sleep slot cleanly snaps back
 * to `baseClock`, while the transition slot and all subsequent slots carry `endClock`.
 *
 * @param {{ baseClock?: unknown, endClock?: unknown, slotMesIds?: Iterable<number>, edgeMeta?: Array<Record<string, unknown>> }} [input]
 * @returns {Map<number, { timeEpoch: number, storyDay: number }>}
 */
export function assignBatchSlotClocks({
    baseClock = DEFAULT_NARRATIVE_CLOCK,
    endClock = baseClock,
    slotMesIds = [],
    edgeMeta = [],
} = {}) {
    const base = normalizeNarrativeClock(baseClock);
    const end = maxNarrativeClock(base, endClock);
    const out = new Map();

    const uniqueSlots = [];
    const seen = new Set();
    if (slotMesIds && typeof slotMesIds[Symbol.iterator] === 'function') {
        for (const rawId of slotMesIds) {
            const num = parseStrictFiniteNumber(rawId);
            if (!Number.isFinite(num)) continue;
            const id = normalizeZero(Math.trunc(num));
            if (seen.has(id)) continue;
            seen.add(id);
            uniqueSlots.push(id);
        }
    }
    if (uniqueSlots.length === 0) return out;
    uniqueSlots.sort((a, b) => a - b);

    if (uniqueSlots.length === 1 || compareNarrativeClocks(end, base) <= 0) {
        for (let i = 0; i < uniqueSlots.length; i++) {
            out.set(uniqueSlots[i], { timeEpoch: end.timeEpoch, storyDay: end.storyDay });
        }
        return out;
    }

    const slotSet = new Set(uniqueSlots);
    let transitionMesId = uniqueSlots[uniqueSlots.length - 1];

    if (Array.isArray(edgeMeta)) {
        for (let i = 0; i < edgeMeta.length; i++) {
            const meta = edgeMeta[i];
            if (!meta || typeof meta !== 'object') continue;
            const mesNum = parseStrictFiniteNumber(meta.sourceMesId ?? meta.source_mes_id ?? meta.mesId ?? meta.mes_id);
            if (!Number.isFinite(mesNum)) continue;
            const mesId = normalizeZero(Math.trunc(mesNum));
            if (slotSet.has(mesId) && isPostTransitionEdgeMeta(meta, base, end) && mesId < transitionMesId) {
                transitionMesId = mesId;
            }
        }
    }

    for (let i = 0; i < uniqueSlots.length; i++) {
        const mesId = uniqueSlots[i];
        const chosen = mesId < transitionMesId ? base : end;
        out.set(mesId, { timeEpoch: chosen.timeEpoch, storyDay: chosen.storyDay });
    }
    return out;
}

// -----------------------------------------------------------------------------
// Render-Time Deterministic Temporal Tag Formatter
// -----------------------------------------------------------------------------

function containsOnNonAlnumBoundary(haystackLower, needleLower) {
    if (!needleLower || needleLower.length > haystackLower.length) return false;
    let idx = haystackLower.indexOf(needleLower);
    while (idx !== -1) {
        const before = idx === 0 ? '' : haystackLower[idx - 1];
        const after = idx + needleLower.length >= haystackLower.length ? '' : haystackLower[idx + needleLower.length];
        if ((!before || !ALNUM_CHAR_RE.test(before)) && (!after || !ALNUM_CHAR_RE.test(after))) {
            return true;
        }
        idx = haystackLower.indexOf(needleLower, idx + 1);
    }
    return false;
}

function isSameTemporalLabel(eventLabel, storyLabel) {
    if (!eventLabel || !storyLabel) return false;
    const lowerEvent = eventLabel.toLowerCase();
    const lowerStory = storyLabel.toLowerCase();
    if (lowerEvent === lowerStory) return true;

    const gEvent = parseGregorianAnchor(eventLabel);
    const gStory = parseGregorianAnchor(storyLabel);
    if (gEvent && gStory) {
        return gEvent.kind === gStory.kind && gEvent.canonical === gStory.canonical;
    }
    // Never treat a coarser bare year (e.g. `"2023"` from `this_year`) as identical to `"8 May 2023"`.
    if (gStory && BARE_FOUR_DIGIT_YEAR_RE.test(eventLabel)) return false;

    const dEvent = parseDayNumberAnchor(eventLabel);
    const dStory = parseDayNumberAnchor(storyLabel);
    if (dEvent && dStory && dEvent.dayNumber === dStory.dayNumber && PURE_DAY_NUMBER_RE.test(eventLabel)) {
        return true;
    }

    return containsOnNonAlnumBoundary(lowerStory, lowerEvent);
}

function formatDayDeltaLabel(delta, { includeTodayLabel = false } = {}) {
    if (delta === 0) return includeTodayLabel ? 'Today' : '';
    if (delta === 1) return 'Yesterday';
    if (delta > 1) return `${delta} days ago`;
    if (delta === -1) return 'Tomorrow';
    return `In ${-delta} days`;
}

function formatEventSegment(eventLabel, storyLabel, redactEventTime) {
    if (!eventLabel) return '';
    // On unambiguously dated Gregorian / `Day N` chats, include `(noted <canonical>)` so
    // downstream LLMs never double-subtract relative phrasing inside verbatim `fact_text`
    // (e.g. `Event: 6 May 2023 (noted 8 May 2023)` alongside `"...two days ago"`).
    // Fantasy (`3E 427`) and undated (`"Dusk"`/`"Morning"`) labels return `null` from both
    // anchor parsers, preserving zero extra tokens on non-dated worlds.
    if (!redactEventTime && storyLabel) {
        const storyAnchor = parseGregorianAnchor(storyLabel) ?? parseDayNumberAnchor(storyLabel);
        if (storyAnchor && storyAnchor.canonical.toLowerCase() !== eventLabel.toLowerCase()) {
            return `Event: ${eventLabel} (noted ${storyAnchor.canonical})`;
        }
    }
    return `Event: ${eventLabel}`;
}

/**
 * Formats the inner temporal tag (without surrounding `[` `]`) for an episodic edge
 * given the active branch's `currentClock`.
 *
 * @param {Record<string, unknown>} edge
 * @param {unknown} [currentClock]
 * @param {{ includeTodayLabel?: boolean, redactEventTime?: boolean, redactRelativeAge?: boolean }} [options]
 * @returns {string}
 */
export function formatTemporalTag(
    edge,
    currentClock = DEFAULT_NARRATIVE_CLOCK,
    {
        includeTodayLabel = false,
        redactEventTime = false,
        redactRelativeAge = false,
    } = {},
) {
    const cur = normalizeNarrativeClock(currentClock);
    const { timeEpoch: edgeEpoch, storyDay: edgeStoryDay } = normalizeNarrativeClock(edge);

    const rawEventDay = redactEventTime
        ? null
        : sanitizeEventDay(edge?.eventDay !== undefined ? edge.eventDay : edge?.event_day);
    const storyLabel = sanitizeEventTimeLabel(
        edge?.storyTimeLabel !== undefined ? edge.storyTimeLabel : edge?.story_time_label,
    );
    const eventLabel = redactEventTime
        ? ''
        : sanitizeEventTimeLabel(
            edge?.eventTimeLabel !== undefined ? edge.eventTimeLabel : edge?.event_time_label,
        );

    const hasDistinctEventLabel = Boolean(eventLabel) && !isSameTemporalLabel(eventLabel, storyLabel);
    const hasShiftedEventDay = rawEventDay !== null && rawEventDay !== edgeStoryDay;

    // Case 1: Coarse or unanchored distinct event date -> suppress relative aging & preserve dated anchor note.
    if (rawEventDay === null && hasDistinctEventLabel) {
        return formatEventSegment(eventLabel, storyLabel, redactEventTime);
    }

    const parts = [];

    // Case 2: Explicitly backdated or future-dated edge (`eventDay !== storyDay`).
    if (hasShiftedEventDay) {
        if (!redactRelativeAge) {
            if (edgeEpoch < cur.timeEpoch) {
                parts.push('Earlier');
            } else if (edgeEpoch === cur.timeEpoch) {
                const age = formatDayDeltaLabel(cur.storyDay - rawEventDay, { includeTodayLabel: true });
                if (age) parts.push(age);
            }
        }
        if (eventLabel) parts.push(formatEventSegment(eventLabel, storyLabel, redactEventTime));
        return parts.join(' · ');
    }

    // Case 3: Standard same-day-ingested edge (`eventDay === null || eventDay === storyDay`).
    const isLegacyDayZero = cur.timeEpoch === 0 && cur.storyDay === 0;
    if (!redactRelativeAge && !isLegacyDayZero) {
        if (edgeEpoch < cur.timeEpoch) {
            parts.push('Earlier');
        } else if (edgeEpoch === cur.timeEpoch) {
            const delta = cur.storyDay - edgeStoryDay;
            if (delta >= 0) {
                const age = formatDayDeltaLabel(delta, { includeTodayLabel: Boolean(includeTodayLabel) });
                if (age) parts.push(age);
            }
        }
    }

    if (storyLabel) parts.push(storyLabel);
    if (hasDistinctEventLabel) parts.push(`Event: ${eventLabel}`);

    return parts.join(' · ');
}

// -----------------------------------------------------------------------------
// FTS5 Temporal Query Phrase Extractor
// -----------------------------------------------------------------------------

/**
 * Extracts canonical lowercase FTS5 date phrases from arbitrary user query text so
 * `'may'`, `'day'`, and single-digit days `'1'..'9'` survive stopword/short-token
 * stripping while keeping ordinary chitchat (`"May I ask how your day is?"`) empty (`[]`).
 *
 * @param {unknown} text
 * @returns {string[]}
 */
export function extractTemporalFtsPhrases(text) {
    if (typeof text !== 'string' || !text.trim()) return [];
    const clean = text
        .normalize('NFC')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '')
        .replace(/[\r\n\t]+/g, ' ');

    const phrases = [];
    const seen = new Set();

    const pushPhrase = phrase => {
        if (!phrase || seen.has(phrase) || phrases.length >= MAX_FTS_PHRASES) return;
        seen.add(phrase);
        phrases.push(phrase);
    };

    if (!hasFantasyOrSciFiMarkers(clean)) {
        const initialSpans = [];
        AMBIGUOUS_NUMERIC_DATE_GLOBAL_RE.lastIndex = 0;
        for (const m of clean.matchAll(AMBIGUOUS_NUMERIC_DATE_GLOBAL_RE)) {
            const start = m.index ?? 0;
            initialSpans.push([start, start + m[0].length]);
        }

        const { fullDates, monthYears, consumedSpans } = scanGregorianDates(clean, {
            initialSpans,
            rejectPrecedingDayWord: false,
        });

        for (let i = 0; i < fullDates.length; i++) {
            const { year, month, day } = fullDates[i];
            const mName = MONTH_LOWER_NAMES[month - 1];
            pushPhrase(`${day} ${mName} ${year}`);
            pushPhrase(`${mName} ${day} ${year}`);
            pushPhrase(`${day} ${mName}`);
            pushPhrase(`${mName} ${day}`);
            pushPhrase(`${mName} ${year}`);
        }
        for (let i = 0; i < monthYears.length; i++) {
            pushPhrase(`${MONTH_LOWER_NAMES[monthYears[i].month - 1]} ${monthYears[i].year}`);
        }

        // Yearless Day + Month (`7 May`, `7th of May`) & Month + Day (`May 7`, `May 7th`)
        DM_PARTIAL_GLOBAL_RE.lastIndex = 0;
        for (const m of clean.matchAll(DM_PARTIAL_GLOBAL_RE)) {
            const start = m.index ?? 0;
            const end = start + m[0].length;
            if (overlapsAnySpan(start, end, consumedSpans)) continue;
            if (PRECEDING_DAY_WORD_RE.test(clean.slice(0, start))) continue;
            const day = Number(m[1]);
            const month = MONTH_LOOKUP[m[2].toLowerCase()];
            if (month && day >= 1 && day <= MAX_DAYS_PER_MONTH[month]) {
                consumedSpans.push([start, end]);
                const mName = MONTH_LOWER_NAMES[month - 1];
                pushPhrase(`${day} ${mName}`);
                pushPhrase(`${mName} ${day}`);
            }
        }

        MD_PARTIAL_GLOBAL_RE.lastIndex = 0;
        for (const m of clean.matchAll(MD_PARTIAL_GLOBAL_RE)) {
            const start = m.index ?? 0;
            const end = start + m[0].length;
            if (overlapsAnySpan(start, end, consumedSpans)) continue;
            const month = MONTH_LOOKUP[m[1].toLowerCase()];
            const day = Number(m[2]);
            if (month && day >= 1 && day <= MAX_DAYS_PER_MONTH[month]) {
                consumedSpans.push([start, end]);
                const mName = MONTH_LOWER_NAMES[month - 1];
                pushPhrase(`${day} ${mName}`);
                pushPhrase(`${mName} ${day}`);
            }
        }
    }

    // Campaign Day N (`Day 7`, `Day #12`, `day 07`)
    DAY_NUMBER_GLOBAL_RE.lastIndex = 0;
    for (const m of clean.matchAll(DAY_NUMBER_GLOBAL_RE)) {
        const after = clean.slice((m.index ?? 0) + m[0].length);
        if (FTS_DAY_TRAILING_UNIT_RE.test(after)) continue;
        const dayNum = Number.parseInt(m[1], 10);
        if (Number.isFinite(dayNum) && dayNum >= 1 && dayNum <= MAX_DAY_NUMBER_ANCHOR) {
            pushPhrase(`day ${dayNum}`);
        }
    }

    return phrases;
}
