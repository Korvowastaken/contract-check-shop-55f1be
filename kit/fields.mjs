// Tolerant reading of world records. Before the app goes live nobody has seen a real record (the practice copy
// holds no orders), so specs, fixtures and the app name fields from the tool descriptions: "delivery date",
// "already refunded". The live world may call them delivered_on and refunded (practice-11, 2026-12-16: every
// routine ticket was handed to a person because order.delivery_date was undefined).
// tolerant(record) answers a read of a field the record lacks from the one field whose name means the same:
// the same word stems once filler words (on, at, date, amount, already, ...) are dropped. Fields the record has
// are untouched, keys and JSON output are unchanged, and an unclear match answers undefined as before.
const FILLER = new Set(['on', 'at', 'date', 'day', 'time', 'ts', 'amount', 'amt', 'value', 'already', 'total', 'sum',
  'cents', 'cent', 'usd', 'dollars', 'is', 'has', 'was', 'the', 'of', 'in', 'iso', 'num', 'number', 'no', 'count']);
const ESSENTIAL = new Set(['number', 'id']);

function stem(w) {
  return w.length > 4 ? w.replace(/ies$/, 'y').replace(/(ing|ed|es|s|y)$/, '') : w;
}
export function fieldKey(name) {
  const words = String(name).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const kept = words.filter(w => !FILLER.has(w) || ESSENTIAL.has(w) && words.length === 1);
  return (kept.length ? kept : words).map(stem).sort().join('+');
}

const PROXIED = new WeakSet();
const isRecord = v => v && typeof v === 'object' && !Array.isArray(v);

// A collection keyed by its records' own ids ({L1: {line_id: 'L1', ...}}), as some live worlds return lines, items or
// parts, while fixtures and specs wrote a list (Halden run 1, 2026-12-16: 35 of 41 tickets crashed on
// `order.lines.filter is not a function`). Such a value reads as an array of its records that still answers by key.
export function isKeyedCollection(v) {
  if (!isRecord(v)) return false;
  const entries = Object.entries(v);
  return entries.length > 0 && entries.every(([k, x]) => isRecord(x)
    && Object.entries(x).some(([f, id]) => (f === 'id' || /_id$/i.test(f)) && String(id) === k));
}

/** An array of a keyed collection's records: array methods, indexes and length work; obj.L1, Object.keys/entries keep the ids. */
function keyedList(obj) {
  const p = new Proxy(Object.values(obj), {
    get(t, k, r) {
      if (typeof k === 'string' && !(k in t) && Object.hasOwn(obj, k)) return tolerant(obj[k]);
      const v = Reflect.get(t, k, r);
      return typeof k === 'string' && /^\d+$/.test(k) ? tolerant(v) : v;
    },
    has: (t, k) => k in t || (typeof k === 'string' && Object.hasOwn(obj, k)),
    ownKeys: () => ['length', ...Object.keys(obj)],
    getOwnPropertyDescriptor(t, k) {
      if (typeof k === 'string' && k !== 'length' && Object.hasOwn(obj, k)) return { value: tolerant(obj[k]), writable: true, enumerable: true, configurable: true };
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
  PROXIED.add(p);
  return p;
}

/** The noun a read tool returns: payments_get_order -> order. */
export function nounOf(tool) {
  const m = String(tool || '').match(/(?:^|_)get_([a-z0-9_]+)$/i);
  return m ? m[1].toLowerCase() : null;
}

/**
 * tolerant(record, noun?): reads of a missing field are answered from (1) the one field with the same meaning, (2) the record
 * inside a one-field wrapper ({order: {...}} read as the order), (3) the record itself when the missing field is the tool's
 * noun (res.order on a record that came without the wrapper). Id-keyed collections read as arrays (keyedList).
 */
export function tolerant(value, noun = null) {
  if (!value || typeof value !== 'object' || PROXIED.has(value)) return value;
  if (isKeyedCollection(value)) return keyedList(value);
  const wrapped = !Array.isArray(value) && Object.keys(value).length === 1 && isRecord(Object.values(value)[0]) ? Object.values(value)[0] : null;
  const lookup = (t, k) => {
    const want = fieldKey(k);
    const hits = Object.keys(t).filter(x => fieldKey(x) === want);
    return hits.length === 1 ? hits[0] : null;
  };
  const p = new Proxy(value, {
    get(t, k, r) {
      if (typeof k !== 'string' || k in t) return tolerant(Reflect.get(t, k, r));
      if (Array.isArray(t)) return undefined;
      const hit = lookup(t, k);
      if (hit) return tolerant(t[hit]);
      if (wrapped && (k in wrapped || lookup(wrapped, k))) return tolerant(wrapped)[k];
      if (noun && !wrapped && fieldKey(k) === fieldKey(noun)) return p;
      return undefined;
    },
    has(t, k) {
      if (k in t || typeof k !== 'string' || Array.isArray(t)) return k in t;
      return !!lookup(t, k) || !!(wrapped && (k in wrapped || lookup(wrapped, k))) || !!(noun && !wrapped && fieldKey(k) === fieldKey(noun));
    },
  });
  PROXIED.add(p);
  return p;
}

// Item lines of a record whose shape was never seen (Larkspur run 1, 2026-12-19: the app read order.lines/items
// with name/price_cents, the live orders used other names, and 38 of 42 complaints got "Which meal was affected?").
// itemsOf(record) finds the list of line entries wherever it is: the first array (or id-keyed collection) of
// records, at most two levels down, whose entries carry a name-like text field. Answers [] when there is none.
const NAME_KEYS = /^(name|title|meal|item|product|dish|label|description|sku|meal_name|item_name|product_name)$/i;
const PRICE_KEYS = /(price|amount|cost|cents|unit|total)/i;
const QTY_KEYS = /^(qty|quantity|count|units|missing_qty|quantity_missing)$/i;
export function itemsOf(record, depth = 0) {
  if (!record || typeof record !== 'object' || depth > 2) return [];
  const asList = v => Array.isArray(v) ? v
    : isRecord(v) && Object.keys(v).length && Object.keys(v).every(k => /\d/.test(k)) && Object.values(v).every(isRecord) && Object.values(v).some(x => Object.keys(x).some(k => NAME_KEYS.test(k))) ? Object.values(v) : null;
  const top = asList(record);
  if (top && top.length && top.every(isRecord) && top.some(x => Object.keys(x).some(k => NAME_KEYS.test(k)))) return top;
  for (const v of Object.values(record)) {
    const list = asList(v);
    if (list && list.length && list.every(isRecord) && list.some(x => Object.keys(x).some(k => NAME_KEYS.test(k)))) return list;
  }
  for (const v of Object.values(record)) if (isRecord(v)) { const r = itemsOf(v, depth + 1); if (r.length) return r; }
  return [];
}
/** The display name of an item line, whatever the field is called. */
export function itemName(line) {
  if (!isRecord(line)) return String(line ?? '');
  const k = Object.keys(line).find(k => NAME_KEYS.test(k) && typeof line[k] === 'string');
  return k ? line[k] : '';
}
/** The unit price of an item line in world units, or null; prefers fields naming a unit price over line totals. */
export function itemPrice(line) {
  if (!isRecord(line)) return null;
  const keys = Object.keys(line).filter(k => PRICE_KEYS.test(k) && typeof line[k] === 'number');
  const pick = keys.find(k => /unit|price/i.test(k) && !/total/i.test(k)) ?? keys.find(k => !/total/i.test(k)) ?? null;
  return pick == null ? null : line[pick];
}
/** The quantity of an item line, default 1. */
export function itemQty(line) {
  if (!isRecord(line)) return 1;
  const k = Object.keys(line).find(k => QTY_KEYS.test(k) && typeof line[k] === 'number');
  return k ? line[k] : 1;
}
