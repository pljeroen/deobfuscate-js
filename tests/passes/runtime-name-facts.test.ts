import {spawnSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {describe, expect, it} from "vitest";
const {ROOT, parser, babel, facts, passes, hash, encode, observe, runPass, nodes, record, witnesses} = await import(pathToFileURL(join(import.meta.dirname, "..", "runtime-name-fixtures.ts")).href);

type Row = {id: string; source: string; answer?: unknown; throws?: string};
function preserve(name: string, pass: string, rows: Row[]): any[] {
  const results = rows.map(row => ({...row, before: observe(row.source), ...runPass(pass, row.source)}));
  const observations = results.map(row => ({id: row.id, before: row.before, after: observe(row.code), code: row.code}));
  record(name, observations);
  for (const row of results) {
    expect(row.before.completion.kind, row.id + " source completion").toBe(row.throws ? "throw" : "normal");
    if (row.throws) expect(row.before.completion.name, row.id).toBe(row.throws);
    if (Object.hasOwn(row, "answer")) expect(row.before.globals.answer, row.id + " source value").toEqual(encode(row.answer));
  }
  expect(observations.map(row => ({id: row.id, outcome: row.after}))).toEqual(observations.map(row => ({id: row.id, outcome: row.before})));
  return results;
}
const proxy = (callee: string, prefix = "", suffix = ""): string => `function probe(local){${prefix}var ops={call:function(fn,code){return fn(code);}};ops.call(${callee},"local=42");globalThis.answer=local;${suffix}}probe(1);`;
const bareEvalCalls = (ast: any): number => nodes(ast, "CallExpression").filter((node: any) => !node.optional && node.callee.type === "Identifier" && node.callee.name === "eval").length;

describe("runtime name resolution", () => {
  it.each(witnesses as Array<{id: string; source: string; sha256: string; pass: string; answer: unknown}>)("$id preserves the isolated pass observation", (row: any) => {
    expect(hash(row.source)).toBe(row.sha256);
    preserve(row.id, row.pass, [{id: row.id, source: row.source, answer: row.answer === "undefined" ? undefined : row.answer}]);
    if (row.id === "clean-sibling") {
      expect(nodes(runPass(row.pass, row.source).ast, "VariableDeclarator").some((node: any) => node.id.name === "_0xlen")).toBe(false);
    }
  });

  it("fact queries distinguish linked owners from same-spelled foreign bindings", () => {
    const ast = parser.parse('function left(){var linked=0;{function linked(){}}return linked;}function right(){var linked=1;return linked;}');
    const bindings: Record<string, any> = {};
    babel.traverse(ast, {FunctionDeclaration(path: any) {if (["left", "right"].includes(path.node.id?.name)) bindings[path.node.id.name] = path.scope.getBinding("linked");}});
    expect(bindings.left).toBeDefined(); expect(bindings.right).toBeDefined();
    expect(bindings.left).not.toBe(bindings.right);
    const linked = facts.runtimeNameFacts(ast).linked;
    expect(linked.has(bindings.left)).toBe(true); expect(linked.has(bindings.right)).toBe(false);
    const owners = facts.runtimeNameFacts(ast).owners.get("linked");
    expect([...owners].map((owner: any) => owner.node.id.name)).toEqual(["left"]);
  });

  it("exposed fact answers survive attempted result mutation", () => {
    const ast = parser.parse('function owner(){var linked=0;{function linked(){}}return linked;}');
    const linked = facts.runtimeNameFacts(ast).linked;
    const owners = facts.runtimeNameFacts(ast).owners;
    const members = [...linked], ownerMembers = [...owners.get("linked")];
    expect(members.length).toBe(1); expect(ownerMembers.length).toBe(1);
    const attempts: any[] = [];
    for (const target of [linked, owners.get("linked"), owners]) {
      try {target.clear?.(); attempts.push("returned");} catch (error: any) {attempts.push(error.name);}
    }
    record("fact-mutation", {attempts, linkedAfter: linked.size, ownersAfter: owners.size});
    expect([...linked]).toEqual(members);
    expect([...owners.get("linked") ?? []]).toEqual(ownerMembers);
    expect([...facts.runtimeNameFacts(ast).linked]).toEqual(members);
  });

  it("P-R3-02 exposes only the unified runtime-name fact surface", () => {
    expect(facts.runtimeNameFacts).toBeTypeOf("function");
    expect("annexBLinkedBindings" in facts).toBe(false);
    expect("annexBRetainedFunctionOwners" in facts).toBe(false);
  });
  it("direct eval protects reachable ancestors, strict writes and nonliteral source", () => {
    preserve("eval-reachability", "constantPropagate", [
      {id:"parenthesized",source:'function probe(){var value=1;(eval)("value=42");answer=value;}probe();',answer:42},
      {id:"child",source:'function probe(){var value=1;function child(){eval("value=42");}child();answer=value;}probe();',answer:42},
      {id:"intrinsic-parameter",source:'(function(eval){var value=1;eval("value=42");answer=value;})(eval);',answer:42},
      {id:"strict-nonliteral",source:'function probe(code){"use strict";var value=1;eval(code);globalThis.answer=[value,typeof introduced];}probe("value=42;var introduced=7");',answer:[42,"undefined"]},
    ]);
  });

  it("proven ordinary eval permits useful local propagation", () => {
    const source='function probe(){const eval=function(code){return code;};var value=1;eval("value=42");answer=value;}probe();';
    const rows=preserve("ordinary-eval", "constantPropagate", [{id:"ordinary",source,answer:1}]);
    expect(nodes(rows[0].ast,"AssignmentExpression").find((node: any) => node.left.name === "answer").right.type).toBe("NumericLiteral");
  });

  it("rename destinations retain absent eval names and with lookup sites", () => {
    const sources=[
      'function probe(){var _0xa=1;eval("var value=7");answer=_0xa;}probe();',
      'function probe(){var _0xa=1;with({value:7}){answer=_0xa;}}probe();',
    ];
    preserve("rename-destinations", "astRename", sources.map((source,id) => ({id:String(id),source,answer:1})));
  });

  it("semantic rename preserves destination capture and globally observed names", () => {
    preserve("semantic-destination", "semanticRename", [{id:"with-len",source:'function probe(){var _0xa=[1].length;with({len:7}){answer=_0xa;}}probe();',answer:1},
      {id:"global-property",source:'var _0xlen=[1].length;answer=globalThis._0xlen;',answer:1}]);
  });

  it("with retains writes, getter effects, captured closures and unscopables lookup", () => {
    preserve("with-sites", "constantPropagate", [
      {id:"write",source:'function probe(){var value=1;with({}){value=2;}answer=value;}probe();',answer:2},
      {id:"getter",source:'function probe(){var value=1;with({get value(){events.push("get");return 7;}}){answer=value;}}probe();',answer:7},
      {id:"closure",source:'function probe(){var value=1,read;with({value:7}){read=function(){return value;};}answer=read();}probe();',answer:7},
      {id:"inherited-unscopables",source:'function probe(){var value=1;var object=Object.create({value:7});with(object){events.push(value);}object[Symbol.unscopables]={value:true};with(object){answer=value;}}probe();',answer:1},
    ]);
  });

  it("literal folding under recovered with parsing remains useful", () => {
    const source='with({}){answer=1+2;}'; const parsed=parser.parseWithDiagnostics(source);
    expect(parsed.completeness).toBe("whole");
    expect(parsed.warnings.some((warning: string) => warning.includes("'with' in strict mode"))).toBe(true);
    const rows=preserve("with-literal", "constantFold", [{id:"literal",source,answer:3}]);
    expect(nodes(rows[0].ast,"BinaryExpression")).toHaveLength(0);
  });

  it("indirect eval and constructed functions preserve exposed global environments", () => {
    const actions=[
      '(0,eval)("_0xv=2")','globalThis.eval("_0xv=2")','eval?.("_0xv=2")',
      'const alias=eval;alias("_0xv=2")','Function("_0xv=2")()',
      '(new Function("_0xv=2"))()','const Constructor=Function;const run=Constructor("_0xv=2");run()',
      'const run=Function("_0xv=2");[run].forEach(fn=>fn())',
    ];
    const rows=actions.map((action,id) => ({id:String(id),source:`let _0xv=1;${action};answer=_0xv;`,answer:2}));
    preserve("global-dynamic", "constantPropagate", rows);
  });

  it("global roots retain literal, computed, escaped, reassigned and update effects", () => {
    const actions=[
      'this._0xv=2','(()=>{this._0xv=2})()','const root=globalThis;const alias=root;alias._0xv=2',
      'globalThis[chooseKey()]=2','const root=globalThis;consume(root)',
      'globalThis._0xv++','delete globalThis._0xv',
      'globalThis={_0xv:9};this._0xv=2',
    ];
    preserve("global-roots", "constantPropagate", actions.map((action,id) => ({id:String(id),source:`var _0xv=1;${action};answer=typeof _0xv==="undefined"?"absent":_0xv;`,answer:id===6?1:2})));
  });

  it("global-only observers preserve useful independent locals and lexical property controls", () => {
    const rows=preserve("bounded-globals", "constantPropagate", [
      {id:"caller-local",source:'var _0xv=1;function probe(){var _0xv=7;(0,eval)("_0xv=2");answer=_0xv;}probe();',answer:7},
      {id:"lexical-property",source:'let _0xv=1;globalThis._0xv=2;answer=_0xv;',answer:1},
      {id:"shadow-root",source:'function probe(globalThis){var _0xv=7;globalThis._0xv=2;answer=_0xv;}probe({});',answer:7},
      {id:"other-object",source:'var _0xv=1;const object={};object._0xv=2;answer=_0xv;',answer:1},
    ]);
    for (const row of rows) expect(nodes(row.ast,"AssignmentExpression").find((node: any) => node.left.name === "answer").right.type,row.id).toBe("NumericLiteral");
  });

  it("module locals and undefined top-level this remain independent of global code", () => {
    for (const action of ['globalThis._0xv=2','(0,eval)("_0xv=2")']) {
      const source=`var _0xv=1;${action};globalThis.answer=[_0xv,this===undefined];export{};`;
      const output=runPass("constantPropagate",source);
      const execute=(code: string) => spawnSync(process.execPath,["--input-type=module","--eval",code+';process.stdout.write(JSON.stringify(globalThis.answer));'],{cwd:ROOT,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:10000});
      const before=execute(source),after=execute(output.code);
      expect(before.status).toBe(0); expect(before.stdout).toBe('[1,true]');
      expect({exit:after.status,stdout:after.stdout,stderr:after.stderr}).toEqual({exit:before.status,stdout:before.stdout,stderr:before.stderr});
      expect(nodes(output.ast,"AssignmentExpression").find((node: any) => node.left.property?.name === "answer").right.elements[0].type).toBe("NumericLiteral");
    }
  });

  it("undefined emission respects catch, block TDZ, with and sloppy eval supply", () => {
    preserve("undefined-emission", "constantFold", [
      {id:"catch",source:'try{throw 7;}catch(undefined){answer=void 0;}',answer:undefined},
      {id:"block-tdz",source:'{answer=void 0;let undefined=7;}',answer:undefined},
      {id:"with",source:'with({undefined:7}){answer=void 0;}',answer:undefined},
      {id:"eval-introduced",source:'function probe(){eval("var undefined=7");answer=void 0;}probe();',answer:undefined},
    ]);
  });

  it("undefined interpretation preserves unary, binary, logical and conditional values", () => {
    preserve("undefined-interpretation", "constantFold", [{id:"parameter",source:'(function(undefined){answer=[typeof undefined,undefined===7,undefined||3,undefined?1:2];})(7);',answer:["number",true,7,1]}]);
  });

  it("propagation preserves initializer and destination resolution across literal, array and alias paths", () => {
    preserve("propagation-destinations", "constantPropagate", [
      {id:"literal",source:'const value=undefined;function probe(undefined){answer=value;}probe(7);',answer:undefined},
      {id:"array",source:'const values=[undefined];function probe(undefined){answer=values[0];}probe(7);',answer:undefined},
      {id:"alias-write",source:'function probe(){var original=function(){return 1;};const alias=original;eval("original=function(){return 42;}");answer=alias();}probe();',answer:1},
      {id:"array-write",source:'function probe(){const values=[1];eval("values[0]=42");answer=values[0];}probe();',answer:42},
      {id:"with-destination",source:'const value=undefined;with({undefined:7}){answer=value;}',answer:undefined},
    ]);
  });

  it("reads of var and let literal arrays keep a value that another route can change", () => {
    preserve("array-declaration-kind", "constantPropagate", [
      {id:"script-var-sloppy-this",source:'var values=[5,6];function probe(){this.values=[9];}probe.call(null);answer=values[0];',answer:9},
      {id:"script-var-in-block",source:'{var values=[5,6];(function(){this.values=[9];}).call(null);answer=values[0];}',answer:9},
      {id:"script-let-callback-eval",source:'let values=[5,6];[1].forEach(function(){this.eval("values=[9]");});answer=values[0];',answer:9},
      {id:"local-var-redeclared",source:'function probe(){var values=[5,6];var values=[9];return values[0];}answer=probe();',answer:9},
      {id:"local-var-direct-eval",source:'function probe(){var values=[5,6];(()=>eval("values=[9]"))();return values[0];}answer=probe();',answer:9},
    ]);
  });

  it("folds of literal arrays keep the meaning of names, directives, octal text and module exports", async () => {
    const surroundings = [
      {id:"let-stops-block-function",source:'function probe(){var values=1;{let values=[5,6];{function values(){}}answer=values[0];}answer=[answer,typeof values];}probe();',answer:[5,"number"]},
      {id:"const-stops-block-function",source:'function probe(){var values=1;{const values=[5,6];{function values(){}}answer=values[0];}answer=[answer,typeof values];}probe();',answer:[5,"number"]},
      {id:"let-around-inner-let",source:'function probe(){var values=1;{let values=[5,6];{let values=2;{function values(){}}}answer=values[0];}answer=[answer,typeof values];}probe();',answer:[5,"number"]},
      {id:"write-beside-branch-function",source:'function probe(){let values=[5,6];{if(globalThis)function values(){}values[0]=9;}return values[0];}answer=probe();',answer:9},
      {id:"branch-function-in-inner-function",source:'function probe(){let values=[5,6];return (function(){{if(1)function values(){}}return typeof values[1];})();}answer=probe();',answer:"undefined"},
      {id:"branch-function-in-catch",source:'function probe(){let values=[5,6];return (function(){try{throw 7;}catch(values){{if(1)function values(){}}}return typeof values[1];})();}answer=probe();',answer:"undefined"},
      {id:"stopped-function-in-inner-function",source:'function probe(){const values=[5,6];return (function(){{let values=7;{if(1)function values(){}}}return typeof values[1];})();}answer=probe();',answer:"number"},
      {id:"string-after-declaration",source:'(function(){let values=[5,6];"use strict";answer=[values[0],this===undefined];})();',answer:[5,false]},
      {id:"string-in-reading-function",source:'(function(){let values=[5,6];(function(){const unused=values[0];"use strict";answer=this===undefined;})();})();',answer:false},
      {id:"read-as-statement",source:'(function(){let values=["use strict"];values[0];answer=this===undefined;})();',answer:false},
      {id:"octal-text-in-class",source:'(function(){let values=[010,"\\101"];class Reader{static x=globalThis.answer=[values[0],values[1]];}})();',answer:[8,"A"]},
      {id:"string-from-array-in-class",source:'class Reader{static read(...rest){let values=["use strict",6];values[0];globalThis.answer=values[1];}}Reader.read();',answer:6},
      {id:"string-written-after-fold",source:'(function(){function read(){let values=[5,6];word;answer=[values[0],this===undefined];}const word="use strict";read();})();',answer:[5,false]},
      {id:"string-through-alias",source:'(function(){function read(){let values=[5,6];other;answer=[values[0],this===undefined];}const word="use strict",other=word;read();})();',answer:[5,false]},
    ];
    preserve("array-fold-surroundings", "constantPropagate", surroundings);
    // A folded array has no uses, so this pass would take its declaration away.
    preserve("array-fold-then-dead-code", "deadCodeEliminate", surroundings.map(row => ({...row, source: runPass("constantPropagate", row.source).code})));

    // On one tree: control-flow-unflatten puts the statements in another order than the text, and dead-code-eliminate
    // removes a function whose read of the array the binding still lists. The array of the second row folds. The order can name a
    // case twice: its statements then stand twice in the tree, here in two lists, and the second read comes after the write.
    // The last two rows have an outer variable of the same name, first for the array and then for an alias. There no crawl follows
    // control-flow-unflatten, so the name in the block still gives the outer binding.
    const {controlFlowUnflattenPass} = await import(pathToFileURL(join(ROOT, "src/passes/control-flow-unflatten.ts")).href);
    const {antiDebugPass} = await import(pathToFileURL(join(ROOT, "src/passes/anti-debug.ts")).href);
    const flattened = [
      {id:"string-first-in-text",source:'(function(){var order="1|0|2".split("|");var step=0;while(true){switch(order[step++]){case "0":"use strict";continue;case "1":var values=[5,6];continue;case "2":answer=[values[0],this===undefined];continue;}break;}})();',answer:[5,false],folded:false},
      {id:"removed-function-reads-array",source:'(function(){var order="0|2|1".split("|");var step=0;while(true){switch(order[step++]){case "0":var values=[5,6];continue;case "1":function unused(){return values[0];}continue;case "2":answer=values[0];continue;}break;}})();',answer:5,folded:true},
      {id:"only-reader-removed-before-string",source:'(function(){let values=[5,6];"use strict";function unused(){return values[0];}answer=this===undefined;})();',answer:false,folded:true},
      {id:"repeated-statement",source:'answer=[];{let values=[5,6];var order="1|0|1".split("|");var step=0;while(true){switch(order[step++]){case "0":answer.push(7);continue;case "1":var inner="0|1".split("|");var turn=0;while(true){switch(inner[turn++]){case "0":answer.push(values[0]);continue;case "1":values[0]=9;continue;}break;}continue;}break;}}',answer:[5,7,9],folded:false},
      {id:"outer-variable-named-as-array",source:'{let values=Number("4");function guard(){(function(){}).constructor("debugger")();}guard(values);{var order="1|0".split("|");var step=0;while(true){switch(order[step++]){case "0":step=2;continue;case "1":let values=[5,6];answer=values[0];continue;}break;}}}',answer:5,folded:true},
      {id:"outer-variable-named-as-alias",source:'{let other=String("xy");answer=other.length;{let values=[5,6];var order="1|0".split("|");var step=0;while(true){switch(order[step++]){case "0":answer=[answer,values[0]];continue;case "1":const other=values;other[0]=9;continue;}break;}}}',answer:[2,9],folded:false},
    ].map(row => ({...row, code: parser.generate([controlFlowUnflattenPass, row.id.startsWith("outer-") ? antiDebugPass : passes.deadCodeEliminate, passes.constantPropagate].reduce((ast, pass) => pass.run(ast, row.source), parser.parse(row.source)))}));
    for (const row of flattened) {
      expect(observe(row.source).globals.answer, row.id + " source value").toEqual(encode(row.answer));
      expect(observe(row.code), row.id).toEqual(observe(row.source));
      expect([row.id, !row.code.includes("values[0]")]).toEqual([row.id, row.folded]);
    }

    // Each module imports a second module that changes the first element through the live export. A default export of
    // an expression has no value before its statement, but it is an export too: its array does not fold.
    // A "use strict" directive is an error in a function with a default parameter, in a module too.
    // In the last row anti-debug first removes a statement of the module that reads the array.
    const modules = [
      {id:"let-exported-after-read",source:'let values=[5,6];hook();globalThis.answer=values[0];export {values};',answer:9,folded:false},
      {id:"const-exported-after-read",source:'const values=[5,6];hook();globalThis.answer=values[0];export {values};',answer:9,folded:false},
      {id:"exported-by-another-name",source:'var values=[5,6];const other=values;hook();globalThis.answer=values[0];export {other as values};',answer:9,folded:false},
      {id:"exported-as-default",source:'let values=[5,6];hook();globalThis.answer=values[0];export default values;',answer:5,folded:false},
      {id:"string-in-module-function",source:'function read(extra=1){let values=[5,6];"use strict";globalThis.answer=values[0];}read();export {};',answer:5,folded:false},
      {id:"module-let-not-exported",source:'let values=[5,6];hook();globalThis.answer=values[0];export {};',answer:5,folded:true},
      {id:"block-let-not-exported",source:'{let values=[5,6];globalThis.answer=values[0];}',answer:5,folded:true},
      {id:"removed-statement-reads-array",source:'let values=[5,6];function guard(){(function(){}).constructor("debugger")();}guard(values[0]);globalThis.answer=values[1];export {};',answer:6,folded:true},
    ].map(row => ({...row, code: parser.generate([...(row.id.startsWith("removed-") ? [antiDebugPass] : []), passes.constantPropagate].reduce((ast, pass) => pass.run(ast, row.source), parser.parse(row.source)))}));
    const directory = mkdtempSync(join(tmpdir(), "array-fold-"));
    try {
      const names = modules.flatMap(row => [["before", row.source], ["after", row.code]].map(([stage, code]) => {
        const name = `${row.id}-${stage}`;
        writeFileSync(join(directory, `${name}.mjs`), `import "./${name}-peer.mjs";\n${code}`);
        writeFileSync(join(directory, `${name}-peer.mjs`), `import * as peer from "./${name}.mjs";globalThis.hook=()=>{try{(peer.values??peer.default)[0]=9;}catch{}};`);
        return name;
      }));
      writeFileSync(join(directory, "run.mjs"), `const answers={};for(const name of ${JSON.stringify(names)}){await import("./"+name+".mjs");answers[name]=globalThis.answer;}console.log(JSON.stringify(answers));`);
      const child = spawnSync(process.execPath, [join(directory, "run.mjs")], {cwd: directory, encoding: "utf8", timeout: 10000});
      expect({error: child.error, signal: child.signal, status: child.status, stderr: child.stderr}).toEqual({error: undefined, signal: null, status: 0, stderr: ""});
      expect(JSON.parse(child.stdout)).toEqual(Object.fromEntries(modules.flatMap(row => [[`${row.id}-before`, row.answer], [`${row.id}-after`, row.answer]])));
      expect(modules.map(row => [row.id, !row.code.includes("values[0]")])).toEqual(modules.map(row => [row.id, row.folded]));
    } finally { rmSync(directory, {recursive: true, force: true}); }
  }, 20000);

  it("reads of literal arrays stay when the length may have changed before a write that depends on it", () => {
    // The write to index 3 makes the length 4, so fill ends at index 3 and changes the second element.
    const grown = (id: string, write: string) => ({id, source: `const values=[5,6];${write}values.fill(9,0,-1);answer=values[1];`, answer: 9, folded: false});
    const rows = [
      grown("assignment", "values[3]=8;"),
      grown("compound-assignment", "values[3]+=1;"),
      grown("logical-assignment", "values[3]??=8;"),
      grown("postfix-update", "values[3]++;"),
      grown("prefix-update", "--values[3];"),
      grown("array-pattern", "[values[3]]=[8];"),
      grown("array-pattern-default", "[values[3]=8]=[];"),
      grown("array-pattern-rest", "[...values[3]]=[8];"),
      grown("object-pattern", "({x:values[3]}={x:8});"),
      grown("object-pattern-default", "({x:values[3]=8}={});"),
      grown("object-pattern-rest", "({...values[3]}={x:8});"),
      grown("nested-pattern", "({x:[values[3]]}={x:[8]});"),
      grown("for-of", "for(values[3] of [8]);"),
      grown("for-of-pattern", "for([values[3]] of [[8]]);"),
      grown("for-in", "for(values[3] in {x:1});"),
      grown("alias", "const other=values;other[3]++;"),
      grown("called-function", "function grow(){values[3]++;}grow();"),
      {id:"copy-from-behind-the-old-end",source:'const values=[5,6,7];values.push(1,2);values.copyWithin(0,1,5);answer=values[2];',answer:1,folded:false},
      {id:"pop-in-function-called-twice",source:'const values=[5,6,7];function shorten(){values.pop();}shorten();shorten();answer=values[1];',answer:undefined,folded:false},
      {id:"negative-splice-in-loop",source:'const values=[5,6,7];for(const turn of [1,2])values.splice(-1);answer=values[1];',answer:undefined,folded:false},
      // Here the length is known at each step, or it does not matter: the read is replaced.
      {id:"write-inside-the-length",source:'const values=[5,6];values[0]++;values.fill(9,0,-1);answer=values[1];',answer:6,folded:true},
      {id:"growth-alone",source:'const values=[5,6];values[3]++;answer=values[1];',answer:6,folded:true},
      {id:"delete-behind-the-end",source:'const values=[5,6];delete values[3];values.fill(9,0,-1);answer=values[1];',answer:6,folded:true},
      {id:"copy-inside-the-length",source:'const values=[5,6,7];values.push(1);values.copyWithin(0,1,2);answer=values[2];',answer:7,folded:true},
      {id:"single-pop",source:'const values=[5,6,7];values.pop();answer=values[1];',answer:6,folded:true},
      {id:"single-pop-in-function",source:'function probe(){const values=[5,6,7];values.pop();return answer=values[1];}probe();probe();',answer:6,folded:true},
    ];
    const results = preserve("array-length-effects", "constantPropagate", rows);
    expect(results.map(row => [row.id, !row.code.includes("answer = values[")])).toEqual(rows.map(row => [row.id, row.folded]));
  });

  it("cross-branch typeof rejects shadowed undefined classes and meaningful initializers", () => {
    preserve("propagation-typeof", "constantPropagate", [
      {id:"rhs-shadow",source:'function probe(undefined,flag){var value;if(flag){value=undefined;}else{value=undefined;}answer=typeof value;}probe(7,true);',answer:"number"},
      {id:"initializer-shadow",source:'function probe(undefined,flag){var value=undefined;answer=typeof value;if(flag){value="a";}else{value="b";}return value;}probe(7,true);',answer:"number"},
    ]);
  });

  it("intrinsic-spelled DCE initializers preserve TDZ throws and with getters", () => {
    const rows: Row[]=[];
    for (const name of ["undefined","NaN","Infinity"]) {
      rows.push({id:name+"-tdz",source:`function probe(){var unused=${name};let ${name}=7;answer=1;}probe();`,throws:"ReferenceError"});
      rows.push({id:name+"-getter",source:`function probe(){with({get ${name}(){events.push("${name}");return 7;}}){var unused=${name};}answer=1;}probe();`,answer:1});
    }
    preserve("dce-intrinsic-purity", "deadCodeEliminate", rows);
  });

  it("safe intrinsic folding and harmless DCE reads retain useful transformations", () => {
    const folded=preserve("safe-intrinsic", "constantFold", [{id:"unbound",source:'answer=[void 0,typeof undefined,1+2];',answer:[undefined,"undefined",3]}])[0];
    expect(nodes(folded.ast,"UnaryExpression")).toHaveLength(0);expect(nodes(folded.ast,"BinaryExpression")).toHaveLength(0);
    const removed=preserve("safe-intrinsic-dce", "deadCodeEliminate", [{id:"pure",source:'function probe(){var a=undefined,b=NaN,c=Infinity;answer=1;}probe();',answer:1}])[0];
    expect(nodes(removed.ast,"VariableDeclarator")).toHaveLength(0);
  });

  it("proxy replacement preserves bare and parenthesized possible intrinsic eval indirectness", () => {
    const results=[["bare",proxy("eval")],["parenthesized",proxy("(eval)")],["parameter",'(function(eval,local){var ops={call:function(fn,code){return fn(code);}};ops.call(eval,"local=42");answer=local;})(eval,1);']].map(([id,source]) => {
      const output=runPass("controlFlowObject",source);
      return {id,source,output:output.code,before:observe(source),after:observe(output.code),bareCalls:bareEvalCalls(output.ast)};
    });
    record("proxy-negative",results);
    expect(results.map(row => row.before.globals.answer)).toEqual(results.map(() => encode(1)));
    expect(results.map(row => row.after)).toEqual(results.map(row => row.before));
    expect(results.map(row => row.bareCalls)).toEqual([0,0,0]);
  });

  it("eligible indirect and proven ordinary proxy calls still inline", () => {
    const rows=[
      {id:"sequence",source:proxy("(0,eval)")}, {id:"member",source:proxy("globalThis.eval")},
      {id:"alias",source:proxy("alias","const alias=eval;")},
      {id:"ordinary-eval",source:proxy("eval","const eval=function(code){return code;};")},
      {id:"unrelated-argument",source:'function probe(){var ops={call:function(fn,value,ignored){return fn(value);}};answer=ops.call(function(value){return value+1;},1,eval);}probe();'},
    ];
    const outputs=preserve("proxy-positive", "controlFlowObject", rows);
    for (const row of outputs) expect(nodes(row.ast,"CallExpression").filter((node: any) => node.callee.type === "MemberExpression" && node.callee.object.name === "ops"),row.id).toHaveLength(0);
  });

  it("existing optional eval remains optional and indirect", () => {
    const source='function probe(local){eval?.("local=42");answer=local;}probe(1);';
    const rows=preserve("optional-eval", "controlFlowObject", [{id:"optional",source,answer:1}]);
    expect(nodes(rows[0].ast,"OptionalCallExpression")).toHaveLength(1);
  });

  it("alias propagation cannot create a direct intrinsic eval call", () => {
    const source='(function(eval,local){const alias=eval;alias("local=42");answer=local;})(eval,1);';
    const output=runPass("constantPropagate",source);
    record("propagation-eval-callee",{source,code:output.code,before:observe(source),after:observe(output.code)});
    expect(observe(source).globals.answer).toEqual(encode(1)); expect(observe(output.code)).toEqual(observe(source));
    expect(bareEvalCalls(output.ast)).toBe(0);
  });

  it("DCE retains dynamic-only variables and contaminated branch decisions", () => {
    preserve("dce-dynamic", "deadCodeEliminate", [
      {id:"variable",source:'function probe(){var hidden=42;eval("answer=hidden");}probe();',answer:42},
      {id:"global-property",source:'var _0xv=42;answer=globalThis._0xv;',answer:42},
      {id:"global-dynamic",source:'let _0xv=42;answer=(0,eval)("_0xv");',answer:42},
      {id:"branch-ternary",source:'function probe(){var value=0;eval("value=1");if(value){events.push("yes");}else{events.push("no");}answer=value?42:1;}probe();',answer:42},
    ]);
  });

  it("literal-only DCE branches remain eligible beside a dynamic observer", () => {
    const source='function probe(){eval("side=1");if(true){answer=1;}else{answer=2;}}probe();';
    const rows=preserve("dce-literal", "deadCodeEliminate", [{id:"literal",source,answer:1}]);
    expect(nodes(rows[0].ast,"IfStatement")).toHaveLength(0);
  });

  it("CFO retains dynamically observed storage after substitutions and recrawl", () => {
    const source='function probe(){var ops={text:"x"};events.push(ops.text);eval("answer=ops.text");}probe();';
    preserve("cfo-storage", "controlFlowObject", [{id:"storage-read",source,answer:"x"},
      {id:"storage-write",source:'function probe(){var ops={text:"x"};eval("ops.text=String(7)");answer=ops.text;}probe();',answer:"7"}]);
  });

  it("Annex B implicit writes remain live dependencies of DCE evaluation", () => {
    preserve("annex-b-evaluation", "deadCodeEliminate", [{id:"implicit-write",source:'function probe(){var value=0;{function value(){return 7;}}answer=value?42:1;}probe();',answer:42}]);
  });

  it.each(["same File", "reparsed File"])("fresh observers replace old binding facts on %s", (shape: string) => {
    const clean='function probe(){var value=1;answer=value;}probe();';
    const hazardous='function probe(){var value=1;eval("value=2");answer=value;}probe();';
    let ast=parser.parse(clean); passes.constantPropagate.run(ast,clean);
    expect(observe(parser.generate(ast)).globals.answer).toEqual(encode(1));
    const oldBindings: any[]=[];babel.traverse(ast,{FunctionDeclaration(path: any){oldBindings.push(path.scope.getBinding("value"));}});
    if(shape==="same File") ast.program.body=parser.parse(hazardous).program.body;
    else ast=parser.parse(hazardous);
    babel.traverse(ast,{Program(path: any){path.scope.crawl();}});
    const newBindings: any[]=[];babel.traverse(ast,{FunctionDeclaration(path: any){newBindings.push(path.scope.getBinding("value"));}});
    expect(newBindings[0]).not.toBe(oldBindings[0]);
    passes.constantPropagate.run(ast,clean);
    const observed=observe(parser.generate(ast));record("fresh-"+shape.replaceAll(" ","-"),{shape,code:parser.generate(ast),observed});
    ast.program.body=parser.parse(clean).program.body;babel.traverse(ast,{Program(path: any){path.scope.crawl();}});
    passes.constantPropagate.run(ast,hazardous);
    expect(observe(parser.generate(ast))).toEqual(observe(clean));
    expect(nodes(ast,"AssignmentExpression").find((node: any) => node.left.name === "answer").right.type).toBe("NumericLiteral");
    expect(observed).toEqual(observe(hazardous));
  });

  it("a real predecessor transform and CFO internal recrawl keep current storage facts", () => {
    const source='function probe(){var ops={text:"x"};events.push(ops["te"+"xt"]);eval("answer=ops.text");}probe();';
    const ast=parser.parse(source);passes.constantFold.run(ast,source);
    expect(nodes(ast,"BinaryExpression")).toHaveLength(0);
    passes.controlFlowObject.run(ast,source);
    const code=parser.generate(ast);record("predecessor-storage",{source,code,before:observe(source),after:observe(code)});
    expect(observe(code)).toEqual(observe(source));
  });

  describe("Annex-B labelled function owner facts", () => {
    const ownerRows = [
      {id: "T-AL-RNF-P01", boundary: "BlockStatement", owner: "Program", labels: 1, source: "if(false){L:function g(){}}globalThis.answer=g;"},
      {id: "T-AL-RNF-P02", boundary: "BlockStatement", owner: "Program", labels: 2, source: "if(false){L1:L2:function g(){}}globalThis.answer=g;"},
      {id: "T-AL-RNF-P03", boundary: "BlockStatement", owner: "FunctionDeclaration", labels: 1, source: "function outer(){if(false){L:function g(){}}globalThis.answer=g;}outer();"},
      {id: "T-AL-RNF-P04", boundary: "BlockStatement", owner: "FunctionDeclaration", labels: 2, source: "function outer(){if(false){L1:L2:function g(){}}globalThis.answer=g;}outer();"},
      {id: "T-AL-RNF-P05", boundary: "SwitchCase", owner: "Program", labels: 1, source: "switch(0){case 1:L:function g(){}}globalThis.answer=g;"},
      {id: "T-AL-RNF-P06", boundary: "SwitchCase", owner: "Program", labels: 2, source: "switch(0){case 1:L1:L2:function g(){}}globalThis.answer=g;"},
      {id: "T-AL-RNF-P07", boundary: "SwitchCase", owner: "FunctionDeclaration", labels: 1, source: "function outer(){switch(0){case 1:L:function g(){}}globalThis.answer=g;}outer();"},
      {id: "T-AL-RNF-P08", boundary: "SwitchCase", owner: "FunctionDeclaration", labels: 2, source: "function outer(){switch(0){case 1:L1:L2:function g(){}}globalThis.answer=g;}outer();"},
    ] as const;

    it.each(ownerRows)("$id records the exact $owner owner through $labels label(s) to $boundary", (row) => {
      const ast = parser.parse(row.source);
      let declaration: any;
      let program: any;
      babel.traverse(ast, {
        Program(path: any) { program = path; },
        FunctionDeclaration(path: any) { if (path.node.id?.name === "g") declaration = path; },
      });
      expect(declaration, row.id + " declaration").toBeDefined();
      const owner = declaration.getFunctionParent() ?? program;
      let boundary = declaration.parentPath;
      let labels = 0;
      while (boundary?.isLabeledStatement()) {
        labels += 1;
        boundary = boundary.parentPath;
      }
      const members = facts.runtimeNameFacts(ast).owners.get("g");
      expect({
        boundary: boundary?.node.type,
        labels,
        owner: owner?.node.type,
        declaringBindingPresent: owner?.scope.getBinding("g") !== undefined,
        memberCount: members?.size ?? 0,
        exactOwner: members?.has(owner) ?? false,
      }).toEqual({
        boundary: row.boundary,
        labels: row.labels,
        owner: row.owner,
        declaringBindingPresent: false,
        memberCount: 1,
        exactOwner: true,
      });
    });

    const precisionRows = [
      {id: "T-AL-RNF-N01", case: "direct Program label", source: "L:function g(){}globalThis.answer=g;", binding: true},
      {id: "T-AL-RNF-N02", case: "direct function-body label", source: "function outer(){L:function g(){}globalThis.answer=g;}outer();", binding: true},
      {id: "T-AL-RNF-N03", case: "strict Script", source: "function outer(){'use strict';if(false){L:function g(){}}}outer();", binding: null},
      {id: "T-AL-RNF-N04", case: "Module", source: "export {};if(false){L:function g(){}}", binding: null},
      {id: "T-AL-RNF-N05", case: "async declaration", source: "if(false){async function g(){}}", binding: null},
      {id: "T-AL-RNF-N06", case: "generator declaration", source: "if(false){function* g(){}}", binding: null},
      {id: "T-AL-RNF-N07", case: "first non-label parent is IfStatement", source: "if(false)L:function g(){}", binding: null},
    ] as const;

    it.each(precisionRows)("$id excludes $case from the fallback owner relation", (row) => {
      const ast = parser.parse(row.source);
      let declaration: any;
      let program: any;
      babel.traverse(ast, {
        Program(path: any) { program = path; },
        FunctionDeclaration(path: any) { if (path.node.id?.name === "g") declaration = path; },
      });
      expect(declaration, row.id + " declaration").toBeDefined();
      const owner = declaration.getFunctionParent() ?? program;
      const ownerEntry = facts.runtimeNameFacts(ast).owners.get("g");
      expect(ownerEntry).toBeUndefined();
      if (row.binding !== null) expect(owner.scope.getBinding("g") !== undefined).toBe(row.binding);
    });

    it.each([
      {id: "T-AL-RNF-DIRECT-BLOCK", source: "if(false){function g(){}}", boundary: "BlockStatement"},
      {id: "T-AL-RNF-DIRECT-SWITCH", source: "switch(0){case 1:function g(){}}", boundary: "SwitchCase"},
    ])("$id preserves the existing zero-label $boundary owner fact", ({source}) => {
      const ast = parser.parse(source);
      let declaration: any;
      let program: any;
      babel.traverse(ast, {
        Program(path: any) { program = path; },
        FunctionDeclaration(path: any) { if (path.node.id?.name === "g") declaration = path; },
      });
      const owner = declaration?.getFunctionParent() ?? program;
      expect(facts.runtimeNameFacts(ast).owners.get("g")?.has(owner)).toBe(true);
    });

    it("T-AL-RNF-I01 keeps same-spelled facts on exact owner objects", () => {
      const ast = parser.parse("function left(){{L:function len(){return 5;}}}function right(){function len(){return 7;}return len;}left();right();");
      const owners: Record<string, any> = {};
      babel.traverse(ast, {FunctionDeclaration(path: any) {
        if (["left", "right"].includes(path.node.id?.name)) owners[path.node.id.name] = path;
      }});
      const members = facts.runtimeNameFacts(ast).owners.get("len");
      expect({left: members?.has(owners.left) ?? false, right: members?.has(owners.right) ?? false, size: members?.size ?? 0})
        .toEqual({left: true, right: false, size: 1});
    });

    it.each([
      {id: "T-AL-SR-P01", expectedName: "length_", source: "function left(){var _0xa=[1].length;{L:function len(){return 5;}}globalThis.answer=_0xa;}left();"},
      {id: "T-AL-SR-I02", expectedName: "len", source: "function left(){{L:function len(){return 5;}}}function right(){var _0xa=[1].length;globalThis.answer=_0xa;}left();right();"},
    ])("$id applies labelled-owner collision only inside the exact owner", ({source, expectedName}) => {
      const before = observe(source);
      const ast = parser.parse(source);
      let binding: any;
      babel.traverse(ast, {VariableDeclarator(path: any) {
        if (path.node.id.type === "Identifier" && path.node.id.name === "_0xa") binding = path.scope.getBinding("_0xa");
      }});
      expect(binding).toBeDefined();
      passes.semanticRename.run(ast, source);
      const code = parser.generate(ast);
      expect({name: binding.identifier.name, before, after: observe(code)}).toEqual({name: expectedName, before, after: before});
    });
  });
});

import vm from "node:vm";

function observeRuntimeFrame(source: string, frame: string): any {
  const effects: any[] = [];
  const context: any = vm.createContext({});
  const root = vm.runInContext("globalThis", context);
  if (frame === "consume") context.consume = (target: any) => {
    effects.push("consume");
    target.Function("value=2")();
  };
  if (frame === "iterator") Object.defineProperty(context, Symbol.iterator, {
    value: function* () {
      effects.push("iterator", encode(root._0xlen));
      root.Function("value=2")();
      yield root._0xlen;
    },
    enumerable: false,
  });
  if (frame === "external") context.external = {root, Ctor: root.Function};
  let completion: any = {kind: "normal"};
  try {new vm.Script(source).runInContext(context, {timeout: 1000});}
  catch (error: any) {completion = {kind: "throw", name: error.name, message: error.message};}
  return {completion, globals: {answer: Object.hasOwn(context, "answer") ? encode(context.answer) : {type: "absent"}}, effects};
}

function expectRuntimePostcondition(ast: any, post: string): void {
  const declarations = nodes(ast, "VariableDeclarator");
  if (post === "numeric") {
    const answer = nodes(ast, "AssignmentExpression").find((node: any) => node.left.name === "answer" || node.left.property?.name === "answer");
    expect(answer?.right.type).toBe("NumericLiteral");
  } else if (post.startsWith("rename:")) {
    expect(declarations.some((node: any) => node.id.name === post.slice(7))).toBe(false);
  } else if (post === "no-if") {
    expect(nodes(ast, "IfStatement")).toHaveLength(0);
  } else if (post === "no-conditional" || post === "optional-selected") {
    expect(nodes(ast, "ConditionalExpression")).toHaveLength(0);
    if (post === "optional-selected") expect(nodes(ast, "OptionalCallExpression")).toHaveLength(1);
  } else if (post === "indirect-conditional") {
    expect(nodes(ast, "ConditionalExpression")).toHaveLength(1);
    expect(bareEvalCalls(ast)).toBe(0);
  } else if (post === "no-ops-call") {
    expect(nodes(ast, "CallExpression").filter((node: any) => node.callee.type === "MemberExpression" && node.callee.object.name === "ops")).toHaveLength(0);
  } else if (post === "no-storage") {
    expect(declarations.some((node: any) => node.id.name === "ops")).toBe(false);
    expect(nodes(ast, "MemberExpression").filter((node: any) => node.object.name === "ops")).toHaveLength(0);
  } else if (post === "clean-hidden") {
    expect(declarations.some((node: any) => node.id.name === "hidden")).toBe(false);
  } else if (post === "clean-tail") {
    expect(nodes(ast, "StringLiteral").some((node: any) => node.value === "unreachable")).toBe(false);
  } else if (post === "function-hidden") {
    expect(nodes(ast, "FunctionDeclaration").some((node: any) => node.id?.name === "hidden")).toBe(true);
  } else {
    throw new Error("Unknown test postcondition: " + post);
  }
}

const runtimeBindingCases: any[] = [
  {"partition":"P-R2-01","id":"exact-hoist-return","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"hidden=42\");globalThis.answer=hidden;return;var hidden;}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-return-init","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"hidden=42\");globalThis.answer=hidden;return;var hidden=events.push(\"unreachable\");}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-throw","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";try{eval(\"hidden=42\");globalThis.answer=hidden;throw 0;var hidden;}catch(error){events.push(error);}}probe();","answer":{"type":"number","value":42},"events":{"type":"array","values":[{"type":"number","value":0}]}},
  {"partition":"P-R2-01","id":"hoist-break","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";while(true){eval(\"hidden=42\");globalThis.answer=hidden;break;var hidden;}}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-continue","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";for(let count=0;count<1;count++){eval(\"hidden=42\");globalThis.answer=hidden;continue;var hidden;}}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-destructure","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"hidden=42\");globalThis.answer=hidden;return;var {hidden}=events.push(\"unreachable\");}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-block","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"hidden=42\");globalThis.answer=hidden;return;{var hidden;}}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-for","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"hidden=42\");globalThis.answer=hidden;return;for(var hidden of [1]){}}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-annex-b","pass":"deadCodeEliminate","source":"function probe(){eval(\"\\\"use strict\\\";hidden=42\");globalThis.answer=hidden;return;{function hidden(){}}}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-01","id":"hoist-function-control","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"globalThis.answer=hidden()\");return;function hidden(){return 7;}}probe();","answer":{"type":"number","value":7},"post":"function-hidden"},
  {"partition":"P-R2-01","id":"hoist-ordinary-unreachable","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";globalThis.answer=42;return;events.push(\"unreachable\");var unused;}probe();","answer":{"type":"number","value":42},"post":"clean-tail"},
  {"partition":"P-R2-01","id":"let-dynamic-tdz","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";globalThis.answer=eval(\"typeof hidden\");return;let hidden;}probe();","answer":{"type":"absent"},"error":"ReferenceError"},
  {"partition":"P-R2-01","id":"class-dynamic-tdz","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";globalThis.answer=eval(\"typeof hidden\");return;class hidden{}}probe();","answer":{"type":"absent"},"error":"ReferenceError"},
  {"partition":"P-R2-01","id":"branch-else-hoist","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"hidden=42\");globalThis.answer=hidden;if(true){events.push(\"selected\");}else{var hidden;}}probe();","answer":{"type":"number","value":42},"events":{"type":"array","values":[{"type":"string","value":"selected"}]}},
  {"partition":"P-R2-01","id":"branch-consequent-hoist","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";eval(\"hidden=42\");globalThis.answer=hidden;if(false){var hidden;}else{events.push(\"selected\");}}probe();","answer":{"type":"number","value":42},"events":{"type":"array","values":[{"type":"string","value":"selected"}]}},
  {"partition":"P-R2-01","id":"block-lexical-clean","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";globalThis.answer=eval(\"typeof hidden\");return;{let hidden;}}probe();","answer":{"type":"string","value":"undefined"},"post":"clean-hidden"},
  {"partition":"P-R2-01","id":"function-var-clean","pass":"deadCodeEliminate","source":"function probe(){\"use strict\";globalThis.answer=eval(\"typeof hidden\");return;function inner(){var hidden;}events.push(\"unreachable\");}probe();","answer":{"type":"string","value":"undefined"},"post":"clean-tail"},
  {"partition":"P-R2-02","id":"nonintrinsic-zero-constant-propagate","pass":"constantPropagate","source":"function probe(){const eval=0;var value=1;try{eval(\"value=42\");}catch(error){events.push(error.name);}answer=value;}probe();","answer":{"type":"number","value":1},"events":{"type":"array","values":[{"type":"string","value":"TypeError"}]},"post":"numeric"},
  {"partition":"P-R2-02","id":"nonintrinsic-zero-ast-rename","pass":"astRename","source":"function probe(){const eval=0;var _0xv=1;try{eval(\"_0xv=42\");}catch(error){events.push(error.name);}answer=_0xv;}probe();","answer":{"type":"number","value":1},"events":{"type":"array","values":[{"type":"string","value":"TypeError"}]},"post":"rename:_0xv"},
  {"partition":"P-R2-02","id":"nonintrinsic-zero-semantic-rename","pass":"semanticRename","source":"function probe(){const eval=0;var _0xlen=[1].length;try{eval(\"_0xlen=42\");}catch(error){events.push(error.name);}answer=_0xlen;}probe();","answer":{"type":"number","value":1},"events":{"type":"array","values":[{"type":"string","value":"TypeError"}]},"post":"rename:_0xlen"},
  {"partition":"P-R2-02","id":"nonintrinsic-zero-dead-code-eliminate","pass":"deadCodeEliminate","source":"function probe(){const eval=0;var value=1;try{eval(\"value=42\");}catch(e){events.push(e.name);}if(value){answer=42;}else{answer=1;}}probe();","answer":{"type":"number","value":42},"events":{"type":"array","values":[{"type":"string","value":"TypeError"}]},"post":"no-if"},
  {"partition":"P-R2-02","id":"nonintrinsic-zero-constant-fold","pass":"constantFold","source":"function probe(){const eval=0;try{(true?eval:function(){})(\"ignored\");}catch(e){events.push(e.name);}answer=1;}probe();","answer":{"type":"number","value":1},"events":{"type":"array","values":[{"type":"string","value":"TypeError"}]},"post":"no-conditional"},
  {"partition":"P-R2-02","id":"nonintrinsic-zero-control-flow-object","pass":"controlFlowObject","source":"function probe(){const eval=0;var ops={call:function(f,s){return f(s);}};try{ops.call(eval,\"ignored\");}catch(e){events.push(e.name);}answer=1;}probe();","answer":{"type":"number","value":1},"events":{"type":"array","values":[{"type":"string","value":"TypeError"}]},"post":"no-ops-call"},
  {"partition":"P-R2-03","id":"discard-eval-constant-propagate","pass":"constantPropagate","source":"var value=1;void eval;answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R2-03","id":"discard-eval-semantic-rename","pass":"semanticRename","source":"var _0xlen=[1].length;void eval;answer=_0xlen;","answer":{"type":"number","value":1},"post":"rename:_0xlen"},
  {"partition":"P-R2-03","id":"discard-eval-dead-code-eliminate","pass":"deadCodeEliminate","source":"var hidden=42;void eval;answer=1;","answer":{"type":"number","value":1},"post":"clean-hidden"},
  {"partition":"P-R2-03","id":"discard-eval-control-flow-object","pass":"controlFlowObject","source":"var ops={text:\"x\"};void eval;answer=ops.text;","answer":{"type":"string","value":"x"},"post":"no-storage"},
  {"partition":"P-R2-03","id":"discard-Function-constant-propagate","pass":"constantPropagate","source":"var value=1;void Function;answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R2-03","id":"discard-Function-semantic-rename","pass":"semanticRename","source":"var _0xlen=[1].length;void Function;answer=_0xlen;","answer":{"type":"number","value":1},"post":"rename:_0xlen"},
  {"partition":"P-R2-03","id":"discard-Function-dead-code-eliminate","pass":"deadCodeEliminate","source":"var hidden=42;void Function;answer=1;","answer":{"type":"number","value":1},"post":"clean-hidden"},
  {"partition":"P-R2-03","id":"discard-Function-control-flow-object","pass":"controlFlowObject","source":"var ops={text:\"x\"};void Function;answer=ops.text;","answer":{"type":"string","value":"x"},"post":"no-storage"},
  {"partition":"P-R3-01","id":"bare-eval-constant-propagate","pass":"constantPropagate","source":"var value=1;eval;answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R3-01","id":"bare-eval-semantic-rename","pass":"semanticRename","source":"var _0xlen=[1].length;eval;answer=_0xlen;","answer":{"type":"number","value":1},"post":"rename:_0xlen"},
  {"partition":"P-R3-01","id":"bare-eval-dead-code-eliminate","pass":"deadCodeEliminate","source":"var hidden=42;eval;answer=1;","answer":{"type":"number","value":1},"post":"clean-hidden"},
  {"partition":"P-R3-01","id":"bare-eval-control-flow-object","pass":"controlFlowObject","source":"var ops={text:\"x\"};eval;answer=ops.text;","answer":{"type":"string","value":"x"},"post":"no-storage"},
  {"partition":"P-R3-01","id":"bare-Function-constant-propagate","pass":"constantPropagate","source":"var value=1;Function;answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R3-01","id":"bare-Function-semantic-rename","pass":"semanticRename","source":"var _0xlen=[1].length;Function;answer=_0xlen;","answer":{"type":"number","value":1},"post":"rename:_0xlen"},
  {"partition":"P-R3-01","id":"bare-Function-dead-code-eliminate","pass":"deadCodeEliminate","source":"var hidden=42;Function;answer=1;","answer":{"type":"number","value":1},"post":"clean-hidden"},
  {"partition":"P-R3-01","id":"bare-Function-control-flow-object","pass":"controlFlowObject","source":"var ops={text:\"x\"};Function;answer=ops.text;","answer":{"type":"string","value":"x"},"post":"no-storage"},
  {"partition":"P-R2-03","id":"invoked-eval","pass":"constantPropagate","source":"var value=1;(0,eval)(\"value=2\");answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-03","id":"escaped-eval","pass":"constantPropagate","source":"var value=1;[ eval ].forEach(fn=>fn(\"value=2\"));answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-03","id":"invoked-Function","pass":"constantPropagate","source":"var value=1;Function(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-03","id":"escaped-Function","pass":"constantPropagate","source":"var value=1;[ Function ].forEach(fn=>fn(\"value=2\")());answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-04","id":"before-init:constant-propagate","pass":"constantPropagate","source":"let value=1;eval(\"value=42\");answer=value;var eval=function(code){return code;};","answer":{"type":"number","value":42}},
  {"partition":"P-R2-04","id":"before-init:constant-fold","pass":"constantFold","source":"function probe(){eval(\"var undefined=7\");answer=void 0;}probe();var eval=function(code){return code;};","answer":{"type":"undefined"}},
  {"partition":"P-R2-04","id":"block-order:constant-propagate","pass":"constantPropagate","source":"const saved=globalThis.eval;var eval=function(code){return code;};globalThis.eval=saved;{let value=1;eval(\"value=42\");answer=value;}","answer":{"type":"number","value":42}},
  {"partition":"P-R2-04","id":"compound-final:constant-propagate","pass":"constantPropagate","source":"const saved=globalThis.eval;var eval=function(code){return code;};globalThis.eval=saved;function probe(){var value=1;eval(\"value=42\");answer=value;}probe();","answer":{"type":"number","value":42}},
  {"partition":"P-R2-04","id":"constructor:constant-propagate","pass":"constantPropagate","source":"const actual=(function(){}).constructor;var Function=function(){return function(){};};let value=1;install(actual);Function(\"value=2\")();answer=value;function install(Constructor){globalThis.Function=Constructor;}","answer":{"type":"number","value":2}},
  {"partition":"P-R2-04","id":"immutable-callee-control","pass":"controlFlowObject","source":"const eval=function(code){return 1;};function probe(){const ops={call:function(f,s){return f(s);}};consume(globalThis);answer=ops.call(eval,\"ignored\");}probe();","answer":{"type":"number","value":1},"post":"no-ops-call","frame":"consume","effects":["consume"]},
  {"partition":"P-R2-05","id":"constant-fold:conditional","pass":"constantFold","source":"function probe(local){(true?eval:function(code){return code;})(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"indirect-conditional"},
  {"partition":"P-R2-05","id":"constant-fold:grouped","pass":"constantFold","source":"function probe(local){((false?function(code){return code;}:(eval)))(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"indirect-conditional"},
  {"partition":"P-R2-05","id":"constant-fold:parameter","pass":"constantFold","source":"(function(eval,local){(true?eval:function(code){return code;})(\"local=42\");answer=local;})(eval,1);","answer":{"type":"number","value":1},"post":"indirect-conditional"},
  {"partition":"P-R2-05","id":"constant-fold:ordinary","pass":"constantFold","source":"function probe(local){const eval=function(code){return code;};(true?eval:function(code){return code;})(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"no-conditional"},
  {"partition":"P-R2-05","id":"constant-fold:optional","pass":"constantFold","source":"function probe(local){(true?eval:function(code){return code;})?.(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"optional-selected"},
  {"partition":"P-R2-05","id":"dead-code-eliminate:conditional","pass":"deadCodeEliminate","source":"function probe(local){(true?eval:function(code){return code;})(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"indirect-conditional"},
  {"partition":"P-R2-05","id":"dead-code-eliminate:grouped","pass":"deadCodeEliminate","source":"function probe(local){((false?function(code){return code;}:(eval)))(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"indirect-conditional"},
  {"partition":"P-R2-05","id":"dead-code-eliminate:parameter","pass":"deadCodeEliminate","source":"(function(eval,local){(true?eval:function(code){return code;})(\"local=42\");answer=local;})(eval,1);","answer":{"type":"number","value":1},"post":"indirect-conditional"},
  {"partition":"P-R2-05","id":"dead-code-eliminate:ordinary","pass":"deadCodeEliminate","source":"function probe(local){const eval=function(code){return code;};(true?eval:function(code){return code;})(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"no-conditional"},
  {"partition":"P-R2-05","id":"dead-code-eliminate:optional","pass":"deadCodeEliminate","source":"function probe(local){(true?eval:function(code){return code;})?.(\"local=42\");answer=local;}probe(1);","answer":{"type":"number","value":1},"post":"optional-selected"},
  {"partition":"P-R2-06","id":"with-initializer","pass":"constantPropagate","source":"function probe(){with({value:2}){var value=1;}answer=value;}probe();","answer":{"type":"undefined"}},
  {"partition":"P-R2-06","id":"with-setter","pass":"deadCodeEliminate","source":"function probe(){with({set value(x){events.push(x);}}){var value=7;}answer=1;}probe();","answer":{"type":"number","value":1},"events":{"type":"array","values":[{"type":"number","value":7}]}},
  {"partition":"P-R2-06","id":"global-pattern","pass":"constantPropagate","source":"var value=1;({x:globalThis.value}={x:2});answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-06","id":"global-iteration","pass":"constantPropagate","source":"var value=1;for(globalThis.value of [2]){}answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-06","id":"global-array-alias","pass":"constantPropagate","source":"const values=[1];var alias=values;globalThis.alias[0]=2;answer=values[0];","answer":{"type":"number","value":2}},
  {"partition":"P-R2-06","id":"global-storage","pass":"controlFlowObject","source":"var ops={text:\"x\"};globalThis.ops.text=\"y\";answer=ops.text;","answer":{"type":"string","value":"y"}},
  {"partition":"P-R2-06","id":"global-write-control:update","pass":"constantPropagate","source":"function chooseKey(){return \"value\";}globalThis.value=0;let value=1;globalThis[chooseKey()]++;answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R2-07","id":"literal-pattern","pass":"semanticRename","source":"var _0xlen=[1].length;const {_0xlen:copy}=globalThis;answer=copy;","answer":{"type":"number","value":1}},
  {"partition":"P-R2-07","id":"rest-pattern","pass":"semanticRename","source":"var _0xlen=[1].length;const {...copy}=globalThis;answer=copy._0xlen;","answer":{"type":"number","value":1}},
  {"partition":"P-R2-07","id":"nested-pattern","pass":"semanticRename","source":"var _0xlen=[1].length;const {globalThis:{_0xlen:copy}}=globalThis;answer=copy;","answer":{"type":"number","value":1}},
  {"partition":"P-R2-07","id":"declaration-pattern","pass":"deadCodeEliminate","source":"var hidden=42;const {hidden:copy}=globalThis;answer=copy;","answer":{"type":"number","value":42}},
  {"partition":"P-R2-07","id":"storage-pattern","pass":"controlFlowObject","source":"var ops={text:\"x\"};const {ops:alias}=globalThis;answer=ops.text+alias.text;","answer":{"type":"string","value":"xx"}},
  {"partition":"P-R2-07","id":"pattern-value-alias","pass":"constantPropagate","source":"var values=[1];const {values:alias}=globalThis;alias[0]=2;answer=values[0];","answer":{"type":"number","value":2}},
  {"partition":"P-R2-07","id":"constructor-assignment","pass":"constantPropagate","source":"let value=1;var Constructor;({Function:Constructor}=globalThis);Constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-07","id":"literal-sibling-control","pass":"constantPropagate","source":"var observed=1;var safe=2;const {observed:copy}=globalThis;answer=safe;","answer":{"type":"number","value":2},"post":"numeric"},
  {"partition":"P-R2-07","id":"lexical-control","pass":"constantPropagate","source":"let value=1;const {value:copy}=globalThis;answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R2-07","id":"eval-setter","pass":"constantPropagate","source":"let value=1;const sink={set apply(run){run(\"value=2\");}};({eval:sink.apply}=globalThis);answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-07","id":"escaped-code","pass":"constantPropagate","source":"let value=1;consume(globalThis);answer=value;","answer":{"type":"number","value":2},"frame":"consume","effects":["consume"]},
  {"partition":"P-R2-07","id":"iterator-code","pass":"constantPropagate","source":"let value=1;const [copy]=globalThis;answer=value;","answer":{"type":"number","value":2},"frame":"iterator","effects":["iterator",{"type":"undefined"}]},
  {"partition":"P-R2-07","id":"duplicate-root","pass":"constantPropagate","source":"let value=1;var {fake:root,globalThis:root}=globalThis;root.Function(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-07","id":"escaped-local-control","pass":"constantPropagate","source":"function probe(){let value=1;consume(globalThis);answer=value;}probe();","answer":{"type":"number","value":1},"post":"numeric","frame":"consume","effects":["consume"]},
  {"partition":"P-R2-07","id":"global-this-before-init","pass":"constantPropagate","source":"var value=1;globalThis.value=2;answer=value;var globalThis=function(){};","answer":{"type":"number","value":2}},
  {"partition":"P-R2-07","id":"global-this-no-init","pass":"constantPropagate","source":"var value=1;var globalThis;globalThis.value=2;answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R2-07","id":"with-supplied-constructor","pass":"constantPropagate","source":"let value=1;with(external){Ctor(\"value=2\")();}answer=value;","answer":{"type":"number","value":2},"frame":"external","effects":[]},
  {"partition":"P-R2-07","id":"with-lexical-root-control","pass":"constantPropagate","source":"var value=1;with(external){const globalThis={};globalThis.value=2;}answer=value;","answer":{"type":"number","value":1},"post":"numeric","frame":"external","effects":[]},
  {"partition":"P-R2-08","id":"strict-value","pass":"astRename","source":"function outer(){var _0xlong=7;function child(_0xlong){\"use strict\";globalThis.answer=eval(\"typeof value\");}child(0);}outer();","answer":{"type":"string","value":"undefined"}},
  {"partition":"P-R2-08","id":"strict-len","pass":"semanticRename","source":"function outer(){var _0xlong=[1].length;function child(_0xlong){\"use strict\";globalThis.answer=eval(\"typeof len\");}child(0);}outer();","answer":{"type":"string","value":"undefined"}},
  {"partition":"P-R2-08","id":"hidden-candidate-control","pass":"semanticRename","source":"function outer(){var _0xlong=[1].length;function child(_0xlong,len){\"use strict\";globalThis.answer=eval(\"typeof len\");}child(0,9);}outer();","answer":{"type":"string","value":"number"},"post":"rename:_0xlong"},
  {"partition":"P-R2-09","id":"initializer-shadow","pass":"constantPropagate","source":"function probe(undefined){const value=undefined;answer=value;}probe(7);","answer":{"type":"number","value":7}},
  {"partition":"P-R4-01","id":"inherited-constructor-computed","pass":"constantPropagate","source":"var value=1;(function(){})[\"constructor\"](\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R4-01","id":"inherited-constructor-arrow","pass":"constantPropagate","source":"var value=1;(()=>{}).constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R4-01","id":"inherited-constructor-class","pass":"constantPropagate","source":"var value=1;(class{}).constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R4-01","id":"inherited-constructor-shadowed-Function","pass":"constantPropagate","source":"var Function=function(){return function(){};};var value=1;(function(){}).constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R4-01","id":"inherited-constructor-async","pass":"constantPropagate","source":"var value=1;(async function(){}).constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R4-01","id":"inherited-constructor-generator","pass":"constantPropagate","source":"var value=1;(function*(){}).constructor(\"value=2\")().next();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R4-02","id":"own-function-constructor-control","pass":"constantPropagate","source":"const fn=function(){};fn.constructor=function(){return function(){};};var value=1;fn.constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R4-02","id":"object-constructor-control","pass":"constantPropagate","source":"var value=1;({constructor:function(){return function(){}}}).constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R8-01","id":"inherited-function-expression-alias","pass":"constantPropagate","source":"const callable=function(){};var value=1;callable.constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R8-01","id":"inherited-arrow-function-alias","pass":"constantPropagate","source":"const callable=()=>{};var value=1;callable.constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R8-01","id":"inherited-function-declaration-alias","pass":"constantPropagate","source":"function declared(){}const callable=declared;var value=1;callable.constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R8-02","id":"reassigned-callable-constructor-control","pass":"constantPropagate","source":"let callable=function(){};callable={constructor:function(){return function(){}}};var value=1;callable.constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R9-01","id":"reassigned-callable-alias-chain-control","pass":"constantPropagate","source":"const base=function(){};let callable=base;callable={constructor:function(){return function(){}}};var value=1;callable.constructor(\"value=2\")();answer=value;","answer":{"type":"number","value":1},"post":"numeric"},
  {"partition":"P-R10-01","id":"callable-false-conditional-own-constructor","pass":"constantPropagate","source":"const f=function(){};if(false)f.constructor=function(){return function(){}};var value=1;f.constructor(\"value=2\")();globalThis.answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R10-01","id":"callable-uncertain-conditional-own-constructor","pass":"constantPropagate","source":"const f=function(){};if(globalThis.flag)f.constructor=function(){return function(){}};var value=1;f.constructor(\"value=2\")();globalThis.answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R10-01","id":"callable-delete-inherited-constructor","pass":"constantPropagate","source":"const f=function(){};delete f.constructor;var value=1;f.constructor(\"value=2\")();globalThis.answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R10-02","id":"callable-own-constructor-write-after-access-control","pass":"constantPropagate","source":"const f=function(){};var value=1;f.constructor(\"value=2\")();f.constructor=function(){return function(){}};globalThis.answer=value;","answer":{"type":"number","value":2}},
  {"partition":"P-R11-01","id":"callable-own-constructor-assignment-then-delete","pass":"constantPropagate","source":"const f=function(){};f.constructor=function(){return function(){}};delete f.constructor;var value=1;f.constructor(\"value=2\")();globalThis.answer=value;","answer":{"type":"number","value":2}},
];

describe("runtime name resolution additions", () => {
  it.each(runtimeBindingCases)("$partition $id preserves semantics and useful transforms", (row: any) => {
    const before = row.frame ? observeRuntimeFrame(row.source, row.frame) : observe(row.source);
    const output = runPass(row.pass, row.source);
    const after = row.frame ? observeRuntimeFrame(output.code, row.frame) : observe(output.code);
    record("addition-" + row.partition + "-" + row.id.replaceAll(":", "-"), {source: row.source, code: output.code, before, after, post: row.post});
    expect(before.completion.kind, "source completion").toBe(row.error ? "throw" : "normal");
    if (row.error) expect(before.completion.name, "source abrupt completion").toBe(row.error);
    expect(before.globals.answer, "source answer presence and value").toEqual(row.answer);
    if (row.frame) expect(before.effects, "source effects").toEqual(row.effects);
    else {
      expect(before.globals.events, "source effects").toEqual(row.events ?? encode([]));
      expect(before.stdout).toBe(""); expect(before.stderr).toBe("");
    }
    expect(after).toEqual(before);
    if (row.post) expectRuntimePostcondition(output.ast, row.post);
  });

  it.each([{"id":"import","source":"globalThis.answer=eval(\"typeof hidden\");throw new Error(\"sentinel\");import {sep as hidden} from \"node:path\";","answer":{"type":"string","value":"string"}},{"id":"export-var","source":"eval(\"hidden=42\");globalThis.answer=hidden;throw new Error(\"sentinel\");export var hidden;","answer":{"type":"number","value":42}},{"id":"export-function","source":"globalThis.answer=eval(\"hidden()\");throw new Error(\"sentinel\");export function hidden(){return 42;}","answer":{"type":"number","value":42}},{"id":"export-default-named-function","source":"globalThis.answer=eval(\"hidden()\");throw new Error(\"sentinel\");export default function hidden(){return 42;}","answer":{"type":"number","value":42}}] as any[])("P-R2-01 module $id retains instantiated bindings", (row: any) => {
    const execute = (code: string): any => {
      const prefix = 'globalThis.events=[];process.on("uncaughtException",error=>{process.stdout.write(JSON.stringify({completion:{name:error.name,message:error.message},answer:Object.hasOwn(globalThis,"answer")?{type:typeof globalThis.answer,value:globalThis.answer}:{type:"absent"},events:globalThis.events}));});';
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", prefix + code], {cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000});
      expect(result.error).toBeUndefined(); expect(result.signal).toBe(null); expect(result.status).toBe(0); expect(result.stderr).toBe("");
      return JSON.parse(result.stdout);
    };
    const output = runPass("deadCodeEliminate", row.source);
    const before = execute(row.source), after = execute(output.code);
    record("addition-module-" + row.id, {source: row.source, code: output.code, before, after});
    expect(before).toEqual({completion: {name: "Error", message: "sentinel"}, answer: row.answer, events: []});
    expect(after).toEqual(before);
  });
});

const controlFlowUnflattenPassR12 = (await import(pathToFileURL(join(ROOT, "src", "passes", "control-flow-unflatten.ts")).href)).controlFlowUnflattenPass;
const {existsSync: existsSyncR12, mkdtempSync: mkdtempSyncR12, readFileSync: readFileSyncR12, rmSync: rmSyncR12, writeFileSync: writeFileSyncR12} = await import("node:fs");
const {tmpdir: tmpdirR12} = await import("node:os");

type Revision12Case = {id: string; pass: string; source: string; answer: unknown};
function executeRevision12Cases(name: string, rows: Revision12Case[]): any[] {
  const results = rows.map(row => {
    const before = observe(row.source);
    const output = runPass(row.pass, row.source);
    return {...row, before, code: output.code, after: observe(output.code)};
  });
  record(name, results);
  expect(results.map(row => ({id: row.id, completion: row.before.completion.kind, answer: row.before.globals.answer}))).toEqual(
    results.map(row => ({id: row.id, completion: "normal", answer: encode(row.answer)})),
  );
  expect(results.map(row => ({id: row.id, outcome: row.after}))).toEqual(
    results.map(row => ({id: row.id, outcome: row.before})),
  );
  return results;
}

describe("runtime name resolution revision 12 boundaries", () => {
  it("T200 P-R12-01 closes own-constructor state over activation and references", () => {
    executeRevision12Cases("T200-P-R12-01", [
      {id: "default-parameter-before-outer-assignment", pass: "constantPropagate", source: 'const f=function(){};var value=1;h();f.constructor=function(){return function(){}};function h(a=f.constructor("value=2")()){}globalThis.answer=value;', answer: 2},
      {id: "hoisted-nested-delete", pass: "constantPropagate", source: 'const f=function(){};function reset(){delete f.constructor;}f.constructor=function(){return function(){}};reset();var value=1;f.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "generator-suspension-delete", pass: "constantPropagate", source: 'const f=function(){};var value=1;function* gen(){f.constructor=function(){return function(){}};yield;f.constructor("value=2")();}const it=gen();it.next();delete f.constructor;it.next();globalThis.answer=value;', answer: 2},
      {id: "immutable-alias-delete", pass: "constantPropagate", source: 'const f=function(){};const g=f;f.constructor=function(){return function(){}};delete g.constructor;var value=1;f.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "escape-to-callee-delete", pass: "constantPropagate", source: 'const f=function(){};function reset(target){delete target.constructor;}f.constructor=function(){return function(){}};reset(f);var value=1;f.constructor("value=2")();globalThis.answer=value;', answer: 2},
    ]);
  });

  it("T203 P-R12-02 retains exact constructor provenance across the enumerated receivers", () => {
    executeRevision12Cases("T203-P-R12-02", [
      {id: "script-var-read-in-function", pass: "constantPropagate", source: 'var callable=function(){};var value=1;function run(){callable.constructor("value=2")();}run();globalThis.answer=value;', answer: 2},
      {id: "annex-b-owner-name", pass: "constantPropagate", source: '{function callable(){}}var value=1;callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "duplicate-function-declaration", pass: "constantPropagate", source: 'function callable(){}function callable(){}var value=1;callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "all-callable-reassignment", pass: "constantPropagate", source: 'let callable=function(){};callable=()=>{};var value=1;callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "class-declaration", pass: "constantPropagate", source: 'class Callable{}var value=1;Callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "sequence-alias", pass: "constantPropagate", source: 'const callable=(0,function(){});var value=1;callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "callable-parameter", pass: "constantPropagate", source: 'var value=1;(function(callable){callable.constructor("value=2")();})(function(){});globalThis.answer=value;', answer: 2},
      {id: "Object-constructor", pass: "constantPropagate", source: 'var value=1;Object.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "array-constructor-chain", pass: "constantPropagate", source: 'var value=1;[].constructor.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "bound-function", pass: "constantPropagate", source: 'const callable=(function(){}).bind(null);var value=1;callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "call-result-callable", pass: "constantPropagate", source: 'function factory(){return function(){}}const callable=factory();var value=1;callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "own-Object-constructor", pass: "constantPropagate", source: 'const callable=function(){};callable.constructor=Object.constructor;var value=1;callable.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "optional-exact-access", pass: "constantPropagate", source: 'const callable=function(){};var value=1;callable.constructor?.("value=2")();globalThis.answer=value;', answer: 2},
      {id: "new-exact-access", pass: "constantPropagate", source: 'const callable=function(){};var value=1;new (callable.constructor("value=2"))();globalThis.answer=value;', answer: 2},
      {id: "stored-exact-access", pass: "constantPropagate", source: 'const callable=function(){};const Constructor=callable.constructor;var value=1;Constructor("value=2")();globalThis.answer=value;', answer: 2},
    ]);
  });

  it("T206 P-R12-03 preserves intrinsic eval through array and object patterns", () => {
    executeRevision12Cases("T206-P-R12-03", [
      {id: "array-constant-propagate", pass: "constantPropagate", source: 'function probe(){const [eval]=[globalThis.eval];var value=1;eval("value=42");globalThis.answer=value;}probe();', answer: 42},
      {id: "array-ast-rename", pass: "astRename", source: 'function probe(){const [eval]=[globalThis.eval];var _0xv=1;eval("_0xv=42");globalThis.answer=_0xv;}probe();', answer: 42},
      {id: "array-dead-code-eliminate", pass: "deadCodeEliminate", source: 'function probe(){const [eval]=[globalThis.eval];var hidden=42;eval("globalThis.answer=hidden");}probe();', answer: 42},
      {id: "object-constant-propagate", pass: "constantPropagate", source: 'function probe(){const {intrinsic:eval}={intrinsic:globalThis.eval};var value=1;eval("value=42");globalThis.answer=value;}probe();', answer: 42},
      {id: "object-ast-rename", pass: "astRename", source: 'function probe(){const {intrinsic:eval}={intrinsic:globalThis.eval};var _0xv=1;eval("_0xv=42");globalThis.answer=_0xv;}probe();', answer: 42},
      {id: "object-dead-code-eliminate", pass: "deadCodeEliminate", source: 'function probe(){const {intrinsic:eval}={intrinsic:globalThis.eval};var hidden=42;eval("globalThis.answer=hidden");}probe();', answer: 42},
    ]);
  });

  it("T207 P-R12-03 preserves ordinary destructured eval controls", () => {
    executeRevision12Cases("T207-P-R12-03-control", [
      {id: "array-ordinary-function", pass: "constantPropagate", source: 'function probe(){const [eval]=[function(code){return code;}];var value=1;eval("value=42");globalThis.answer=value;}probe();', answer: 1},
      {id: "object-ordinary-function", pass: "constantPropagate", source: 'function probe(){const {ordinary:eval}={ordinary:function(code){return code;}};var value=1;eval("value=42");globalThis.answer=value;}probe();', answer: 1},
    ]);
  });

  it("T210 P-R12-04 retains bounded receiver-less sloppy-this roots", () => {
    executeRevision12Cases("T210-P-R12-04", [
      {id: "direct-sloppy-iife", pass: "constantPropagate", source: 'var value=1;(function(){this.value=2;})();globalThis.answer=value;', answer: 2},
      {id: "named-sloppy-bare-call", pass: "constantPropagate", source: 'var value=1;function set(){this.value=2;}set();globalThis.answer=value;', answer: 2},
      {id: "returned-sloppy-this", pass: "constantPropagate", source: 'var value=1;(function(){return this;})().value=2;globalThis.answer=value;', answer: 2},
      {id: "sloppy-this-eval", pass: "constantPropagate", source: 'var value=1;(function(){this.eval("value=2");})();globalThis.answer=value;', answer: 2},
    ]);
  });

  it("T211 P-R12-04 preserves strict, module, member, class, and constructor controls", () => {
    const scriptRows = [
      {id: "strict-function", pass: "constantPropagate", source: 'var value=1;(function(){"use strict";if(this) this.value=2;})();globalThis.answer=value;', answer: 1},
      {id: "object-method", pass: "constantPropagate", source: 'var value=1;const object={set(){this.value=2;}};object.set();globalThis.answer=value;', answer: 1},
      {id: "class-method", pass: "constantPropagate", source: 'var value=1;class C{set(){this.value=2;}}new C().set();globalThis.answer=value;', answer: 1},
      {id: "constructor-call", pass: "constantPropagate", source: 'var value=1;new (function(){this.value=2;})();globalThis.answer=value;', answer: 1},
    ];
    const scriptResults = scriptRows.map(row => {
      const before = observe(row.source);
      const output = runPass(row.pass, row.source);
      return {...row, before, code: output.code, after: observe(output.code)};
    });
    const moduleSource = 'var value=1;(function(){globalThis.answer=this===undefined?value:9;})();export{};';
    const moduleOutput = runPass("constantPropagate", moduleSource).code;
    const executeModule = (source: string): any => {
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source + ';process.stdout.write(JSON.stringify(globalThis.answer));'], {cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000});
      return {error: result.error?.message, signal: result.signal, status: result.status, stdout: result.stdout, stderr: result.stderr};
    };
    const moduleBefore = executeModule(moduleSource);
    const moduleAfter = executeModule(moduleOutput);
    record("T211-P-R12-04-control", {scriptResults, module: {source: moduleSource, code: moduleOutput, before: moduleBefore, after: moduleAfter}});
    expect(scriptResults.map(row => ({id: row.id, completion: row.before.completion.kind, answer: row.before.globals.answer}))).toEqual(
      scriptResults.map(row => ({id: row.id, completion: "normal", answer: encode(row.answer)})),
    );
    expect(scriptResults.map(row => ({id: row.id, outcome: row.after}))).toEqual(scriptResults.map(row => ({id: row.id, outcome: row.before})));
    expect(moduleBefore).toEqual({error: undefined, signal: null, status: 0, stdout: "1", stderr: ""});
    expect(moduleAfter).toEqual(moduleBefore);
  });

  it("T214 P-R12-05 retains a constructor key exposed within constant propagation", () => {
    executeRevision12Cases("T214-P-R12-05", [
      {id: "same-pass-computed-constructor", pass: "constantPropagate", source: 'const callable=function(){};const key="constructor";var value=1;callable[key]("value=2")();globalThis.answer=value;', answer: 2},
    ]);
  });

  it("T215 P-R12-05 composes control-flow unflattening, DCE, and propagation on one AST", () => {
    const source = 'var value=1;var _0xo="0|1".split("|"),_0xi=0;while(!![]){switch(_0xo[_0xi++]){case"1":var globalThis={};continue;case"0":globalThis.value=2;continue;}break;}answer=value;';
    const before = observe(source);
    const ast = parser.parse(source);
    controlFlowUnflattenPassR12.run(ast, source);
    passes.deadCodeEliminate.run(ast, source);
    passes.constantPropagate.run(ast, source);
    const code = parser.generate(ast);
    const after = observe(code);
    record("T215-P-R12-05", {source, code, before, after});
    expect(before.completion.kind).toBe("normal");
    expect(before.globals.answer).toEqual(encode(2));
    expect(after).toEqual(before);
  });

  it("T216 P-R12-05 preserves the equivalent current-tree-order control", () => {
    executeRevision12Cases("T216-P-R12-05-control", [
      {id: "current-tree-order", pass: "constantPropagate", source: 'var value=1;globalThis.value=2;var globalThis={};answer=value;', answer: 2},
    ]);
  });

  it("T219 P-R12-06 preserves cyclic and joining eval-origin unions", () => {
    executeRevision12Cases("T219-P-R12-06-control", [
      {id: "cyclic-joining-eval-origin", pass: "constantPropagate", source: 'let first=eval;let second=first;let joined=function(code){return code;};joined=second;first=joined;second=first;var value=1;second("value=2");globalThis.answer=value;', answer: 2},
    ]);
  });

  it("T220 P-R12-06 completes the deterministic n24 alias DAG through the installed default CLI", () => {
    const source = ["var v0=0;", "var v1=v0;"].concat(Array.from({length: 23}, (_unused, index) => {
      const current = index + 2;
      return "var v" + current + "=v" + (current - 1) + ";v" + current + "=v" + (current - 2) + ";";
    }), ["globalThis.answer=typeof v24;"]).join("\n") + "\n";
    const directory = mkdtempSyncR12(join(tmpdirR12(), "cf07-t220-"));
    const input = join(directory, "input.js");
    const output = join(directory, "output.js");
    try {
      writeFileSyncR12(input, source);
      const before = observe(source);
      const started = Date.now();
      const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", input, output], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      });
      const elapsedMs = Date.now() - started;
      const code = existsSyncR12(output) ? readFileSyncR12(output, "utf8") : null;
      const after = code === null ? null : observe(code);
      const evidence = {
        source,
        source_sha256: hash(source),
        child_deadline_ms: 5000,
        elapsed_ms: elapsedMs,
        result: {error: result.error?.message, exit: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr},
        output_sha256: code === null ? null : hash(code),
        before,
        after,
      };
      record("T220-P-R12-06", evidence);
      expect(before.completion.kind).toBe("normal");
      expect(before.globals.answer).toEqual(encode("number"));
      expect(result.error, "child deadline or spawn error").toBeUndefined();
      expect(result.signal, "child signal").toBe(null);
      expect(result.status, "child exit").toBe(0);
      expect(code, "installed CLI output").not.toBeNull();
      expect(after, "parsed output runtime observation").toEqual(before);
    } finally {
      rmSyncR12(directory, {recursive: true, force: true});
    }
  }, 15000);

  it("T221 P-R12-07 declines ineffective script-global special-name initializers", () => {
    executeRevision12Cases("T221-P-R12-07", [
      {id: "script-global-undefined", pass: "constantPropagate", source: 'var undefined=7;globalThis.answer=undefined;', answer: undefined},
      {id: "script-global-NaN", pass: "constantPropagate", source: 'var NaN=1;globalThis.answer=NaN;', answer: NaN},
      {id: "script-global-Infinity", pass: "constantPropagate", source: 'var Infinity=1;globalThis.answer=Infinity;', answer: Infinity},
    ]);
  });

  it("T222 P-R12-07 preserves local and ordinary-name propagation controls", () => {
    executeRevision12Cases("T222-P-R12-07-control", [
      {id: "function-local-undefined", pass: "constantPropagate", source: 'function probe(){var undefined=7;globalThis.answer=undefined;}probe();', answer: 7},
      {id: "ordinary-script-global", pass: "constantPropagate", source: 'var ordinary=7;globalThis.answer=ordinary;', answer: 7},
    ]);
  });
});

type Revision14Case = {id: string; source: string; answer: unknown; post?: "numeric"};
function collectRevision14Cases(name: string, rows: Revision14Case[]): any[] {
  const results = rows.map(row => {
    const before = observe(row.source);
    const output = runPass("constantPropagate", row.source);
    const answer = nodes(output.ast, "AssignmentExpression").find((node: any) => node.left.name === "answer" || node.left.property?.name === "answer");
    return {...row, before, code: output.code, after: observe(output.code), postcondition: row.post === "numeric" ? answer?.right.type === "NumericLiteral" : true};
  });
  record(name, results);
  return results;
}

function revision14Actual(results: any[]): any[] {
  return results.map(row => ({id: row.id, sourceCompletion: row.before.completion.kind, sourceAnswer: row.before.globals.answer, transformed: row.after, postcondition: row.postcondition}));
}

function revision14Expected(results: any[]): any[] {
  return results.map(row => ({id: row.id, sourceCompletion: "normal", sourceAnswer: encode(row.answer), transformed: row.before, postcondition: true}));
}

function collectRevision14Module(name: string, source: string): any {
  const code = runPass("constantPropagate", source).code;
  const execute = (text: string): any => {
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", text], {cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000});
    return {error: result.error?.message, signal: result.signal, status: result.status, stdout: result.stdout, stderr: result.stderr};
  };
  const result = {name, source, code, before: execute(source), after: execute(code)};
  record(name, result);
  return result;
}

describe("runtime name resolution revision 14 corrections", () => {
  it("T225 P-R14-01 declines ineffective script-global special-name writes in every propagation phase", () => {
    const results = collectRevision14Cases("T225-P-R14-01", [
      {id: "script-global-undefined-cross-branch-typeof", source: 'var undefined;var c=[1].length>0;if(c){undefined=1;}else{undefined=2;}globalThis.answer=typeof undefined;', answer: "undefined"},
      {id: "script-global-NaN-cross-branch-typeof", source: 'var NaN;var c=[1].length>0;if(c){NaN="x";}else{NaN="y";}globalThis.answer=typeof NaN;', answer: "number"},
      {id: "script-global-Infinity-cross-branch-typeof", source: 'var Infinity;var c=[1].length>0;if(c){Infinity=true;}else{Infinity=false;}globalThis.answer=typeof Infinity;', answer: "number"},
      {id: "function-local-undefined-write", source: 'function probe(){var undefined;var c=[1].length>0;if(c){undefined=1;}else{undefined=2;}globalThis.answer=typeof undefined;}probe();', answer: "number"},
      {id: "function-local-NaN-write", source: 'function probe(){var NaN;var c=[1].length>0;if(c){NaN="x";}else{NaN="y";}globalThis.answer=typeof NaN;}probe();', answer: "string"},
      {id: "function-local-Infinity-write", source: 'function probe(){var Infinity;var c=[1].length>0;if(c){Infinity=true;}else{Infinity=false;}globalThis.answer=typeof Infinity;}probe();', answer: "boolean"},
      {id: "ordinary-script-global-cross-branch", source: 'var ordinary;var c=[1].length>0;if(c){ordinary=1;}else{ordinary=2;}globalThis.answer=typeof ordinary;', answer: "number"},
    ]);
    const moduleControl = collectRevision14Module("T225-P-R14-01-module-control", 'var undefined;var c=[1].length>0;if(c){undefined=1;}else{undefined=2;}console.log(typeof undefined);export{};');
    expect({rows: revision14Actual(results), module: moduleControl.after}).toEqual({rows: revision14Expected(results), module: moduleControl.before});
  });

  it("T228 P-R14-02 restricts safe own-constructor suppression to direct fresh-local state", () => {
    const results = collectRevision14Cases("T228-P-R14-02", [
      {id: "globalThis-root-write", source: 'var hidden=1;var x={constructor:{}};globalThis.x=function(){};x.constructor("hidden=2")();globalThis.answer=hidden;', answer: 2},
      {id: "top-level-this-root-write", source: 'var hidden=1;var x={constructor:{}};this.x=function(){};x.constructor("hidden=2")();globalThis.answer=hidden;', answer: 2},
      {id: "Annex-B-linked-root-write", source: 'var hidden=1;var x={constructor:{}};{function x(){}}x.constructor("hidden=2")();globalThis.answer=hidden;', answer: 2},
      {id: "arrow-expression-body-access", source: 'const f=function(){};f.constructor=function(){return function(){}};const g=()=>f.constructor("value=2")();delete f.constructor;var value=1;g();globalThis.answer=value;', answer: 2},
      {id: "class-field-initializer-access", source: 'const f=function(){};f.constructor=function(){return function(){}};class C{x=f.constructor("value=2")();}delete f.constructor;var value=1;new C();globalThis.answer=value;', answer: 2},
      {id: "deferred-arrow-access", source: 'const f=function(){};var value=1;f.constructor=function(){return function(){}};const run=()=>f.constructor("value=2")();delete f.constructor;run();globalThis.answer=value;', answer: 2},
      {id: "frozen-call-result-receiver-C20", source: 'const f=Object.freeze(function(){});var value=1;f.constructor=function(){return function(){}};f.constructor("value=2")();globalThis.answer=value;', answer: 2},
      {id: "direct-fresh-function-safe-own-control", source: 'function probe(){const f=function(){};f.constructor=function(){return function(){}};var value=1;f.constructor("value=2")();globalThis.answer=value;}probe();', answer: 1, post: "numeric"},
      {id: "direct-fresh-object-reassignment-control", source: 'function probe(){let f=function(){};f={constructor:function(){return function(){}}};var value=1;f.constructor("value=2")();globalThis.answer=value;}probe();', answer: 1, post: "numeric"},
      {id: "immediate-safe-object-literal-control", source: 'var value=1;({constructor:function(){return function(){}}}).constructor("value=2")();globalThis.answer=value;', answer: 1, post: "numeric"},
    ]);
    expect(revision14Actual(results)).toEqual(revision14Expected(results));
  });

  it("T231 P-R14-03 retains constructor provenance across Phase-1 computed-key substitution", () => {
    const results = collectRevision14Cases("T231-P-R14-03", [
      {id: "Object-computed-key-substitution", source: 'var hidden=1;var k="constructor";Object[k]("hidden=2")();globalThis.answer=hidden;', answer: 2},
      {id: "array-constructor-chain-key-substitution", source: 'var hidden=1;var k="constructor";[][k][k]("hidden=2")();globalThis.answer=hidden;', answer: 2},
      {id: "known-exact-non-constructor-key-control", source: 'var hidden=1;var k="prototype";Object[k];globalThis.answer=hidden;', answer: 1},
      {id: "ordinary-computed-data-access-control", source: 'const ordinary={value:2};var k="value";globalThis.answer=ordinary[k];', answer: 2},
    ]);
    expect(revision14Actual(results)).toEqual(revision14Expected(results));
  });

  it("T234 P-R14-04 selects destructured eval sources by literal evaluation semantics", () => {
    const results = collectRevision14Cases("T234-P-R14-04", [
      {id: "object-later-spread", source: '(function(){var hidden=1;var src={eval:globalThis.eval};var {eval}={eval:function(s){return s;},...src};eval("hidden=42");globalThis.answer=hidden;})();', answer: 42},
      {id: "object-later-getter", source: '(function(){var hidden=1;var {eval}={eval:function(s){return s;},get eval(){return globalThis.eval;}};eval("hidden=42");globalThis.answer=hidden;})();', answer: 42},
      {id: "object-later-unknown-computed-eval-key", source: '(function(){var hidden=1;var key="eval";var {eval}={eval:function(s){return s;},[key]:globalThis.eval};eval("hidden=42");globalThis.answer=hidden;})();', answer: 42},
      {id: "array-earlier-spread", source: '(function(){var hidden=1;var [x,eval]=[...[0,globalThis.eval],function(s){return s;}];eval("hidden=42");globalThis.answer=hidden;})();', answer: 42},
      {id: "object-earlier-spread-final-exact-ordinary-control", source: '(function(){var hidden=1;var src={eval:globalThis.eval};var {eval}={...src,eval:function(s){return s;}};eval("hidden=42");globalThis.answer=hidden;})();', answer: 1},
      {id: "array-spread-after-selected-index-control", source: '(function(){var hidden=1;var [eval]=[function(s){return s;},...[globalThis.eval]];eval("hidden=42");globalThis.answer=hidden;})();', answer: 1},
    ]);
    expect(revision14Actual(results)).toEqual(revision14Expected(results));
  });

  it("T237 P-R14-05 retains receiver-less sloppy-this roots across exact invocation forms", () => {
    const results = collectRevision14Cases("T237-P-R14-05", [
      {id: "named-sloppy-optional-call", source: 'var hidden=1;function f(){this.hidden=2;}f?.();globalThis.answer=hidden;', answer: 2},
      {id: "named-sloppy-tagged-template", source: 'var hidden=1;function f(){this.hidden=2;}f``;globalThis.answer=hidden;', answer: 2},
      {id: "named-sloppy-sequence-callee", source: 'var hidden=1;function f(){this.hidden=2;}(0,f)();globalThis.answer=hidden;', answer: 2},
      {id: "strict-optional-call-control", source: 'var hidden=1;function f(){"use strict";if(this)this.hidden=2;}f?.();globalThis.answer=hidden;', answer: 1},
      {id: "optional-member-call-control", source: 'var hidden=1;const object={f:function(){this.hidden=2;}};object.f?.();globalThis.answer=hidden;', answer: 1},
      {id: "tagged-member-call-control", source: 'var hidden=1;const object={f:function(){this.hidden=2;}};object.f``;globalThis.answer=hidden;', answer: 1},
      {id: "constructor-call-control", source: 'var hidden=1;function f(){this.hidden=2;}new f();globalThis.answer=hidden;', answer: 1},
    ]);
    const moduleControl = collectRevision14Module("T237-P-R14-05-module-control", 'var hidden=1;function f(){if(this)this.hidden=2;}f?.();console.log(hidden);export{};');
    expect({rows: revision14Actual(results), module: moduleControl.after}).toEqual({rows: revision14Expected(results), module: moduleControl.before});
  });
});


describe("runtime name resolution constructor access ordering", () => {
  it("T240 C15-01 retains constructor hazards for unordered receiver references", () => {
    const results = collectRevision14Cases("T240-C15-01-runtime", [
      {
            "id": "same-expression-receiver-pass",
            "source": "var hidden=1;let o=function(){};o.constructor=function(){return function(){}};function strip(x){delete x.constructor;}strip(o),o.constructor(\"hidden=2\")();globalThis.answer=hidden;",
            "answer": 2
      },
      {
            "id": "compound-statement-containment",
            "source": "var hidden=1;let o=function(){};o.constructor=function(){return function(){}};function strip(x){delete x.constructor;}switch(0){case 0:strip(o);o.constructor(\"hidden=2\")();}globalThis.answer=hidden;",
            "answer": 2
      },
      {
            "id": "separate-earlier-statement-pass",
            "source": "var hidden=1;let o=function(){};o.constructor=function(){return function(){}};function strip(x){delete x.constructor;}strip(o);o.constructor(\"hidden=2\")();globalThis.answer=hidden;",
            "answer": 2
      },
      {
            "id": "direct-fresh-local-safe-own",
            "source": "function probe(){const f=function(){};f.constructor=function(){return function(){}};var value=1;f.constructor(\"value=2\")();globalThis.answer=value;}probe();",
            "answer": 1,
            "post": "numeric"
      }
]);
    const observations = results.map(row => ({
      id: row.id,
      before: row.before,
      after: row.after,
      sourceWarnings: parser.parseWithDiagnostics(row.source).warnings,
      transformedWarnings: parser.parseWithDiagnostics(row.code).warnings,
      postcondition: row.postcondition,
    }));
    const expected = results.map(row => {
      const outcome = {completion: {kind: "normal"}, globals: {answer: encode(row.answer), side: {type: "absent"}, events: encode([])}, stdout: "", stderr: ""};
      return {id: row.id, before: outcome, after: outcome, sourceWarnings: [], transformedWarnings: [], postcondition: true};
    });
    record("T240-C15-01-complete", {observations, expected});
    expect(observations).toEqual(expected);
  });
});


describe("runtime name resolution receiver declaration identity", () => {
  it("T243 preserves activation ownership of constructor receivers", () => {
    const results = collectRevision14Cases("T243-runtime", [
      {id: "X1-nested-later-delete-global-let-receiver", source: "var hidden=1;let o;function g(n){o=function(){};o.constructor=function(){return function(){}};if(n)g(0);o.constructor(\"hidden=2\")();delete o.constructor;}g(1);globalThis.answer=hidden;", answer: 2},
      {id: "X2-nested-later-pass-outer-fn-var-receiver", source: "var hidden=1;function strip(x){delete x.constructor;}function outer(){var o;function g(n){o=function(){};o.constructor=function(){return function(){}};if(n)g(0);o.constructor(\"hidden=2\")();strip(o);}g(1);}outer();globalThis.answer=hidden;", answer: 2},
      {id: "X3-nested-later-delete-global-lexical-target", source: "let hidden=1;let o;function g(n){o=function(){};o.constructor=function(){return function(){}};if(n)g(0);o.constructor(\"hidden=2\")();delete o.constructor;}g(1);globalThis.answer=hidden;", answer: 2},
      {id: "XC-nested-local-receiver-control", source: "var hidden=1;function g(n){var o;o=function(){};o.constructor=function(){return function(){}};if(n)g(0);o.constructor(\"hidden=2\")();delete o.constructor;}g(1);globalThis.answer=hidden;", answer: 1, post: "numeric"},
      {id: "P1-direct-fresh-local-program", source: "let f=function(){};f.constructor=function(){return function(){}};var value=1;f.constructor(\"value=2\")();globalThis.answer=value;", answer: 1, post: "numeric"},
      {id: "P2-direct-fresh-local-function", source: "function probe(){let f=function(){};f.constructor=function(){return function(){}};var value=1;f.constructor(\"value=2\")();globalThis.answer=value;}probe();", answer: 1, post: "numeric"},
    ]);
    const observations = results.map(row => ({
      id: row.id, before: row.before, after: row.after, postcondition: row.postcondition,
      sourceWarnings: parser.parseWithDiagnostics(row.source).warnings,
      transformedWarnings: parser.parseWithDiagnostics(row.code).warnings,
    }));
    const expected = results.map(row => {
      const outcome = {completion: {kind: "normal"}, globals: {answer: encode(row.answer), side: {type: "absent"}, events: encode([])}, stdout: "", stderr: ""};
      return {id: row.id, before: outcome, after: outcome, postcondition: true, sourceWarnings: [], transformedWarnings: []};
    });
    record("T243-complete", {observations, expected});
    expect(observations).toEqual(expected);
  });
  it("T248 preserves the value selected by receiver declarations", () => {
    const results = collectRevision14Cases("T248-runtime", [
      {id: "D1-pattern-init-own-safe-literal-var-target", source: "var hidden=1;let {o}={o:function(){},constructor:function(){return function(){}}};o.constructor(\"hidden=2\")();globalThis.answer=hidden;", answer: 2},
      {id: "D2-pattern-default-own-safe-literal-let-target", source: "let hidden=1;let {o=function(){}}={constructor:function(){return function(){}}};o.constructor(\"hidden=2\")();globalThis.answer=hidden;", answer: 2},
      {id: "D3-pattern-in-function-var-target", source: "var hidden=1;function probe(){const {o}={o:function(){},constructor:function(){return function(){}}};o.constructor(\"hidden=2\")();}probe();globalThis.answer=hidden;", answer: 2},
      {id: "DC-plain-own-safe-literal-control", source: "var hidden=1;let o={constructor:function(){return function(){}}};o.constructor(\"hidden=2\")();globalThis.answer=hidden;", answer: 1, post: "numeric"},
      {id: "E05-direct-literal", source: "var hidden=1;({constructor:function(){return function(){}}}).constructor(\"hidden=2\")();globalThis.answer=hidden;", answer: 1, post: "numeric"},
    ]);
    const observations = results.map(row => ({
      id: row.id, before: row.before, after: row.after, postcondition: row.postcondition,
      sourceWarnings: parser.parseWithDiagnostics(row.source).warnings,
      transformedWarnings: parser.parseWithDiagnostics(row.code).warnings,
    }));
    const expected = results.map(row => {
      const outcome = {completion: {kind: "normal"}, globals: {answer: encode(row.answer), side: {type: "absent"}, events: encode([])}, stdout: "", stderr: ""};
      return {id: row.id, before: outcome, after: outcome, postcondition: true, sourceWarnings: [], transformedWarnings: []};
    });
    record("T248-complete", {observations, expected});
    expect(observations).toEqual(expected);
  });
});

describe("runtime name resolution initialization activation", () => {
  it("T253 P-R18-01 preserves intrinsic global values before cross-activation initialization", () => {
    executeRevision12Cases("T253-P-R18-01", [
      {"id":"local-eval-control","pass":"constantPropagate","source":"var value=1;var eval=function(){};eval(\"value=2\");globalThis.answer=value;","answer":1},
      {"id":"local-Function-control","pass":"constantPropagate","source":"var value=1;var Function=function(){return function(){}};Function(\"value=2\")();globalThis.answer=value;","answer":1},
      {"id":"local-root-control","pass":"constantPropagate","source":"var value=1;var globalThis={};globalThis.value=2;this.answer=value;","answer":1},
      {"id":"eval-default-before-init","pass":"constantPropagate","source":"var value=1;h();var eval=function(){};function h(a=eval(\"value=2\")){}globalThis.answer=value;","answer":2},
      {"id":"Function-default-before-init","pass":"constantPropagate","source":"var value=1;h();var Function=function(){return function(){}};function h(a=Function(\"value=2\")()){}globalThis.answer=value;","answer":2},
      {"id":"root-default-before-init","pass":"constantPropagate","source":"var value=1;h();var globalThis={};function h(a=globalThis.value=2){}this.answer=value;","answer":2},
    ]);
  });
});

const t254Cases = [
  {
    case_id: "CI-USING",
    source: "{using o={[Symbol.dispose](){}};o.constructor=function(){return function(){}};var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
    source_sha256: "ae4e14977750878b4de5635ddf6542c8b09a3dc54cd62eb8ca7cd377e8dc8c40",
    syntax_form: "using_script",
    extension: ".cjs",
    structural_expectations: {
      declaration: {parent: "VariableDeclaration", kind: "using", bindingKind: "const", id: "Identifier", owner: "Program"},
      successor_rhs: {type: "Identifier", name: "value", value: null},
    },
    companion_id: "CI-COMP-PROGRAM",
    companion_source: "function strip(x){};{const o={};o.constructor=function(){return function(){}};strip(o);var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
    companion_sha256: "3acddc770109e500c345ca91ce6b9a820c1b3716302f1124c6da38a84a07682b",
    direct_contract_sha256: "afd89f29771d18085a415131df55235908cfe71cbff49a158e610f1489015da2",
    source_and_candidate_oracle: {
      "completion": {
        "kind": "normal",
        "boundary": "synchronous classic-script evaluation and synchronous resource disposal"
      },
      "selected_globals": {
        "answer": {
          "presence": "present",
          "type": "number",
          "value": 1
        },
        "side": {
          "presence": "absent"
        }
      },
      "stdout": {
        "encoding": "utf8",
        "exact": ""
      },
      "stderr": {
        "encoding": "utf8",
        "exact": ""
      },
      "async_failure": {
        "expected": "none"
      }
    },
    execution_envelope: {
      "mechanism": "isolated_node_classic_script",
      "materialization": "Exact source or generated Candidate bytes are loaded as one .cjs classic script in a fresh child process and realm.",
      "observation_point": "Immediately after synchronous script evaluation and synchronous resource disposal return normally.",
      "settlement_policy": "No Promise or microtask settlement is permitted or needed; a pending async resource is an envelope violation.",
      "timeout_milliseconds": 5000,
      "cleanup": "Terminate the child process group and discard its realm, capture channel, and per-run temporary directory; cleanup failure blocks DIRECT."
    },
    candidate_equality_rule: "Candidate must complete in the same envelope and its normalized completion, selected globals, stdout, stderr, and async-failure observation must deep-equal both the source observation and this row's oracle.",
    capability_binding: {
      "probe_id": "C-01-HOST-CHECK",
      "fixture_sha256": "ae4e14977750878b4de5635ddf6542c8b09a3dc54cd62eb8ca7cd377e8dc8c40",
      "materialized_path": "<job-artifact-dir>/fixtures/CI-USING.ae4e14977750878b4de5635ddf6542c8b09a3dc54cd62eb8ca7cd377e8dc8c40.cjs",
      "argv": [
        "node",
        "--check",
        "<job-artifact-dir>/fixtures/CI-USING.ae4e14977750878b4de5635ddf6542c8b09a3dc54cd62eb8ca7cd377e8dc8c40.cjs"
      ],
      "decision": "Exit status 0 with empty stderr means DIRECT_REQUIRED. Exit status 1 with a stderr line that begins with 'SyntaxError: ' means DIRECT_UNSUPPORTED. Every other result, including a signal, a timeout or exit 1 without such a line, is BLOCKED."
    },
    companion_contract_sha256: "1660bb99439eda36904947fc6b90ddc389adaa471bd5ed860c62e4ee0bf31a4f",
  },
  {
    case_id: "CI-USING-POISONED",
    source: "function strip(x){}{using o={[Symbol.dispose](){}};o.constructor=function(){return function(){}};strip(o);var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
    source_sha256: "93ce98b60eb33beff4cd76af35d200952a40c9658397fc7e60875372aafe7f58",
    syntax_form: "using_script",
    extension: ".cjs",
    structural_expectations: {
      declaration: {parent: "VariableDeclaration", kind: "using", bindingKind: "const", id: "Identifier", owner: "Program"},
      successor_rhs: {type: "Identifier", name: "value", value: null},
    },
    companion_id: "CI-COMP-PROGRAM",
    companion_source: "function strip(x){};{const o={};o.constructor=function(){return function(){}};strip(o);var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
    companion_sha256: "3acddc770109e500c345ca91ce6b9a820c1b3716302f1124c6da38a84a07682b",
    direct_contract_sha256: "a3fdf4c06ec301a891cad5ad72af8d93f90cee387a23694b64cac57afc3fb034",
    source_and_candidate_oracle: {
      "completion": {
        "kind": "normal",
        "boundary": "synchronous classic-script evaluation and synchronous resource disposal"
      },
      "selected_globals": {
        "answer": {
          "presence": "present",
          "type": "number",
          "value": 1
        },
        "side": {
          "presence": "absent"
        }
      },
      "stdout": {
        "encoding": "utf8",
        "exact": ""
      },
      "stderr": {
        "encoding": "utf8",
        "exact": ""
      },
      "async_failure": {
        "expected": "none"
      }
    },
    execution_envelope: {
      "mechanism": "isolated_node_classic_script",
      "materialization": "Exact source or generated Candidate bytes are loaded as one .cjs classic script in a fresh child process and realm.",
      "observation_point": "Immediately after synchronous script evaluation and synchronous resource disposal return normally.",
      "settlement_policy": "No Promise or microtask settlement is permitted or needed; a pending async resource is an envelope violation.",
      "timeout_milliseconds": 5000,
      "cleanup": "Terminate the child process group and discard its realm, capture channel, and per-run temporary directory; cleanup failure blocks DIRECT."
    },
    candidate_equality_rule: "Candidate must complete in the same envelope and its normalized completion, selected globals, stdout, stderr, and async-failure observation must deep-equal both the source observation and this row's oracle.",
    capability_binding: {
      "probe_id": "C-01-HOST-CHECK",
      "fixture_sha256": "93ce98b60eb33beff4cd76af35d200952a40c9658397fc7e60875372aafe7f58",
      "materialized_path": "<job-artifact-dir>/fixtures/CI-USING-POISONED.93ce98b60eb33beff4cd76af35d200952a40c9658397fc7e60875372aafe7f58.cjs",
      "argv": [
        "node",
        "--check",
        "<job-artifact-dir>/fixtures/CI-USING-POISONED.93ce98b60eb33beff4cd76af35d200952a40c9658397fc7e60875372aafe7f58.cjs"
      ],
      "decision": "Exit status 0 with empty stderr means DIRECT_REQUIRED. Exit status 1 with a stderr line that begins with 'SyntaxError: ' means DIRECT_UNSUPPORTED. Every other result, including a signal, a timeout or exit 1 without such a line, is BLOCKED."
    },
    companion_contract_sha256: "1660bb99439eda36904947fc6b90ddc389adaa471bd5ed860c62e4ee0bf31a4f",
  },
  {
    case_id: "CI-AWAIT-USING-ASYNC",
    source: "var value=1;async function run(){await using o={[Symbol.asyncDispose](){}};o.constructor=function(){return function(){}};o.constructor(\"value=2\")();}run();globalThis.answer=value;",
    source_sha256: "d42ad0cfdd9b5d1e9526c442d9f9b02e0797e191db30485869d15e7f6cd9a9e3",
    syntax_form: "await_using_script",
    extension: ".cjs",
    structural_expectations: {
      declaration: {parent: "VariableDeclaration", kind: "await using", bindingKind: "const", id: "Identifier", owner: "FunctionDeclaration"},
      successor_rhs: {type: "Identifier", name: "value", value: null},
    },
    companion_id: "CI-COMP-FUNCTION",
    companion_source: "function strip(x){};var value=1;function run(){const o={};o.constructor=function(){return function(){}};strip(o);o.constructor(\"value=2\")();}run();globalThis.answer=value;",
    companion_sha256: "8bfb799a5e52dc27a2ffc2b705f9f3d7afbe5f2ff395003226f0a976a3651828",
    direct_contract_sha256: "00a8d13184bc3d41bedff646780cc3a0c39770f249991013bceef9bb0ca72aed",
    source_and_candidate_oracle: {
      "completion": {
        "kind": "normal",
        "boundary": "classic-script evaluation plus fulfilled captured run Promise"
      },
      "selected_globals": {
        "answer": {
          "presence": "present",
          "type": "number",
          "value": 1
        },
        "side": {
          "presence": "absent"
        }
      },
      "stdout": {
        "encoding": "utf8",
        "exact": ""
      },
      "stderr": {
        "encoding": "utf8",
        "exact": ""
      },
      "async_failure": {
        "expected": "none"
      }
    },
    execution_envelope: {
      "mechanism": "isolated_node_classic_script_with_returned_promise_capture",
      "materialization": "Parse the exact hash-verified source or Candidate as a classic script and replace only the unique top-level `run()` ExpressionStatement with `globalThis.__cpci_direct_promise = run()`; any absent or non-unique match is BLOCKED. No other source bytes or AST nodes may change.",
      "observation_point": "After synchronous script evaluation, fulfillment of the captured returned Promise, and one additional microtask checkpoint; then read answer and side.",
      "settlement_policy": "Require `globalThis.__cpci_direct_promise` to be a Promise, await `Promise.resolve(globalThis.__cpci_direct_promise)`, then await one `queueMicrotask` checkpoint. Rejection, an unhandled rejection, a missing or non-Promise capture, or timeout is an async failure and fails DIRECT.",
      "timeout_milliseconds": 5000,
      "cleanup": "Remove capture globals and rejection handlers, terminate the child process group, and discard its realm, channels, and per-run temporary directory; cleanup failure blocks DIRECT."
    },
    candidate_equality_rule: "Candidate must use the identical capture adapter and envelope; its normalized completion, Promise settlement, selected globals, stdout, stderr, and async-failure observation must deep-equal both source and this row's oracle.",
    capability_binding: {
      "probe_id": "C-01-HOST-CHECK",
      "fixture_sha256": "d42ad0cfdd9b5d1e9526c442d9f9b02e0797e191db30485869d15e7f6cd9a9e3",
      "materialized_path": "<job-artifact-dir>/fixtures/CI-AWAIT-USING-ASYNC.d42ad0cfdd9b5d1e9526c442d9f9b02e0797e191db30485869d15e7f6cd9a9e3.cjs",
      "argv": [
        "node",
        "--check",
        "<job-artifact-dir>/fixtures/CI-AWAIT-USING-ASYNC.d42ad0cfdd9b5d1e9526c442d9f9b02e0797e191db30485869d15e7f6cd9a9e3.cjs"
      ],
      "decision": "Exit status 0 with empty stderr means DIRECT_REQUIRED. Exit status 1 with a stderr line that begins with 'SyntaxError: ' means DIRECT_UNSUPPORTED. Every other result, including a signal, a timeout or exit 1 without such a line, is BLOCKED."
    },
    companion_contract_sha256: "7056c9f24c136b1fc83ea909cb5f50b571e0c7305902c48d5bc2331424a349f4",
  },
  {
    case_id: "CI-AWAIT-USING-MODULE",
    source: "export {};{await using o={[Symbol.asyncDispose](){}};o.constructor=function(){return function(){}};var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
    source_sha256: "0f8fbfbec5377ed12a18249b730d5fdb58b30610233fbeca0a841fd5daae54c8",
    syntax_form: "await_using_module",
    extension: ".mjs",
    structural_expectations: {
      declaration: {parent: "VariableDeclaration", kind: "await using", bindingKind: "const", id: "Identifier", owner: "Program"},
      successor_rhs: {type: "NumericLiteral", name: null, value: 1},
    },
    companion_id: "CI-COMP-PROGRAM",
    companion_source: "function strip(x){};{const o={};o.constructor=function(){return function(){}};strip(o);var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
    companion_sha256: "3acddc770109e500c345ca91ce6b9a820c1b3716302f1124c6da38a84a07682b",
    direct_contract_sha256: "79967f3732b7c41f92c43c0602d1f388eeb0b271b8790846cb6aa0e95ce7e2cb",
    source_and_candidate_oracle: {
      "completion": {
        "kind": "normal",
        "boundary": "fulfilled ESM evaluation including top-level await and async resource disposal"
      },
      "selected_globals": {
        "answer": {
          "presence": "present",
          "type": "number",
          "value": 1
        },
        "side": {
          "presence": "absent"
        }
      },
      "stdout": {
        "encoding": "utf8",
        "exact": ""
      },
      "stderr": {
        "encoding": "utf8",
        "exact": ""
      },
      "async_failure": {
        "expected": "none"
      }
    },
    execution_envelope: {
      "mechanism": "isolated_node_esm_dynamic_import_with_top_level_await",
      "materialization": "Write the exact hash-verified source or generated Candidate bytes unchanged to a fresh .mjs file. A fixed .mjs observer imports that exact file by file URL and records observations through a dedicated evidence channel that is excluded from program stdout and stderr.",
      "observation_point": "After the dynamic-import Promise fulfills, including all top-level-await evaluation and async resource disposal, and after one additional microtask checkpoint; then read answer and side.",
      "settlement_policy": "Await `import(fixtureFileUrl)`, then await one `queueMicrotask` checkpoint. Module-evaluation rejection, unhandled rejection, unresolved top-level await, or timeout is an async failure and fails DIRECT.",
      "timeout_milliseconds": 5000,
      "cleanup": "Remove evidence channels, terminate the child process group, clear its global state, and remove wrapper, fixture, result, and per-run temporary files; cleanup failure blocks DIRECT."
    },
    candidate_equality_rule: "Candidate must use the identical ESM observer and envelope; its normalized module completion, selected globals, stdout, stderr, and async-failure observation must deep-equal both source and this row's oracle.",
    capability_binding: {
      "probe_id": "C-01-HOST-CHECK",
      "fixture_sha256": "0f8fbfbec5377ed12a18249b730d5fdb58b30610233fbeca0a841fd5daae54c8",
      "materialized_path": "<job-artifact-dir>/fixtures/CI-AWAIT-USING-MODULE.0f8fbfbec5377ed12a18249b730d5fdb58b30610233fbeca0a841fd5daae54c8.mjs",
      "argv": [
        "node",
        "--check",
        "<job-artifact-dir>/fixtures/CI-AWAIT-USING-MODULE.0f8fbfbec5377ed12a18249b730d5fdb58b30610233fbeca0a841fd5daae54c8.mjs"
      ],
      "decision": "Exit status 0 with empty stderr means DIRECT_REQUIRED. Exit status 1 with a stderr line that begins with 'SyntaxError: ' means DIRECT_UNSUPPORTED. Every other result, including a signal, a timeout or exit 1 without such a line, is BLOCKED."
    },
    companion_contract_sha256: "1660bb99439eda36904947fc6b90ddc389adaa471bd5ed860c62e4ee0bf31a4f",
  },
] as const;

describe("runtime name resolution declaration kind admission", () => {
  it("T254 E17-04 retains unsupported declaration kinds in own-constructor admission", () => {
    const cases = t254Cases;
    const semanticControls = [
      {
        id: "let",
        source: "{let o={};o.constructor=function(){return function(){}};var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
      },
      {
        id: "const",
        source: "{const o={};o.constructor=function(){return function(){}};var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
      },
      {
        id: "var-function",
        source: "var value=1;function run(){var o={};o.constructor=function(){return function(){}};o.constructor(\"value=2\")();}run();globalThis.answer=value;",
      },
      {
        id: "E05",
        source: "var value=1;({constructor:function(){return function(){}}}).constructor(\"value=2\")();globalThis.answer=value;",
      },
    ] as const;
    const assertionKinds = ["PARSE", "DECLARATION", "SUCCESSOR_RHS", "CAPABILITY", "DIRECT", "COMPANION"] as const;
    const jobManifestFields = ["case_id", "assertion_id", "evidence_mode", "fixture_sha256", "direct_contract_sha256", "node_version_exact", "capability_probe_id", "capability_result", "source_observation", "candidate_observation", "async_failure", "cleanup_status", "expected", "actual", "status", "non_execution_reason", "artifact_sha256"] as const;
    const directory = mkdtempSync(join(tmpdir(), "cpci-t254-"));
    const manifestPath = join(directory, "cases.json");
    const outputPath = join(directory, "assertions.jsonl");
    try {
      writeFileSync(manifestPath, JSON.stringify({schema_version: "1.0", cases, companions: [
        {
          "companion_id": "CI-COMP-PROGRAM",
          "source": "function strip(x){};{const o={};o.constructor=function(){return function(){}};strip(o);var value=1;o.constructor(\"value=2\")();globalThis.answer=value;}",
          "source_sha256": "3acddc770109e500c345ca91ce6b9a820c1b3716302f1124c6da38a84a07682b",
          "owner": "Program",
          "declaration_kind": "const",
          "expected_successor_rhs": "Identifier(value)",
          "source_and_candidate_oracle": {
            "completion": {
              "kind": "normal",
              "boundary": "synchronous classic-script evaluation"
            },
            "selected_globals": {
              "answer": {
                "presence": "present",
                "type": "number",
                "value": 1
              }
            },
            "stdout": {
              "encoding": "utf8",
              "exact": ""
            },
            "stderr": {
              "encoding": "utf8",
              "exact": ""
            },
            "async_failure": {
              "expected": "none"
            }
          },
          "execution_envelope": {
            "mechanism": "isolated_node_classic_script",
            "materialization": "Exact companion source or generated Candidate bytes are loaded as one .cjs classic script in a fresh child process and realm.",
            "observation_point": "Immediately after synchronous script evaluation returns normally.",
            "settlement_policy": "No Promise or microtask settlement is permitted or needed.",
            "timeout_milliseconds": 5000,
            "cleanup": "Terminate the child process group and discard its realm, capture channel and per-run temporary directory; cleanup failure blocks COMPANION."
          },
          "candidate_equality_rule": "Candidate must complete in the same envelope and its normalized completion, selected globals, stdout, stderr and async-failure observation must deep-equal both the source observation and this companion's oracle.",
          "companion_contract_sha256": "1660bb99439eda36904947fc6b90ddc389adaa471bd5ed860c62e4ee0bf31a4f"
        },
        {
          "companion_id": "CI-COMP-FUNCTION",
          "source": "function strip(x){};var value=1;function run(){const o={};o.constructor=function(){return function(){}};strip(o);o.constructor(\"value=2\")();}run();globalThis.answer=value;",
          "source_sha256": "8bfb799a5e52dc27a2ffc2b705f9f3d7afbe5f2ff395003226f0a976a3651828",
          "owner": "FunctionDeclaration",
          "declaration_kind": "const",
          "expected_successor_rhs": "Identifier(value)",
          "source_and_candidate_oracle": {
            "completion": {
              "kind": "normal",
              "boundary": "synchronous classic-script evaluation"
            },
            "selected_globals": {
              "answer": {
                "presence": "present",
                "type": "number",
                "value": 1
              }
            },
            "stdout": {
              "encoding": "utf8",
              "exact": ""
            },
            "stderr": {
              "encoding": "utf8",
              "exact": ""
            },
            "async_failure": {
              "expected": "none"
            }
          },
          "execution_envelope": {
            "mechanism": "isolated_node_classic_script",
            "materialization": "Exact companion source or generated Candidate bytes are loaded as one .cjs classic script in a fresh child process and realm.",
            "observation_point": "Immediately after synchronous script evaluation returns normally.",
            "settlement_policy": "No Promise or microtask settlement is permitted or needed.",
            "timeout_milliseconds": 5000,
            "cleanup": "Terminate the child process group and discard its realm, capture channel and per-run temporary directory; cleanup failure blocks COMPANION."
          },
          "candidate_equality_rule": "Candidate must complete in the same envelope and its normalized completion, selected globals, stdout, stderr and async-failure observation must deep-equal both the source observation and this companion's oracle.",
          "companion_contract_sha256": "7056c9f24c136b1fc83ea909cb5f50b571e0c7305902c48d5bc2331424a349f4"
        }
      ]}, null, 2) + "\n");
      const result = spawnSync(process.execPath, [
        "--import", "tsx",
        "scripts/verify/const-propagate-correctness-ci.mts",
        "ci-job",
        "--manifest", manifestPath,
        "--output", outputPath,
      ], {cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000});
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const rows = readFileSync(outputPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      const expectedIds = cases.flatMap(row => assertionKinds.map(kind => `${row.case_id}.${kind}`)).sort();
      expect(rows.map(row => row.assertion_id)).toEqual(expectedIds);
      expect(rows).toHaveLength(cases.length * assertionKinds.length);
      for (const row of rows) {
        const contract = cases.find(item => item.case_id === row.case_id);
        expect(contract, row.assertion_id).toBeDefined();
        for (const field of jobManifestFields) {
          expect(row, `${row.assertion_id}.${field}`).toHaveProperty(field);
        }
        expect(row.fixture_sha256, row.assertion_id).toBe(contract?.source_sha256);
        expect(row.direct_contract_sha256, row.assertion_id).toBe(contract?.direct_contract_sha256);
        expect(row.node_version_exact, row.assertion_id).toBe(process.version);
        expect(row.capability_probe_id, row.assertion_id).toBe("C-01-HOST-CHECK");
        expect(row.artifact_sha256, row.assertion_id).toMatch(/^[0-9a-f]{64}$/);
        if (row.assertion_id.endsWith(".DIRECT")) {
          expect(["PASS", "NOT_EXECUTED_CAPABILITY_FALSE"], row.assertion_id).toContain(row.status);
          expect(row.capability_result, row.assertion_id).toBe(row.status === "PASS" ? "DIRECT_REQUIRED" : "DIRECT_UNSUPPORTED");
          if (row.status === "NOT_EXECUTED_CAPABILITY_FALSE") {
            expect(row.non_execution_reason, row.assertion_id).toBe("FIXTURE_NODE_CHECK_SYNTAX_ERROR");
            expect(row.source_observation, row.assertion_id).toBeNull();
            expect(row.candidate_observation, row.assertion_id).toBeNull();
          } else {
            expect(row.source_observation?.completion, row.assertion_id).toEqual({kind: "normal"});
            expect(row.candidate_observation, row.assertion_id).toEqual(row.source_observation);
            expect(row.source_observation?.globals?.answer, row.assertion_id).toEqual({presence: "present", type: "number", value: 1});
            expect(row.async_failure, row.assertion_id).toBeNull();
            expect(row.cleanup_status, row.assertion_id).toBe("PASS");
          }
        } else {
          expect(row.status, row.assertion_id).toBe("PASS");
        }
      }

      const semanticResults = semanticControls.map(row => {
        const parsed = parser.parseWithDiagnostics(row.source);
        const output = passes.constantPropagate.run(parsed.ast, row.source);
        const code = parser.generate(output);
        const answers = nodes(output, "AssignmentExpression").filter((node: any) =>
          node.left.type === "MemberExpression"
          && !node.left.computed
          && node.left.object.name === "globalThis"
          && node.left.property.name === "answer",
        );
        return {
          id: row.id,
          rhs: answers.map((node: any) => ({ type: node.right.type, value: node.right.value ?? null })),
          before: observe(row.source),
          after: observe(code),
        };
      });
      const semanticExpected = semanticControls.map(row => ({
        id: row.id,
        rhs: [{ type: "NumericLiteral", value: 1 }],
        before: { completion: { kind: "normal" }, globals: { answer: encode(1), side: { type: "absent" }, events: encode([]) }, stdout: "", stderr: "" },
        after: { completion: { kind: "normal" }, globals: { answer: encode(1), side: { type: "absent" }, events: encode([]) }, stdout: "", stderr: "" },
      }));

      const parityManifestPath = join(directory, "parity.json");
      writeFileSync(parityManifestPath, JSON.stringify({
        required_manifest_path: manifestPath,
        required_manifest_sha256: hash(readFileSync(manifestPath, "utf8")),
        node_22_path: outputPath,
        node_22_sha256: hash(readFileSync(outputPath, "utf8")),
        node_24_path: outputPath,
        node_24_sha256: hash(readFileSync(outputPath, "utf8")),
      }, null, 2) + "\n");
      const parity = spawnSync(process.execPath, [
        "--import", "tsx",
        "scripts/verify/const-propagate-correctness-ci.mts",
        "ci-parity",
        "--manifest", parityManifestPath,
      ], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
      record("T254-P-R19-01", { semanticResults, semanticExpected, rows, parity: { status: parity.status, stdout: parity.stdout, stderr: parity.stderr } });
      expect(semanticResults).toEqual(semanticExpected);
      expect(parity.status, "Node 24 evidence must not be accepted as Node 22 evidence").not.toBe(0);
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  }, 30000);

  // Independent of the verifier entry: the host runtime outcome of direct
  // `using` execution, recorded on whichever Node.js major runs this file.
  it("T254 E17-04 runtime observation records direct using completion on the host runtime", () => {
    const major = Number(process.versions.node.split(".")[0]);
    const direct = t254Cases.filter(row => row.syntax_form === "using_script");
    expect(direct.map(row => row.case_id)).toEqual(["CI-USING", "CI-USING-POISONED"]);
    const observations = direct.map(row => {
      let compile: any = {kind: "compiled"};
      try {new vm.Script(row.source);}
      catch (error: any) {compile = {kind: "throw", name: error.name, message: error.message};}
      return {case_id: row.case_id, fixture_sha256: hash(row.source), node_version_exact: process.version, compile, observation: observe(row.source)};
    });
    record("T254-RUNTIME-OBSERVATION", {node_version_exact: process.version, observations});
    for (const [index, row] of direct.entries()) {
      const actual = observations[index];
      expect(actual.fixture_sha256, row.case_id).toBe(row.source_sha256);
      if (major === 22) expect(actual.compile, `${row.case_id} Node.js 22 direct using`).toMatchObject({kind: "throw", name: "SyntaxError"});
      if (major === 24) expect(actual.compile, `${row.case_id} Node.js 24 direct using`).toEqual({kind: "compiled"});
      if (actual.compile.kind === "compiled") {
        expect(actual.observation, row.case_id).toEqual({completion: {kind: "normal"}, globals: {answer: encode(1), side: {type: "absent"}, events: encode([])}, stdout: "", stderr: ""});
      } else {
        expect(actual.compile.name, row.case_id).toBe("SyntaxError");
        expect(actual.observation.completion, row.case_id).toEqual({kind: "throw", name: "SyntaxError", message: actual.compile.message});
        expect(actual.observation.globals.answer, row.case_id).toEqual({type: "absent"});
      }
    }
  });

  // Independent of the verifier entry and of host syntax support: the parser
  // and pass structural rows that must stay active on every certified major.
  it("T254 E17-04 structural observation records parse, declaration and successor rows", () => {
    const observations = t254Cases.map(row => {
      const parsed = parser.parseWithDiagnostics(row.source);
      const parse = {completeness: parsed.completeness, mode: parsed.mode, recoveredErrors: parsed.recoveredErrors, warnings: parsed.warnings, sourceType: parsed.ast.program.sourceType};
      const declarations: any[] = [];
      babel.traverse(parsed.ast, {VariableDeclarator(path: any) {
        if (path.node.id.type !== "Identifier" || path.node.id.name !== "o") return;
        const binding = path.scope.getBinding("o");
        const owner = path.findParent((parent: any) => parent.isFunction() || parent.isProgram());
        declarations.push({parent: path.parentPath.node.type, kind: path.parentPath.node.kind, bindingKind: binding?.kind ?? null, id: path.node.id.type, owner: owner?.node.type ?? null});
      }});
      const output = passes.constantPropagate.run(parsed.ast, row.source);
      const successor_rhs = nodes(output, "AssignmentExpression").filter((node: any) =>
        node.left.type === "MemberExpression" && !node.left.computed && node.left.object.type === "Identifier"
        && node.left.object.name === "globalThis" && node.left.property.type === "Identifier" && node.left.property.name === "answer",
      ).map((node: any) => ({type: node.right.type, name: node.right.name ?? null, value: node.right.value ?? null}));
      return {case_id: row.case_id, fixture_sha256: hash(row.source), node_version_exact: process.version, parse, declarations, successor_rhs};
    });
    record("T254-STRUCTURAL-OBSERVATION", {node_version_exact: process.version, observations});
    expect(observations.map(row => row.case_id)).toEqual(["CI-USING", "CI-USING-POISONED", "CI-AWAIT-USING-ASYNC", "CI-AWAIT-USING-MODULE"]);
    expect(observations.map(({node_version_exact, ...row}) => row)).toEqual(t254Cases.map(row => ({
      case_id: row.case_id,
      fixture_sha256: row.source_sha256,
      parse: {completeness: "whole", mode: "module-capable", recoveredErrors: 0, warnings: [], sourceType: row.syntax_form === "await_using_module" ? "module" : "script"},
      declarations: [row.structural_expectations.declaration],
      successor_rhs: [row.structural_expectations.successor_rhs],
    })));
  });
});
