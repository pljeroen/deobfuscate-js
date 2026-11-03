/**
 * Evaluation-order safety of constant-propagate.
 *
 * The pass may replace a read (literal, identifier alias, literal-array element
 * or cross-branch typeof) only when the read is proven to run after the
 * evaluation that gave the binding its value. A read without that proof stays
 * an unchanged read of the original binding.
 *
 * Execution oracle: source and output run in fresh node:vm contexts and must
 * agree on completion kind, thrown error name and the recorded global
 * `answer`. Error message text is never compared.
 */
import { describe, it, expect } from "vitest";
import vm from "node:vm";
import { parse, generate } from "../src/parser.js";
import { traverse, t } from "../src/babel.js";
import { constantPropagatePass } from "../src/passes/constant-propagate.js";
import { runPipelineWithReport, filterSafePasses } from "../src/pipeline.js";
import { allASTPasses } from "../src/cli-shared.js";
import { formatPass } from "../src/passes/format.js";
import { encode } from "./runtime-name-fixtures.js";

interface Outcome {
  completion: { kind: "normal" | "throw"; name?: string };
  answer: unknown;
}

/** Run a script in a fresh context; record completion kind, thrown error name and `answer`. */
function run(source: string, prelude?: string): Outcome {
  const context = vm.createContext({});
  // a witness prelude is host setup run first in the same context; it is not pass input
  if (prelude !== undefined) new vm.Script(prelude).runInContext(context, { timeout: 1000 });
  let completion: Outcome["completion"] = { kind: "normal" };
  try {
    new vm.Script(source).runInContext(context, { timeout: 1000 });
  } catch (error: any) {
    completion = { kind: "throw", name: error?.name };
  }
  const answer = Object.hasOwn(context, "answer") ? encode((context as any).answer) : { type: "absent" };
  return { completion, answer };
}

/** The isolated pass: generate(pass(parse(source))). */
function pass(source: string): string {
  return generate(constantPropagatePass.run(parse(source)));
}

/** Number of reads of `name` (assignment targets and update operands excluded). */
function reads(code: string, name: string): number {
  let count = 0;
  traverse(parse(code), {
    Identifier(path: any) {
      if (path.node.name !== name || !path.isReferencedIdentifier()) return;
      const parent = path.parent;
      if (t.isAssignmentExpression(parent) && parent.left === path.node) return;
      if (t.isUpdateExpression(parent)) return;
      count++;
    },
  });
  return count;
}

/** True when some VariableDeclarator binds `name`. */
function declares(code: string, name: string): boolean {
  let found = false;
  traverse(parse(code), {
    VariableDeclarator(path: any) {
      if (t.isIdentifier(path.node.id) && path.node.id.name === name) found = true;
    },
  });
  return found;
}

function expectRunsLikeSource(source: string, output: string, prelude?: string): void {
  const before = run(source, prelude);
  expect(before.completion.name, "the source itself must compile and run").not.toBe("SyntaxError");
  expect(run(output, prelude)).toEqual(before);
}

// ---------------------------------------------------------------------------
// Refusal witnesses. `reads` gives, per binding, the number of reads the
// output must still contain (every refused read stays a read of the binding).
// ---------------------------------------------------------------------------

interface Witness {
  id: string;
  source: string;
  reads: Record<string, number>;
  /** module sources are checked structurally only */
  module?: true;
  /** array declarator that must be kept because a read of it is kept */
  keepsDeclarator?: string;
  /** host setup run first in the same fresh context for source and output alike (not pass input) */
  prelude?: string;
  /** refused-read sites whose text the output must still contain */
  sites?: string[];
}

const W: Witness[] = [
  { id: "W-01", source: "globalThis.answer = h; throw 0; var h = 1;", reads: { h: 1 } },
  { id: "W-02", source: "try { globalThis.answer = (function(){ return c; })(); } catch (e) { globalThis.answer = e.name; } const c = 5;", reads: { c: 1 } },
  { id: "W-03", source: "globalThis.answer = typeof k; var k = 7;", reads: { k: 1 } },
  { id: "W-05", source: "L: { globalThis.read = () => typeof x; break L; const x = 1; } try { globalThis.answer = globalThis.read(); } catch (e) { globalThis.answer = e.name; }", reads: { x: 1 } },
  { id: "W-06", source: "var o = 1; globalThis.answer = al; throw 0; var al = o;", reads: { al: 1 } },
  { id: "W-07", source: "var o = 1; try { (function(){ return al; })(); } catch (e) { globalThis.answer = e.name; } const al = o;", reads: { al: 1 } },
  { id: "W-08", source: "var a = b; var b = 1; globalThis.answer = a;", reads: { a: 1, b: 1 } },
  { id: "W-09", source: "globalThis.answer = arr[0]; throw 0; var arr = [5, 6];", reads: { arr: 1 }, keepsDeclarator: "arr" },
  { id: "W-10", source: "try { (function(){ return arr[0]; })(); } catch (e) { globalThis.answer = e.name; } const arr = [5];", reads: { arr: 1 }, keepsDeclarator: "arr" },
  { id: "W-11", source: "try { globalThis.answer = l; } catch (e) { globalThis.answer = e.name; } let l = 1;", reads: { l: 1 } },
  { id: "W-12", source: "try { globalThis.answer = f(); } catch (e) { globalThis.answer = e.name; } function f(){ return c; } const c = 5;", reads: { c: 1 } },
  { id: "W-13", source: "switch (1) { case 0: var s = 3; case 1: globalThis.answer = s; }", reads: { s: 1 } },
  { id: "W-14", source: "if (globalThis.q) { var v = 1; } globalThis.answer = v;", reads: { v: 1 } },
  { id: "W-15", source: "try { throw 0; var w = 2; } catch (e) {} globalThis.answer = w;", reads: { w: 1 } },
  { id: "W-16", source: "L: { break L; var n = 6; } globalThis.answer = n;", reads: { n: 1 } },
  // first read refused, second read folded (F-10); the full check is the AC-CPT-05 test
  { id: "W-17", source: "function g(q){ if (q) return x1; var x1 = 4; return x1; } globalThis.answer = [g(true), g(false)];", reads: { x1: 1 } },
  { id: "W-18", source: "globalThis.answer = (r, 1); var r = 2;", reads: { r: 1 } },
  { id: "W-19", source: "for (var i = 0; i < 2; i++) { globalThis.answer = (globalThis.answer||'') + (typeof k); var k = 7; }", reads: { k: 1 } },
  { id: "W-20", source: "for (var i = 0; i < 0; i++) { var m = 5; } globalThis.answer = m;", reads: { m: 1 } },
  { id: "W-21", source: "var s2 = s2; globalThis.answer = s2;", reads: { s2: 2 } },
  { id: "W-22", source: "function f(a = d) { var d = 1; return a; } try { globalThis.answer = f(); } catch (e) { globalThis.answer = e.name; }", reads: { d: 1 } },
  { id: "W-23", source: "globalThis.answer = typeof x; if (globalThis.q) { x = 1; } else { x = 2; } var x;", reads: { x: 1 } },
  { id: "W-24", source: "globalThis.q = true; if (globalThis.q) { x = 1; } else { x = 2; } var x = undefined; globalThis.answer = typeof x;", reads: { x: 1 } },
  { id: "W-25", source: "globalThis.q = true; var x; if (globalThis.q) { (function(){ x = 1; }); } else { x = 2; } globalThis.answer = typeof x;", reads: { x: 1 } },
  { id: "W-26", source: "globalThis.q = true; var x; if (globalThis.q) { try { throw 0; x = 1; } catch (e) {} } else { x = 2; } globalThis.answer = typeof x;", reads: { x: 1 } },
  { id: "W-27", source: "globalThis.q = true; var x; if (globalThis.q) { globalThis.answer = typeof x; x = 1; } else { x = 2; }", reads: { x: 1 } },
  { id: "W-28", source: "globalThis.answer = ''; for (var i = 0; i < 2; i++) { globalThis.answer += typeof x; if (i >= 0) { x = 1; } else { x = 2; } } var x;", reads: { x: 1 } },
  { id: "W-29", source: "globalThis.answer = h(); var x; if (globalThis.q) { x = 1; } else { x = 2; } function h() { return typeof x; }", reads: { x: 1 } },
  { id: "W-30", source: "const x = 1; export function f() { return x; }", reads: { x: 1 }, module: true },
  { id: "W-31", source: 'import { b } from "./m.js"; const a = b; later(); console.log(a);', reads: { a: 1 }, module: true },
  { id: "W-32", source: "globalThis.answer = (function(){ try { return f(); } catch (e) { return e.name; } })(); const x = 1; function f() { return x; }", reads: { x: 1 } },
  { id: "W-33", source: "var t = g(); function g() { var a = t; return function () { return a; }; } globalThis.answer = typeof t();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-34", prelude: 'Object.defineProperty(globalThis, "src", { configurable: true, get() { return g(); } });', source: "var t = src; function g() { var a = t; return function () { return a; }; } globalThis.answer = typeof t();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-35", source: "var { y = (globalThis.f = g()) } = 1, t = 5; function g() { var a = t; return function () { return a; }; } globalThis.answer = globalThis.f();", reads: { t: 1, a: 1 }, sites: ["var a = t;", "return a;"] },
  { id: "W-36", source: "function o() {} var { x: t = (globalThis.f = g(), 5) } = o; function g() { var a = t; return function () { return a; }; } globalThis.answer = globalThis.f();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-37", source: "let t = g(); function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } globalThis.answer = typeof t();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-38", source: "class t { static f = g(); } function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } globalThis.answer = typeof t.f();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-39", prelude: 'let hits = 0; Object.defineProperty(globalThis, "src", { configurable: true, get() { if (hits++ === 0) return g(); return 1; } });', source: "var src; var t = src; function g() { var a = t; return function () { return a; }; } globalThis.answer = typeof t();", reads: { src: 1, t: 2, a: 1 }, sites: ["var t = src;", "var a = t;", "return a;", "typeof t()"] },
  { id: "W-40", prelude: 'let hits = 0; Object.defineProperty(globalThis, "src", { configurable: true, get() { if (hits++ === 0) { try { globalThis.h = g(); } catch (e) {} } return 1; } });', source: "let t = src; function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } globalThis.answer = typeof globalThis.h();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-41", source: "function main() { var f; function o() {} var { x: t = (f = g(), 5) } = o; function g() { var a = t; return function () { return a; }; } return f(); } globalThis.answer = main();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-42", prelude: 'let hits = 0; Object.defineProperty(globalThis, "src", { configurable: true, get() { if (hits++ === 0) { try { globalThis.h = g(); } catch (e) {} } return 1; } });', source: "var src; let t = src; function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } globalThis.answer = typeof globalThis.h();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-43", source: "var o = { get undefined() { try { globalThis.answer = globalThis.f(); } catch (e) { globalThis.answer = e.name; } } }; with (o) { function f() { return x; } var u = undefined; const x = 1; }", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-44", source: "function main() { var r = 'unset'; var o = { set u(v) { try { r = g(); } catch (e) { r = e.name; } } }; with (o) { function g() { return x; } var u = 1; const x = 1; } return r; } globalThis.answer = main();", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-45", source: "function main() { var r = 'unset'; var o = { set u(v) { try { r = g(); } catch (e) { r = e.name; } } }; with (o) { function g() { return arr[0]; } var u = 1; const arr = [5, 6]; } return r; } globalThis.answer = main();", reads: { arr: 1 }, keepsDeclarator: "arr", sites: ["return arr[0];"] },
  { id: "W-46", source: "function main() { var r = 'unset'; var hit = false; var o = new Proxy({}, { has(target, key) { if (!hit && key === 'u') { hit = true; try { r = g(); } catch (e) { r = e.name; } } return false; } }); with (o) { function g() { return x; } var u = 1; const x = 1; } return r; } globalThis.answer = main();", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-47", source: "function main() { var r = 'unset'; var o = { u: 0, get [Symbol.unscopables]() { try { r = g(); } catch (e) { r = e.name; } return {}; } }; with (o) { function g() { return x; } var u = 1; const x = 1; } return r; } globalThis.answer = main();", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-48", prelude: "Object.defineProperty(globalThis, \"u\", { configurable: true, set(v) { try { globalThis.answer = globalThis.f(); } catch (e) { globalThis.answer = e.name; } } });", source: "var u = 1; const x = 1; function f() { return x; }", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-49", prelude: "Object.defineProperty(globalThis, \"u\", { configurable: true, set(v) { try { globalThis.answer = globalThis.f(); } catch (e) { globalThis.answer = e.name; } } });", source: "var u = 1, x = 1; function f() { return x; }", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-50", prelude: "Object.defineProperty(globalThis, \"k\", { configurable: true, set(v) { try { globalThis.answer = globalThis.f(); } catch (e) { globalThis.answer = e.name; } } });", source: "{ function f() { return x; } function k() {} const x = 1; }", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-51", source: "function main(p) { var r; var o = { get p() { try { r = g(); } catch (e) { r = e.name; } return 9; } }; with (o) { { function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } let t = p; } } return typeof r(); } globalThis.answer = main(5);", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-52", source: "function h(a = (function () { try { { function r() { return al; } var al = p; } } catch (e) {} return r; })(), p = 2) { return typeof a(); } globalThis.answer = h();", reads: { al: 1 }, sites: ["return al;"] },
  { id: "W-53", source: "function main() { var r; try { { function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } let t = z; } } catch (e) {} r = g(); try { return typeof r(); } catch (e) { return e.name; } let z = 1; } globalThis.answer = main();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-54", source: "var r; try { { function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } const t = z; } } catch (e) {} r = g(); try { globalThis.answer = typeof r(); } catch (e) { globalThis.answer = e.name; } let z = 1;", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-55", source: "function main() { try { { function f() { return x; } let u = undefined; const x = 1; let undefined = 2; } } catch (e) {} try { return f(); } catch (e) { return e.name; } } globalThis.answer = main();", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-56", source: "function main() { var r = 'unset'; var o = { set u(v) { try { r = g(); } catch (e) { r = e.name; } } }; with (o) { function g() { return x; } let u = 1; const x = 1; } return r; } globalThis.answer = main();", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-57", source: "function main() { var r = 'unset'; var o = { set u(v) { try { r = g(); } catch (e) { r = e.name; } } }; with (o) { function g() { return x; } var u; const x = 1; } return r; } globalThis.answer = main();", reads: { x: 1 }, sites: ["return x;"] },
  { id: "W-58", source: "function main() { var r; try { { function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } var t = z; } } catch (e) {} r = g(); try { return typeof r(); } catch (e) { return e.name; } let z = 1; } globalThis.answer = main();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-59", source: "try { throw {}; } catch ({ x = (function () { try { { function r() { return al; } var al = y; } } catch (e) {} globalThis.rr = r; return 0; })(), y = 2 }) {} globalThis.answer = typeof globalThis.rr();", reads: { al: 1 }, sites: ["return al;"] },
  { id: "W-60", source: "function h(a = (function () { var al; try { al = p; } catch (e) {} return function () { return al; }; })(), p = 2) { return typeof a(); } globalThis.answer = h();", reads: { al: 1 }, sites: ["return al;"] },
  { id: "W-61", source: "for (var a = [D], D = 5; a.length < 2; a.push(0)) {} globalThis.answer = a[0];", reads: { D: 1 }, sites: ["a = [D]"] },
  { id: "W-62", source: "function main(p) { eval(''); function inner() { { ; var t = p; function g() { try { { function h() { return a; } var a = t; } } catch (e) {} return h; } return typeof g()(); } } return inner(); } globalThis.answer = main(5);", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-63", source: "function z() { return 7; } { ; let t = z; function g() { return t; } globalThis.answer = typeof g(); }", reads: { t: 1 }, sites: ["return t;"] },
  { id: "W-64", source: "var K = class C { static m() { { ; var al = C; function r() { return al; } return r(); } } }; globalThis.answer = typeof K.m();", reads: { al: 1 }, sites: ["return al;"] },
  { id: "W-65", source: "function main() { var t = g(); function g() { var a = t; return function () { return a; }; } return typeof t(); } globalThis.answer = main();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-66", source: "function main() { var r = 0; { function g() { var a = t; return function () { return a; }; } let t = (r = 1, 2); } return r; } globalThis.answer = main();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-67", source: "function main() { var r = 0; { function g() { var a = t; return function () { return a; }; } class t { static s = (r = 1); } } return r; } globalThis.answer = main();", reads: { a: 1 }, sites: ["return a;"] },
  { id: "W-68", source: "var src; let t = src; function g() { var a = t; return function () { return a; }; } globalThis.answer = typeof g()();", reads: { a: 1 }, sites: ["return a;"] },
];

// ---------------------------------------------------------------------------
// Floor rows: proof-bearing sites that must still fold. `site` is the folded
// text that must appear; `folded` is the binding that must have no read left.
// F-10 is the second read of W-17; F-11, F-12, F-14 (fold text) and F-15 are
// held by the standing tests named in TESTS_CANONICAL.
// ---------------------------------------------------------------------------

interface Floor {
  id: string;
  source: string;
  site: string;
  folded: string;
  module?: true;
  /** host setup run first in a fresh context for source and output alike (not pass input) */
  prelude?: string;
}

const F: Floor[] = [
  { id: "F-01", source: "var z = 1; globalThis.answer = z;", site: "globalThis.answer = 1;", folded: "z" },
  { id: "F-02", source: "const x = 1; const f = function () { return x; }; globalThis.answer = f();", site: "return 1;", folded: "x" },
  { id: "F-03", source: "const x = 1; { function h() { return x; } globalThis.answer = h(); }", site: "return 1;", folded: "x" },
  { id: "F-04", source: "switch (1) { case 1: var s = 3; globalThis.answer = s; }", site: "globalThis.answer = 3;", folded: "s" },
  { id: "F-05", source: "var a = 1, b = a; globalThis.answer = b;", site: "b = 1", folded: "a" },
  { id: "F-06", source: "for (var k = 4, j = 0; j < 1; j++) { globalThis.answer = k; }", site: "globalThis.answer = 4;", folded: "k" },
  { id: "F-07", source: "const x = 1; function f() { return x; } globalThis.answer = f();", site: "return 1;", folded: "x" },
  { id: "F-08", source: "function f(){ return c; } const c = 5; globalThis.answer = f();", site: "return 5;", folded: "c" },
  { id: "F-09", source: 'import "./m.js"; const x = 1; function f() { return x; } f();', site: "return 1;", folded: "x", module: true },
  { id: "F-13", source: "function g(p) { const a = p; return a; } globalThis.answer = g(3);", site: "return p;", folded: "a" },
  { id: "F-16", source: "var x; if (globalThis.q) { x = 1; } else { x = 2; } const h = function () { return typeof x; }; globalThis.answer = h();", site: 'return "number";', folded: "x" },
  { id: "F-17", source: "function main(p) { var t = p; function g() { var a = t; return function () { return a; }; } p = 0; return g()(); } globalThis.answer = main(5);", site: "return t;", folded: "a" },
  { id: "F-18", prelude: "Object.defineProperty(globalThis, \"u\", { configurable: true, set(v) { try { globalThis.answer = globalThis.f(); } catch (e) { globalThis.answer = e.name; } } });", source: "var u; const x = 1; function f() { return x; } globalThis.answer = f();", site: "return 1;", folded: "x" },
  { id: "F-19", prelude: "Object.defineProperty(globalThis, \"u\", { configurable: true, set(v) { try { globalThis.answer = globalThis.f(); } catch (e) { globalThis.answer = e.name; } } });", source: "let u = 1; const x = 1; function f() { return x; } globalThis.answer = f();", site: "return 1;", folded: "x" },
  { id: "F-20", source: "function main() { var u = 1; const x = 1; function f() { return x; } return f(); } globalThis.answer = main();", site: "return 1;", folded: "x" },
  { id: "F-21", source: "function main() { var r = 'unset'; { function g() { return x; } function k() {} const x = 1; } return g(); } globalThis.answer = main();", site: "return 1;", folded: "x" },
  { id: "F-22", source: "var fe = function g() { try { { function r() { return al; } var al = g; } } catch (e) {} return r; }; globalThis.answer = typeof fe()();", site: "return g;", folded: "al" },
  { id: "F-23", source: "try { throw 3; } catch (e) { const a = e; globalThis.answer = a; }", site: "globalThis.answer = e;", folded: "a" },
  { id: "F-24", source: "export const x = 1; console.log(x);", site: "console.log(1);", folded: "x", module: true },
  { id: "F-25", source: "function h(p, a = (function () { var al = p; return function () { return al; }; })()) { return a(); } globalThis.answer = h(3);", site: "return p;", folded: "al" },
  { id: "F-26", source: "function main() { try { throw 3; } catch (e) { { ; const a = e; function h() { return a; } return h(); } } } globalThis.answer = main();", site: "return e;", folded: "a" },
];

/** Standing-test inputs that belong to the F rows (used by the idempotence check). */
const STANDING_FLOOR_INPUTS = [
  { id: "F-11", source: 'var x; if (condition) { x = "hello"; } else { x = "world"; } var t = typeof x;' },
  { id: "F-12", source: "const original = getSomething(); const alias = original; console.log(alias);" },
  { id: "F-14", source: "const a = [10, 20]; console.log(a[0]); console.log(a[1]);" },
  { id: "F-15", source: "const original = getSomething(); const alias = original; const inner = function () { console.log(alias); };" },
];

const byId = (id: string): string => {
  const row = [...W, ...F].find((r) => r.id === id);
  if (!row) throw new Error("unknown witness " + id);
  return row.source;
};

/** The prelude of a W or F row, if it has one (run for source and output alike). */
const preludeById = (id: string): string | undefined => [...W, ...F].find((r) => r.id === id)?.prelude;

describe("constant-propagate evaluation order: refusal witnesses", () => {
  for (const { id, source, prelude } of W.filter((w) => !w.module)) {
    it(`${id} runs like its source after the isolated pass (AC-CPT-01)`, () => {
      expectRunsLikeSource(source, pass(source), prelude);
    });
  }

  for (const { id, source, reads: expected, keepsDeclarator, sites } of W) {
    it(`${id} keeps every refused read as a read of the original binding (AC-CPT-02)`, () => {
      const output = pass(source);
      for (const [name, count] of Object.entries(expected)) {
        expect(reads(output, name), `reads of ${name} left in:\n${output}`).toBe(count);
      }
      if (keepsDeclarator) expect(declares(output, keepsDeclarator), `declarator ${keepsDeclarator} kept (AC-CPT-04)`).toBe(true);
      for (const site of sites ?? []) expect(output, `refused site ${site} kept`).toContain(site);
    });
  }

  it("W-17 keeps the read before the declaration and folds the read after it (AC-CPT-05, F-10)", () => {
    const source = byId("W-17");
    const output = pass(source);
    expect(output).toContain("if (q) return x1;");
    expect(output).toContain("return 4;");
    expect(reads(output, "x1")).toBe(1);
    expect(run(source).answer).toEqual(encode([undefined, 4]));
    expect(run(output).answer).toEqual(encode([undefined, 4]));
  });
});

describe("constant-propagate evaluation order: preserved folds", () => {
  for (const { id, source, site, folded, module, prelude } of F) {
    it(`${id} still folds at its proof-bearing site (AC-CPT-03)`, () => {
      const output = pass(source);
      expect(output).toContain(site);
      expect(reads(output, folded), `reads of ${folded} left in:\n${output}`).toBe(0);
      if (!module) expectRunsLikeSource(source, output, prelude);
    });
  }

  it("F-14 still removes the array declarator when every element read folds (AC-CPT-04)", () => {
    const source = STANDING_FLOOR_INPUTS.find((r) => r.id === "F-14")!.source;
    const output = pass(source);
    expect(output).toContain("console.log(10)");
    expect(output).toContain("console.log(20)");
    expect(declares(output, "a")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Placement matrix (AC-CPT-06). Every program runs like its source; a
// placement marked fold must show the fold, every other placement keeps the
// read (and, for arrays, the declarator).
// ---------------------------------------------------------------------------

interface MatrixRow {
  id: string;
  source: string;
  fold: boolean;
  /** binding whose reads are counted */
  binding: string;
  /** array declarator that a kept read must keep */
  keepsDeclarator?: string;
  /** alias mechanisms: the claimed initializer target (TS-1 parameter p, TS-2 declarator t) */
  aliasTarget?: string;
}

const wrap = (body: string): string =>
  `function main(p) { var log = []; var t = p + 1; ${body} return log; } ` +
  `try { globalThis.answer = main(7); } catch (e) { globalThis.answer = e.name; }`;

const KINDS = ["var", "let", "const"] as const;
const MECHANISMS = [
  { id: "literal", init: "5", read: "D" },
  { id: "alias-param", init: "p", read: "D" },
  { id: "alias-earlier-declarator", init: "t", read: "D" },
  { id: "array", init: "[5, 6]", read: "D[0]" },
] as const;

type Shape = (kind: string, init: string, read: string) => string;
const VALUE_PLACEMENTS: Array<{ id: string; fold: boolean; body: Shape }> = [
  { id: "earlier-sibling-direct", fold: false, body: (kind, init, read) => `{ log.push(${read}); ${kind} D = ${init}; }` },
  { id: "earlier-sibling-function-expression-invoked-after-block", fold: false, body: (kind, init, read) => `var g; { g = function () { return ${read}; }; ${kind} D = ${init}; } log.push(g());` },
  { id: "hoisted-declaration-non-inert-prefix", fold: false, body: (kind, init, read) => `{ log.push(h()); ${kind} D = ${init}; function h() { return ${read}; } }` },
  { id: "hoisted-declaration-inert-prefix", fold: true, body: (kind, init, read) => `{ ; ${kind} D = ${init}; function h() { return ${read}; } log.push(h()); }` },
  { id: "later-sibling-direct", fold: true, body: (kind, init, read) => `{ ${kind} D = ${init}; log.push(${read}); }` },
  { id: "later-sibling-function-expression", fold: true, body: (kind, init, read) => `{ ${kind} D = ${init}; var g = function () { return ${read}; }; log.push(g()); }` },
  { id: "later-declarator", fold: true, body: (kind, init, read) => `{ ${kind} D = ${init}, E = ${read}; log.push(E); }` },
  { id: "other-switch-case", fold: false, body: (kind, init, read) => `switch (p) { case 0: ${kind} D = ${init}; case 7: log.push(${read}); }` },
  { id: "after-skipped-if", fold: false, body: (kind, init, read) => `if (p < 0) { ${kind} D = ${init}; } log.push(${read});` },
  { id: "after-skipped-try", fold: false, body: (kind, init, read) => `try { throw 0; ${kind} D = ${init}; } catch (e) {} log.push(${read});` },
  { id: "after-skipped-labelled", fold: false, body: (kind, init, read) => `L: { break L; ${kind} D = ${init}; } log.push(${read});` },
  { id: "loop-body-before-declaration", fold: false, body: (kind, init, read) => `for (var i = 0; i < 2; i++) { log.push(${read}); ${kind} D = ${init}; }` },
  { id: "for-init-into-body", fold: true, body: (kind, init, read) => `for (${kind} D = ${init}; log.length < 1; ) { log.push(${read}); }` },
];

const TYPEOF_PLACEMENTS: Array<{ id: string; fold: boolean; body: string }> = [
  { id: "typeof-before-if", fold: false, body: "var x; log.push(typeof x); if (p) { x = 1; } else { x = 2; }" },
  { id: "typeof-in-branch-before-assignment", fold: false, body: "var x; if (p) { log.push(typeof x); x = 1; } else { x = 2; }" },
  { id: "typeof-in-loop-before-if", fold: false, body: "var x; for (var i = 0; i < 2; i++) { log.push(typeof x); if (i >= 0) { x = 1; } else { x = 2; } }" },
  { id: "typeof-in-hoisted-function-called-before-if", fold: false, body: "var x; log.push(h()); if (p) { x = 1; } else { x = 2; } function h() { return typeof x; }" },
  { id: "branch-assignment-inside-closure", fold: false, body: "var x; if (p) { (function () { x = 1; }); } else { x = 2; } log.push(typeof x);" },
  { id: "branch-assignment-after-throw-in-try", fold: false, body: "var x; if (p) { try { throw 0; x = 1; } catch (e) {} } else { x = 2; } log.push(typeof x);" },
  { id: "undefined-reinitialization-after-if", fold: false, body: "if (p) { x = 1; } else { x = 2; } var x = undefined; log.push(typeof x);" },
  { id: "typeof-after-if", fold: true, body: "var x; if (p) { x = 1; } else { x = 2; } log.push(typeof x);" },
  { id: "typeof-in-function-expression-created-after-if", fold: true, body: "var x; if (p) { x = 1; } else { x = 2; } var g = function () { return typeof x; }; log.push(g());" },
];

type PruneReason = "syntax_invalid" | "reader_not_bound_to_declaration" | "alias_target_not_bound_as_declared";

/**
 * Candidates that are not same-binding programs (AC-CPT-06 inventory). A let or
 * const in the Block of a skipped if, try or labelled statement is bound in that
 * Block only, so the read after the statement names D without reaching it.
 * This list only checks the computed result; membership is computed below.
 */
const PRUNED_REASON: PruneReason = "reader_not_bound_to_declaration";
const PRUNED_EXPECTED: string[] = [
  "value/let/literal/after-skipped-if",
  "value/let/literal/after-skipped-try",
  "value/let/literal/after-skipped-labelled",
  "value/let/alias-param/after-skipped-if",
  "value/let/alias-param/after-skipped-try",
  "value/let/alias-param/after-skipped-labelled",
  "value/let/alias-earlier-declarator/after-skipped-if",
  "value/let/alias-earlier-declarator/after-skipped-try",
  "value/let/alias-earlier-declarator/after-skipped-labelled",
  "value/let/array/after-skipped-if",
  "value/let/array/after-skipped-try",
  "value/let/array/after-skipped-labelled",
  "value/const/literal/after-skipped-if",
  "value/const/literal/after-skipped-try",
  "value/const/literal/after-skipped-labelled",
  "value/const/alias-param/after-skipped-if",
  "value/const/alias-param/after-skipped-try",
  "value/const/alias-param/after-skipped-labelled",
  "value/const/alias-earlier-declarator/after-skipped-if",
  "value/const/alias-earlier-declarator/after-skipped-try",
  "value/const/alias-earlier-declarator/after-skipped-labelled",
  "value/const/array/after-skipped-if",
  "value/const/array/after-skipped-try",
  "value/const/array/after-skipped-labelled",
];

/**
 * Binding-identity admission. On the parsed program, every read of `binding`
 * that reads() counts must resolve (Babel scope) to the binding of the one
 * generated declarator of that name, and an alias initializer must resolve to
 * `main`'s parameter p or to the `var t` declarator. A read of an unresolved or
 * different binding of the same name earns no coverage. Null means admitted.
 */
function admission(source: string, binding: string, aliasTarget?: string): PruneReason | null {
  const ast = parse(source);
  const declarators: any[] = [];
  const targets: Record<string, any> = {};
  traverse(ast, {
    VariableDeclarator(path: any) {
      if (t.isIdentifier(path.node.id, { name: binding })) declarators.push(path.node);
      if (t.isIdentifier(path.node.id, { name: "t" })) targets.t = path.node.id;
    },
    FunctionDeclaration(path: any) {
      if (t.isIdentifier(path.node.id, { name: "main" })) targets.p = path.node.params[0];
    },
  });
  if (declarators.length !== 1) return "reader_not_bound_to_declaration";
  const declarator = declarators[0];
  let counted = 0;
  let unbound = false;
  let aliasBound = aliasTarget === undefined;
  traverse(ast, {
    Identifier(path: any) {
      if (aliasTarget !== undefined && path.node === declarator.init) {
        const target = targets[aliasTarget];
        aliasBound = path.node.name === aliasTarget && target !== undefined && path.scope.getBinding(aliasTarget)?.identifier === target;
      }
      if (path.node.name !== binding || !path.isReferencedIdentifier()) return;
      const parent = path.parent;
      if (t.isAssignmentExpression(parent) && parent.left === path.node) return;
      if (t.isUpdateExpression(parent)) return;
      counted++;
      if (path.scope.getBinding(binding)?.identifier !== declarator.id) unbound = true;
    },
  });
  if (counted === 0 || unbound) return "reader_not_bound_to_declaration";
  if (!aliasBound) return "alias_target_not_bound_as_declared";
  return null;
}

function buildMatrix(): { rows: MatrixRow[]; pruned: Array<{ id: string; reason: PruneReason }> } {
  const candidates: MatrixRow[] = [];
  for (const kind of KINDS) {
    for (const mechanism of MECHANISMS) {
      for (const placement of VALUE_PLACEMENTS) {
        candidates.push({
          id: `value/${kind}/${mechanism.id}/${placement.id}`,
          source: wrap(placement.body(kind, mechanism.init, mechanism.read)),
          fold: placement.fold,
          binding: "D",
          keepsDeclarator: mechanism.id === "array" && !placement.fold ? "D" : undefined,
          aliasTarget: mechanism.id.startsWith("alias-") ? mechanism.init : undefined,
        });
      }
    }
  }
  for (const placement of TYPEOF_PLACEMENTS) {
    candidates.push({ id: `typeof/${placement.id}`, source: wrap(placement.body), fold: placement.fold, binding: "x" });
  }
  const rows: MatrixRow[] = [];
  const pruned: Array<{ id: string; reason: PruneReason }> = [];
  for (const row of candidates) {
    let reason: PruneReason | null = null;
    try {
      new vm.Script(row.source);
    } catch {
      reason = "syntax_invalid";
    }
    if (reason === null) reason = admission(row.source, row.binding, row.aliasTarget);
    if (reason === null) rows.push(row);
    else pruned.push({ id: row.id, reason });
  }
  return { rows, pruned };
}

const MATRIX = buildMatrix();

describe("constant-propagate evaluation order: placement matrix", () => {
  it("covers the whole grammar; only declared non-member combinations are pruned", () => {
    expect(MATRIX.pruned).toEqual(PRUNED_EXPECTED.map((id) => ({ id, reason: PRUNED_REASON })));
    expect(MATRIX.pruned.filter((row) => row.reason === "syntax_invalid")).toEqual([]);
    expect(MATRIX.pruned.filter((row) => row.reason === "alias_target_not_bound_as_declared")).toEqual([]);
    expect(MATRIX.rows.length + MATRIX.pruned.length).toBe(KINDS.length * MECHANISMS.length * VALUE_PLACEMENTS.length + TYPEOF_PLACEMENTS.length);
    expect([MATRIX.rows.length + MATRIX.pruned.length, MATRIX.rows.length, MATRIX.pruned.length]).toEqual([165, 141, 24]);
    expect([MATRIX.rows.filter((row) => row.fold).length, MATRIX.rows.filter((row) => !row.fold).length]).toEqual([62, 79]);
  });

  for (const { id, source, fold, binding, keepsDeclarator } of MATRIX.rows) {
    it(`${id} (AC-CPT-06)`, () => {
      const output = pass(source);
      expectRunsLikeSource(source, output);
      if (fold) {
        expect(reads(output, binding), `fold expected in:\n${output}`).toBe(0);
      } else {
        expect(reads(output, binding), `read kept in:\n${output}`).toBe(reads(source, binding));
        if (keepsDeclarator) expect(declares(output, keepsDeclarator), `declarator kept in:\n${output}`).toBe(true);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Proof-rule boundaries that the witnesses above do not isolate (AC-CPT-09).
// ---------------------------------------------------------------------------

describe("constant-propagate evaluation order: proof-rule boundaries", () => {
  // ORD-1 compares statement positions strictly, and ORD-2 only admits later
  // declarators: a read in an earlier declarator of the same declaration has no proof.
  for (const { id, source } of [
    { id: "var", source: "var a = [D], D = 5; globalThis.answer = a;" },
    { id: "let", source: "try { let a = [D], D = 5; globalThis.answer = a; } catch (e) { globalThis.answer = e.name; }" },
  ]) {
    it(`${id}: a read in an earlier declarator of the same declaration is kept (R-CPT-01, M7)`, () => {
      const output = pass(source);
      expect(reads(output, "D"), `read kept in:\n${output}`).toBe(1);
      expectRunsLikeSource(source, output);
    });
  }

  // ORD-3 does not apply in a module that has any export declaration, even when
  // the hoisted reader itself is not exported (a cyclic importer can call it first).
  it("a module with an export keeps the read of an unexported hoisted reader (R-CPT-01, M10)", () => {
    const output = pass("const x = 1; function f() { return x; } export { f };");
    expect(reads(output, "x"), `read kept in:\n${output}`).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Production composition (AC-CPT-07) and repeated application (AC-CPT-08).
// ---------------------------------------------------------------------------

const PW_1 = ["W-01", "W-02", "W-03", "W-05", "W-08", "W-24"];
const PF_1 = ["F-01", "F-02", "F-07"];
const PW_2 = ["W-44", "W-45", "W-46", "W-50", "W-52", "W-53", "W-54", "W-55"];
const PF_2 = ["F-21", "F-22"];
const PIPELINES = [
  { id: "default pass list (filterSafePasses)", passes: () => filterSafePasses(allASTPasses) },
  { id: "unsafe pass list (allASTPasses)", passes: () => allASTPasses },
];
const PRODUCTION_ROWS = PIPELINES.flatMap((pipeline) =>
  [...PW_1, ...PF_1, ...PW_2, ...PF_2].map((id) => ({ id, pipeline: pipeline.id, passes: pipeline.passes })),
);

describe("constant-propagate evaluation order: production composition", () => {
  for (const { id, pipeline, passes } of PRODUCTION_ROWS) {
    it(`${id} through the ${pipeline} runs like its source (AC-CPT-07)`, () => {
      const source = byId(id);
      const result = runPipelineWithReport(source, passes(), [formatPass]);
      const attributable = result.warnings.filter(
        (warning) => warning.startsWith("constant-propagate:") || warning.startsWith("Discarded iteration"),
      );
      expect(attributable).toEqual([]);
      expectRunsLikeSource(source, result.code, preludeById(id));
    });
  }
});

describe("constant-propagate evaluation order: repeated application", () => {
  const inputs = [...W, ...F, ...STANDING_FLOOR_INPUTS].map((row) => ({ id: row.id, source: row.source }));
  for (const { id, source } of inputs) {
    it(`${id}: a second application changes nothing (AC-CPT-08)`, () => {
      const once = pass(source);
      expect(pass(once)).toBe(once);
    });
  }
});
