import Bucket from './bucket';
import Properties from './properties';
import StringSource from './string-source';
import {clipString} from './util';
import {PropValueIterator} from './validation';
import VTComplex from './validation-complex';
import VTFunctions from './validation-functions';
import VTSimple from './validation-simple';

const rxAltSep = /\s*\|\s*/;
const rxAndAndSep = /\s*&&\s*/y;
const rxBraces = /{\s*(\d+)\s*(?:(,)\s*(?:(\d+)\s*)?)?}/y; // {n,} = {n,Infinity}
const rxComma = /\s*,/y;
const rxFuncBegin = /([-\w]+)\(\s*(\))?/y;
const rxFuncEnd = /\s*\)/y;
const rxGroupBegin = /\[\s*/y;
const rxGroupEnd = /\s*]/y;
const rxOrOrSep = /\s*\|\|\s*/y;
const rxOrSep = /\s*\|(?!\|)\s*/y;
const rxPlainTextAlt = /[-\w]+(?:\s*\|\s*[-\w]+)*(?=\s*\|(?!\|)\s*|\s*]|\s+\)|\s*$)/y;
const rxSeqSep = /\s+(?![&|)\]])/y;
const rxTerm = /<[^>\s]+>|"[^"]*"|'[^']*'|[^\s?*+#{}()[\]|&]+/y;

/**
 * This class implements a combinator library for matcher functions.
 * https://developer.mozilla.org/docs/Web/CSS/Value_definition_syntax#Component_value_combinators
 * @prop {(expr: PropValueIterator, p: Token) => boolean} [test]
 */
export default class Matcher {
  /**
   * @param {number} [meta] - for alt/seq/many/braces that control matchers
   */
  constructor(meta) {
    this._meta = meta;
    /** original unprocessed grammar */
    this._string = '';
  }

  /**
   * @param {PropValueIterator} expr
   * @param {Token} [p]
   * @return {boolean}
   */
  match(expr, p) {
    const pp = expr.parts;
    let {i} = expr;
    p ||= i < pp.length && pp[i];
    if (!p)
      return (/**@type{BracesMatcher}*/this).min === 0;
    let res = this._meta;
    if (res === ALT) {
      let max = 0;
      let maxRes;
      for (const m of (/**@type{AltMatcher}*/this).ms) {
        if ((res = m.match(expr, p))) {
          maxRes = res;
          max = Math.max(max, expr.i);
          if (!expr.hasNext) break;
          expr.i = i;
        }
      }
      if (maxRes) {
        res = maxRes;
        expr.i = max;
      }
    } else if (res) {
      res = this.test(expr, p);
    } else {
      res = p.is & IS_VAR ||
        (((res = (/**@type{SimpleMatcher}*/this).fn)) ? !!res(p) : this.test(expr, p)) ||
        expr.tryAttr && p.is & IS_ATTR;
      if (res && expr.i < pp.length)
        ++expr.i;
    }
    if (res) i = expr.i; else expr.i = i;
    if (i < pp.length && (/**@type{BracesMatcher}*/this).eatComma && pp[i].id === COMMA)
      ++expr.i;
    return res;
  }

  toString() {
    return this._string;
  }

  braces(min, max, marker, sep, outlier, eatComma) {
    // eslint-disable-next-line no-use-before-define
    return new BracesMatcher(this, min, max, marker,
      sep && typeof sep === 'string' ? singleTerm(sep) : sep,
      outlier, eatComma,
    );
  }
}

/**
 * ALT: OROR [ " | " OROR ]*  (exactly one matches)
 */
export class AltMatcher extends Matcher {
  /** @param {Matcher[]} ms */
  constructor(ms) {
    super(ALT);
    this.ms = ms;
  }

  toString(prec) {
    return (prec = prec > ALT ? '[ ' : '') +
      (this._string || this.ms.map(m => m.toString(ALT)).join(' | ')) +
      (prec ? ' ]' : '');
  }
}

/**
 * MOD: "?" | "*" | "+" | "#" | "!" | "{" | "#{"
 * @param {StringSource} src
 * @return {Matcher}
 */
class BracesMatcher extends Matcher {
  /**
   * @param {Matcher} m
   * @param {number} min
   * @param {number} max
   * @param {string} [marker]
   * @param {string|Matcher} [sep]
   * @param {Matcher} [outlier] one optional nonstandard item in the series
   * @param {boolean} [eatComma] both on miss & hit
   */
  constructor(m, min, max, marker, sep, outlier, eatComma) {
    super(MOD);
    this.m = m;
    this.min = min;
    this.max = max;
    this.marker = marker;
    this.sep = sep;
    this.outlier = outlier;
    this.eatComma = eatComma;
  }

  /**
   * @param {PropValueIterator} expr
   * @param {Token} p
   * @return {boolean|number}
   */
  test(expr, p) {
    const {min, max, sep, m} = this;
    let {outlier} = this;
    let num = 0;
    let lastSep;
    while (num < max + !!outlier
        && (m.match(expr, p) && ++num || outlier?.match(expr, p) && !(outlier = null))
        && (!sep || (lastSep = sep.match(expr)))) {
      p = undefined; // clearing because expr points to the next part now
    }
    if (lastSep)
      expr.i--;
    return num >= min && (num || true);
  }

  toString() {
    const {marker, min, max} = this;
    return this._string || (this.m.toString(MOD) + (marker || '') + (
      !marker || marker === '#' && !(min === 1 || max === Infinity)
        ? `{${min}${min === max ? '' : `,${max === Infinity ? '' : max}`}}`
        : ''));
  }
}

/**
 * TERM: <fn:listName> | name() | name( body )
 */
class FuncMatcher extends Matcher {
  /**
   * @param {{}} [list]
   * @param {string} [name]
   * @param {string} [body]
   */
  constructor(list, name, body) {
    super();
    this.list = list;
    this.name = name;
    this.body = body;
  }

  /**
   * @param {PropValueIterator} expr
   * @param {Token} p
   * @return {!boolean|number|void}
   */
  test(expr, p) {
    const name = p.name;
    if (!name || p.vendor)
      return !!name;
    let e, m, vi;
    const {list} = this;
    if (list)
      m = list[name]; // VTFunctions doesn't have vendor-prefixed names
    else if (name === (e = this.name) || (vi = p.prefix) && vi + name === e)
      m = this.body;
    if (!m)
      return m != null; // true = no check if `body` is false i.e. no specs for params
    if ((e = p.expr)) {
      if (e.is & IS_VAR) return true;
      else vi = new PropValueIterator(e);
    }
    if (!(m instanceof Matcher)) {
      m = (typeof m === 'function' ? m(Matcher) : cache[m] || parse(m));
      if (list) list[name] = m;
    }
    if (!e)
      return m.min === 0;
    return m.match(vi) && vi.i >= vi.parts.length
      || !(expr.badFunc = [e, m]);
  }

  toString(prec) {
    let s = this.name;
    return s ? this._string || `${s}(${(s = this.body) && !prec ? ` ${s} ` : ''})`
      : (prec > ALT ? '[ ' : '') +
        (this._string || Object.keys(this.list).join('() | ') + '()') +
        (prec > ALT ? ' ]' : '');
  }
}

/**
 * OROR: ANDAND [ " || " ANDAND ]*  (at least one matches in any order)
 * This will backtrack through even successful matches to try to
 * maximize the number of items matched.
 */
class ManyMatcher extends Matcher {
  /**
   * @param {boolean[] | false} [req]
   * @param {Matcher[]} ms
   */
  constructor(req, ms) {
    super(OROR);
    this.ms = ms;
    this.req = req === true ? Array(ms.length).fill(true)
      : req ?? ms.map(m => (/**@type{BracesMatcher}*/m).min !== 0);
  }

  /**
   * @param {PropValueIterator} expr
   * @return {!boolean}
   */
  test(expr) {
    const state = [];
    state.expr = expr;
    state.max = 0;
    // If couldn't get a complete match, retrace our steps to make the
    // match with the maximum # of required elements.
    if (!this._testRun(state, 0))
      this._testRun(state, 0, true);
    if (!this.req)
      return state.max > 0;
    // Use finer-grained specification of which matchers are required.
    for (let i = 0; i < this.req.length; i++)
      if (this.req[i] && !state[i])
        return false;
    return true;
  }

  _testRun(state, count, retry) {
    const {expr} = state;
    const {ms} = this;
    for (let i = 0, ei, x; i < ms.length; i++) {
      if (!state[i] && (
        (ei = expr.i) + 1 > expr.parts.length ||
        (x = ms[i].match(expr)) && (x > 1 || x === 1 || ms[i].min !== 0)
        // Seeing only real matches e.g. <foo> inside <foo>? or <foo>* or <foo>#{0,n}
        // Not using `>=` because `true>=1` and we don't want booleans here
      )) {
        state[i] = true;
        if (this._testRun(state, count + (!this.req || this.req[i] ? 1 : 0), retry))
          return true;
        state[i] = false;
        expr.i = ei;
      }
    }
    if (retry) return count === state.max;
    state.max = Math.max(state.max, count);
    return count === ms.length;
  }

  toString(prec) {
    const {req} = this;
    const p = req ? ANDAND : OROR;
    const s = this._string || this.ms.map((m, i) =>
      !req || req[i]
        ? m.toString(p)
        : m.toString(MOD).replace(/[^?]$/, '$&?'),
    ).join(req ? ' && ' : ' || ');
    return prec > p ? `[ ${s} ]` : s;
  }
}

/**
 * SEQ: TERM [" " TERM]*
 * Matching terms in specified order.
 * Space is mandatory between terms e.g. [foo <type> , <term> bar]
 * @param {StringSource} src
 * @return {Matcher}
 */
class SeqMatcher extends Matcher {
  /**
   * @param {Matcher[]} ms - must have at least two items
   * @param {boolean} [some] something must match when everything is optional
   */
  constructor(ms, some) {
    super(SEQ);
    this.ms = ms;
    this.some = some;
  }

  /**
   * @param {PropValueIterator} expr
   * @param {Token} p
   * @return {!boolean}
   */
  test(expr, p) {
    let ok = !this.some;
    let res;
    for (const m of this.ms) {
      if (!(res = m.match(expr, p)))
        return;
      if (!ok && typeof res === 'number'/* BracesMatcher.test() returns >= 1 */)
        ok = true;
      p = undefined;
    }
    return ok;
  }

  toString(prec) {
    return (prec = prec > SEQ ? '[ ' : '') +
      (this._string || this.ms.map(m => m.toString(SEQ)).join(' ')) +
      (prec ? ' ]' : '');
  }
}

/**
 * TERM: <type>
 */
class SimpleMatcher extends Matcher {
  /**
   * @param {(p: Token) => ?} fn
   */
  constructor(fn) {
    super();
    this.fn = fn;
  }
}

/**
 * TERM: literal [ | literal]+
 */
class StringsMatcher extends Matcher {
  /** @type {Bucket} */
  bu;
  /**
   * @param {?} expr
   * @param {Token} p
   * @return {!boolean}
   */
  test(expr, p) {
    const bu = this.bu ||= new Bucket(this._string, rxAltSep);
    return bu.has(p) // the bucket may have -vendor-prefixed-text too
      || p.vendor && bu.has(p, undefined, p.vendor >> 16) || false;
  }

  toString(prec) {
    return prec > ALT && (this.bu ? this.bu.map.size > 1 : rxAltSep.test(this._string))
      ? `[ ${this._string} ]`
      : this._string;
  }
}

/** Simple recursive-descent parseAlt to build matchers from strings.
 * @param {string} str
 * @return {Matcher}
 */
export const parse = Matcher.parse = str => {
  const source = new StringSource(str);
  const res = parseAlt(source);
  if (!source.eof()) {
    const {offset: i, string} = source;
    throw new Error(`Internal grammar error. Unexpected "${
      clipString(string.slice(i, 31), 30)}" at position ${i} in "${string}".`);
  }
  cache[str] = res;
  return res;
};

/**
 * ALT: OROR [ " | " OROR ]*  (exactly one matches)
 * OROR: ANDAND [ " || " ANDAND ]*  (at least one matches in any order)
 * ANDAND: SEQ [ " && " SEQ ]*  (all match in any order)
 * SEQ: TERM [" " TERM]*  (all match in specified order)
 * TERM: [ "<" type ">" | literal | "[ " ALT " ]" | fn "()" | fn "( " ALT " )" ] MOD?
 * MOD: "?" | "*" | "+" | "#" | "!" | [ "{" | "#{" ] <num>[,[<num>]?]? "}" ]
 * The specified literal spaces like " | " are optional except " " in SEQ (i.e. \s+)
 * @param {StringSource} src
 * @return {Matcher}
 */
const parseAlt = src => {
  const alts = [];
  let literals;
  let litIndex;
  do {
    let s = src.peek();
    /* a-z - */
    if ((s >= CC`a` && s <= CC`z` || s === CC`-`) && (s = src.readMatch(rxPlainTextAlt))) {
      literals ??= (litIndex = alts.length, []);
      literals.push(s);
    } else {
      const ors = [];
      do {
        const ands = [];
        do {
          const seq = [];
          do {
            seq.push(parseTerm(src));
          } while (src.readMatch(rxSeqSep));
          ands.push(seq.length > 1 ? new SeqMatcher(seq) : seq[0]);
        } while (src.readMatch(rxAndAndSep));
        ors.push(ands.length > 1 ? new ManyMatcher(null, ands) : ands[0]);
      } while (src.readMatch(rxOrOrSep));
      let single;
      if (ors.length === 1 && (single = ors[0]) && single instanceof StringsMatcher) {
        literals ??= (litIndex = alts.length, []);
        literals.push(single._string);
      } else {
        alts.push(single || new ManyMatcher(false, ors));
      }
    }
  } while (src.readMatch(rxOrSep));
  if (literals)
    alts.splice(litIndex, 0, singleTerm(literals.join(' | ')));
  return alts.length > 1 ? new AltMatcher(alts) : alts[0];
};

/**
 * @param {StringSource} src
 * @return {Matcher}
 */
const parseTerm = src => {
  let m, fn;
  fn = src.peek();
  if (/* [ */ fn === 91 && src.readMatch(rxGroupBegin)) {
    m = parseAlt(src);
    if (!src.readMatch(rxGroupEnd))
      parsingFailed(src, rxGroupEnd);
  } else if (/* a-z - */
    (fn >= CC`a` && fn <= CC`z` || fn === CC`-`) &&
    (fn = src.readMatch(rxFuncBegin, true))
  ) {
    m = new FuncMatcher(
      null,
      fn[1].toLowerCase(),
      fn[2] // if there's no inline body grammar in `src`
        ? VTFunctions._[fn[1]] || false /* for FuncMatcher.test */
        : parseAlt(src),
    );
    if (!fn[2] && !src.readMatch(rxFuncEnd)) parsingFailed(src, rxFuncEnd);
  } else {
    m = singleTerm(src.readMatch(rxTerm) || parsingFailed(src, rxTerm));
  }
  fn = src.peek();
  if (fn === CC`{` || fn === CC`#` && src.peek(2) === CC`{`) {
    const hash = fn === CC`#` ? src.read() : '';
    const [, a, comma, b = comma ? Infinity : a] = src.readMatch(rxBraces, true)
      || parsingFailed(src, rxBraces);
    m = m.braces(+a, +b, hash, hash && ',');
    if (src.peek() === CC`?`) {
      src.read();
      if (+a === 1) m.min = 0; // modify 1->0 inplace
      else m = m.braces(0, 1, '?');
    }
    fn = 0;
  } else if (fn === CC`?`) {
    m = m.braces(0, 1, '?');
  } else if (fn === CC`*`) {
    m = m.braces(0, Infinity, '*');
  } else if (fn === CC`+`) {
    m = m.braces(1, Infinity, '+');
  } else if (fn === CC`#`) {
    fn = src.peek(2) !== CC`?` ? 1 : (src.read(2), 0);
    m = m.braces(fn, Infinity, '#', ',');
  } else if (fn === CC`!`) {
    if (!(m instanceof SeqMatcher))
      parsingFailed(src, '"!" is only allowed after "]"');
    (/**@type{SeqMatcher}*/m).some = true;
  } else fn = 0;
  if (fn) src.read();
  if (m.min === 0 && src.readMatch(rxComma))
    m.eatComma = true;
  return m;
};

/**
 * @param {StringSource} src
 * @param {RegExp|string} m
 * @throws
 */
const parsingFailed = (src, m) => {
  throw new Error('Internal grammar error. ' +
    `Expected ${m} at ${src.offset} in ${src.string}`);
};

/** Matcher for a single type
 * @param {string} str
 * @return {Matcher}
 */
export const singleTerm = Matcher.term = str => {
  const origStr = str;
  let m = cache[str = str.toLowerCase()];
  if (m) return m;
  if (str.charCodeAt(0) !== CC`<`) {
    m = new StringsMatcher();
    m._string = origStr;
  } else if (str.startsWith('<fn:')) {
    m = new FuncMatcher(VTFunctions[origStr.slice(4, -1)]);
  } else if ((m = VTSimple[str])) {
    m = new SimpleMatcher(m);
    m._string = str;
  } else {
    m = VTComplex[str] || Properties[str.slice(1, -1)];
    if (!m) throw new Error(`Unknown grammar term ${str}`);
    m = m instanceof Matcher ? m : m.call ? m(Matcher) : cache[m] || parse(m);
    if (str === '<url>') m._string = origStr;
  }
  cache[str] = m;
  return m;
};


/** @type {{[key:string]: Matcher}} */
const cache = Matcher.cache = {__proto__: null};
// Precedence of combinators.
const MOD = Matcher.MOD = 5;
const SEQ = Matcher.SEQ = 4;
const ANDAND = Matcher.ANDAND = 3;
const OROR = Matcher.OROR = 2;
const ALT = Matcher.ALT = 1;
