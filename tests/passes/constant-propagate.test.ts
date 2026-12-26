import { describe, it, expect } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import vm from "node:vm";
import { mkdirSync, mkdtempSync, rmSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { traverse, parse as parseExact } from "../../src/babel.js";
import { constantPropagatePass } from "../../src/passes/constant-propagate.js";
import { parse, generate, parseWithDiagnostics } from "../../src/parser.js";

// Record requested observations, preserving undefined values in JSON.
function recordRowObservations(recordId: string, file: string, rows: unknown[]): void {
  const directory = process.env.RUNTIME_NAME_TEST_EVIDENCE;
  if (!directory) return;
  const names = (expect.getState().currentTestName ?? "").split(" > ");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${recordId}.json`), JSON.stringify({
    schema_version: "1.0",
    record_id: recordId,
    test_identity: { file, ancestor_titles: names.slice(0, -1), title: names[names.length - 1] },
    node_version_exact: process.version,
    rows,
  }, (_key, value) => value === undefined ? { $undefined: true } : value, 2) + "\n");
}

function propagate(code: string): string {
  const ast = parse(code);
  const result = constantPropagatePass.run(ast);
  return generate(result);
}

function propagateWithAst(code: string): { code: string; ast: ReturnType<typeof parse> } {
  const ast = parse(code);
  constantPropagatePass.run(ast);
  return { code: generate(ast), ast };
}

function observeAnswer(code: string): unknown {
  const context = vm.createContext({});
  new vm.Script(code).runInContext(context, { timeout: 1000 });
  return context.answer;
}

function answerRhsType(ast: ReturnType<typeof parse>): string | null {
  let type: string | null = null;
  traverse(ast, {
    AssignmentExpression(path: any) {
      const left = path.node.left;
      if (left.type === "MemberExpression" && !left.computed && left.object.type === "Identifier" && left.object.name === "globalThis" && left.property.type === "Identifier" && left.property.name === "answer") {
        type = path.node.right.type;
      }
    },
  });
  return type;
}

function namedVariableInitializerType(ast: ReturnType<typeof parse>, name: string): string | null {
  let type: string | null = null;
  let matches = 0;
  traverse(ast, {
    VariableDeclarator(path: any) {
      if (path.node.id.type !== "Identifier" || path.node.id.name !== name) return;
      matches += 1;
      type = path.node.init?.type ?? null;
    },
  });
  return matches === 1 ? type : null;
}

type ArrayObservation =
  | { completion: "normal"; answer: unknown }
  | { completion: "throw" | "transform_throw"; error: string };

type ArrayEffectRow = {
  id: string;
  source: string;
  answer: unknown;
  rhs: "CallExpression" | "MemberExpression" | "NumericLiteral";
  initializer?: { name: string; rhs: "MemberExpression" | "NumericLiteral" };
};

function observeArrayCompletion(code: string): ArrayObservation {
  const context = vm.createContext({});
  try {
    new vm.Script(code).runInContext(context, { timeout: 1000 });
    return { completion: "normal", answer: context.answer };
  } catch (error) {
    return { completion: "throw", error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

function assertArrayEffectRows(rows: readonly ArrayEffectRow[], recordId: string): void {
  const actual = rows.map(row => {
    const model = selectedPrograms.find(item => item.id === row.id)!;
    expect(model.source).toBe(row.source);
    const record = programRecord(model);
    recordRowObservations(`PROGRAM-${row.id}`, "tests/passes/constant-propagate.test.ts", [record]);
    assertProgram(model, record);
    const semantic = (value: any): any => value?.answer?.$undefined === true ? { ...value, answer: undefined } : value;
    return {
      id: row.id,
      source: semantic(record.source_observation),
      transformed: record.transformed_observation === null ? { completion: "transform_throw", error: record.product_origin_trace } : semantic(record.transformed_observation),
      rhs: record.rhs_type ?? null,
      ...(row.initializer ? { initializer: { name: row.initializer.name, rhs: record.generated_output_utf8 ? namedVariableInitializerType(parse(record.generated_output_utf8), row.initializer.name) : null } } : {}),
    };
  });
  recordRowObservations(recordId, "tests/passes/constant-propagate.test.ts", actual.map((result, index) => ({
    id: result.id,
    source_sha256: createHash("sha256").update(rows[index].source).digest("hex"),
    source_observation: result.source,
    transformed_observation: result.transformed,
    rhs: result.rhs,
    ...("initializer" in result ? { initializer: result.initializer } : {}),
  })));
  expect(actual.map(row => ({ id: row.id, source: row.source }))).toEqual(
    rows.map(row => ({ id: row.id, source: { completion: "normal", answer: row.answer } })),
  );
  const expected = rows.map(row => ({
    id: row.id,
    source: { completion: "normal", answer: row.answer },
    transformed: { completion: "normal", answer: row.answer },
    rhs: row.rhs,
    ...(row.initializer ? { initializer: row.initializer } : {}),
  }));
  actual.forEach((result, index) => {
    expect.soft(result, rows[index].id).toEqual(expected[index]);
  });
}

describe("constant propagation", () => {
  describe("single-assignment constants", () => {
    it("inlines const with number literal", () => {
      const result = propagate("const x = 5; var y = x + 1;");
      expect(result).toContain("5 + 1");
      // x declaration may or may not be removed (that's dead code elimination's job)
    });

    it("inlines const with string literal", () => {
      const result = propagate('const msg = "hello"; console.log(msg);');
      expect(result).toContain('"hello"');
    });

    it("inlines const with boolean literal", () => {
      const result = propagate("const flag = true; if (flag) {}");
      expect(result).toContain("if (true)");
    });

    it("inlines var assigned once and never reassigned", () => {
      const result = propagate("var x = 42; return x;");
      expect(result).toContain("return 42");
    });
  });

  describe("does not propagate when unsafe", () => {
    it("does not inline reassigned variables", () => {
      const result = propagate("var x = 1; x = 2; return x;");
      expect(result).toContain("return x");
    });

    it("does not inline let that could be reassigned", () => {
      const result = propagate("let x = 1; if (cond) x = 2; return x;");
      expect(result).toContain("return x");
    });

    it("does not inline object/array values", () => {
      const result = propagate("const x = [1, 2]; return x;");
      expect(result).toContain("return x");
    });

    it("does not inline function calls", () => {
      const result = propagate("const x = foo(); return x;");
      expect(result).toContain("return x");
    });

    it("does not inline when binding has multiple references and value has side effects potential", () => {
      const result = propagate("const x = obj.prop; f(x); g(x);");
      // Member expressions might have getters — don't inline
      expect(result).toContain("f(x)");
    });
  });

  describe("array mutation detection", () => {
    it("does not propagate array with element update expression (postfix)", () => {
      const result = propagate("const a = [1, 2, 3]; a[0]++; console.log(a[0]);");
      expect(result).toContain("a[0]");
      expect(result).not.toContain("console.log(1)");
    });

    it("does not propagate array with element update expression (prefix)", () => {
      const result = propagate("const a = [1, 2, 3]; --a[1]; console.log(a[1]);");
      expect(result).toContain("a[1]");
      expect(result).not.toContain("console.log(2)");
    });

    it("does not propagate array with element assignment", () => {
      const result = propagate("const a = [1, 2]; a[0] = 9; console.log(a[0]);");
      expect(result).toContain("a[0]");
    });

    it("propagates array without any mutations", () => {
      const result = propagate("const a = [10, 20]; console.log(a[0]); console.log(a[1]);");
      expect(result).toContain("console.log(10)");
      expect(result).toContain("console.log(20)");
    });

    it("ARRAY target-index effect taxonomy and positive controls", () => {
      const rows = [
        { id: "ARRAY-P05", source: "const arr = [1, 2]; arr.reverse(); globalThis.answer = arr[0];", answer: 2, rhs: "MemberExpression" },
        { id: "AE-REORDER-SORT", source: "const a=[2,1];a.sort();globalThis.answer=a[0];", answer: 1, rhs: "MemberExpression" },
        { id: "AE-SHIFT", source: "const a=[1,2];a.shift();globalThis.answer=a[0];", answer: 2, rhs: "MemberExpression" },
        { id: "AE-UNSHIFT", source: "const a=[1,2];a.unshift(0);globalThis.answer=a[0];", answer: 0, rhs: "MemberExpression" },
        { id: "AE-SPLICE-AFFECTED", source: "const a=[1,2,3];a.splice(1,1,9);globalThis.answer=a[1];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-SPLICE-DISJOINT", source: "const a=[1,2,3];a.splice(2,1,9);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-SPLICE-UNKNOWN", source: "function index(){return 1;}const a=[1,2,3];a.splice(index(),1,9);globalThis.answer=a[1];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-FILL-AFFECTED", source: "const a=[1,2,3];a.fill(9,1,2);globalThis.answer=a[1];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-FILL-DISJOINT", source: "const a=[1,2,3];a.fill(9,1,2);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-COPYWITHIN-AFFECTED", source: "const a=[1,2,3];a.copyWithin(0,1,2);globalThis.answer=a[0];", answer: 2, rhs: "MemberExpression" },
        { id: "AE-COPYWITHIN-DISJOINT", source: "const a=[1,2,3];a.copyWithin(1,2,3);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-PUSH-DISJOINT", source: "const a=[1,2];a.push(3);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-POP-LAST", source: "const a=[1,2];a.pop();globalThis.answer=a[1];", answer: undefined, rhs: "MemberExpression" },
        { id: "AE-POP-DISJOINT", source: "const a=[1,2];a.pop();globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-DIRECT-SAME", source: "const a=[1,2];a[0]=9;globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-DIRECT-DISJOINT", source: "const a=[1,2];a[1]=9;globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-UPDATE-SAME", source: "const a=[1,2];a[0]++;globalThis.answer=a[0];", answer: 2, rhs: "MemberExpression" },
        { id: "AE-DELETE-SAME", source: "const a=[1,2];delete a[0];globalThis.answer=a[0];", answer: undefined, rhs: "MemberExpression" },
        { id: "AE-UNKNOWN-KEY", source: "function key(){return 0;}const a=[1,2];a[key()]=9;globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-LENGTH-SHRINK", source: "const a=[1,2];a.length=1;globalThis.answer=a[1];", answer: undefined, rhs: "MemberExpression" },
        { id: "AE-LENGTH-DISJOINT", source: "const a=[1,2];a.length=3;globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-READONLY", source: "const a=[1,2];a.slice(0,1);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-ARGUMENT-WRITE", source: "const a=[1,2];a.slice(a[0]=9);globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-CALLBACK-SAFE", source: "const a=[1,2];a.map(value=>value+1);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-CALLBACK-WRITE", source: "const a=[1,2];a.forEach(()=>{a[0]=9;});globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-UNKNOWN-MEMBER", source: "const a=[1,2];const method='slice';a[method]();globalThis.answer=a[0];", answer: 1, rhs: "MemberExpression" },
        { id: "AE-UNKNOWN-FUNCTION", source: "function touch(value){value[0]=9;}const a=[1,2];touch(a);globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-PROVEN-ALIAS", source: "const a=[1,2];const alias=a;alias.reverse();globalThis.answer=a[0];", answer: 2, rhs: "MemberExpression" },
        { id: "AE-ESCAPED-ALIAS", source: "function consume(value){value[0]=9;}const a=[1,2];const alias=a;consume(alias);globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "AE-METHOD-IDENTITY", source: "const a=[1,2];const method=a.slice;method.call(a,0,1);globalThis.answer=a[0];", answer: 1, rhs: "MemberExpression" },
        { id: "AE-AFTER-READ", source: "const a=[1,2];globalThis.answer=a[0];a.reverse();", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-NO-MUTATION", source: "const a=[1,2];globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
      ] as const;

      const p05 = rows.find(row => row.id === "ARRAY-P05");
      expect(createHash("sha256").update(p05?.source ?? "").digest("hex"), "ARRAY-P05 frozen source").toBe("00e19f85a00ebad1af619beaad7c35ab8a0a618d7996f1d5405757b411f39d17");

      const actual = rows.map(row => {
        const model = selectedPrograms.find(item => item.id === row.id)!;
        expect(model.source).toBe(row.source);
        const record = programRecord(model);
        recordRowObservations(`PROGRAM-${row.id}`, "tests/passes/constant-propagate.test.ts", [record]);
        assertProgram(model, record);
        const answer = (value: any): any => value?.$undefined === true ? undefined : value;
        return {
          id: row.id,
          sourceAnswer: answer(record.source_observation.answer),
          transformedAnswer: answer(record.transformed_observation?.answer),
          rhs: record.rhs_type,
        };
      });
      recordRowObservations("ARRAY-ROW-OBSERVATIONS-TAXONOMY", "tests/passes/constant-propagate.test.ts", actual.map((result, index) => ({
        id: result.id,
        source_sha256: createHash("sha256").update(rows[index].source).digest("hex"),
        source_observation: result.sourceAnswer,
        transformed_observation: result.transformedAnswer,
        rhs: result.rhs,
      })));
      expect(actual).toEqual(rows.map(row => ({
        id: row.id,
        sourceAnswer: row.answer,
        transformedAnswer: row.answer,
        rhs: row.rhs,
      })));
    });

    it("refuses folds across re-executed statement lists", () => {
      assertArrayEffectRows([
        { id: "REG-LOOP-DIRECT-SAME", source: "const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a[0]=9;}", answer: 9, rhs: "MemberExpression" },
        { id: "REG-LOOP-UPDATE", source: "const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a[0]++;}", answer: 2, rhs: "MemberExpression" },
        { id: "LOOP-read-then-reverse", source: "const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a.reverse();}", answer: 2, rhs: "MemberExpression" },
        { id: "WHILE-read-then-pop", source: "const a=[1,2];let n=0;while(n<2){globalThis.answer=a[1];a.pop();n++;}", answer: undefined, rhs: "MemberExpression" },
        { id: "ALIAS-AFTER-READ-LOOP", source: "const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];const b=a;b.reverse();}", answer: 2, rhs: "MemberExpression" },
        { id: "SWITCH-LOOP", source: "const a=[1,2];for(let i=0;i<2;i++){switch(0){case 0:globalThis.answer=a[0];a.reverse();}}", answer: 2, rhs: "MemberExpression" },
        { id: "LABELED-CONTINUE", source: "const a=[1,2];let k=0;outer:do{globalThis.answer=a[0];a.reverse();k++;}while(k<2);", answer: 2, rhs: "MemberExpression" },
        { id: "REG-FN-DIRECT-SAME", source: "const a=[1,2];function f(){const r=a[0];a[0]=9;return r;}f();globalThis.answer=f();", answer: 9, rhs: "CallExpression", initializer: { name: "r", rhs: "MemberExpression" } },
        { id: "FN-REINVOKE", source: "const a=[1,2];function f(){const r=a[0];a.reverse();return r;}f();globalThis.answer=f();", answer: 2, rhs: "CallExpression", initializer: { name: "r", rhs: "MemberExpression" } },
        { id: "ARROW-REINVOKE", source: "const a=[1,2];const f=()=>{const r=a[0];a.reverse();return r;};f();globalThis.answer=f();", answer: 2, rhs: "CallExpression", initializer: { name: "r", rhs: "MemberExpression" } },
        { id: "GENERATOR", source: "const a=[1,2];function* g(){while(true){yield a[0];a.reverse();}}const it=g();it.next();globalThis.answer=it.next().value;", answer: 2, rhs: "MemberExpression" },
      ] as const, "ARRAY-ROW-OBSERVATIONS-REEXECUTION");
    });

    it("refuses stale literal-length proofs after prior effects", () => {
      assertArrayEffectRows([
        { id: "REG-LENGTH-POP", source: "const a=[1,2];a.length=1;a.pop();globalThis.answer=a[0];", answer: undefined, rhs: "MemberExpression" },
        { id: "REG-WRITE-THEN-SPLICE-NEG", source: "const a=[1,2,3];a.length=2;a.splice(-1);globalThis.answer=a[1];", answer: undefined, rhs: "MemberExpression" },
        { id: "REG-LENGTH-FILL-NEG", source: "const a=[1,2,3];a.length=2;a.fill(9,-1);globalThis.answer=a[1];", answer: 9, rhs: "MemberExpression" },
        { id: "POP-POP", source: "const a=[1,2];a.pop();a.pop();globalThis.answer=a[0];", answer: undefined, rhs: "MemberExpression" },
        { id: "SPLICE-THEN-POP", source: "const a=[1,2];a.splice(1);a.pop();globalThis.answer=a[0];", answer: undefined, rhs: "MemberExpression" },
        { id: "ARRAY-PUSH-THEN-NEGATIVE-BOUND", source: "const a=[1,2];a.push(3);a.fill(9,-2,-1);globalThis.answer=a[1];", answer: 9, rhs: "MemberExpression" },
      ] as const, "ARRAY-ROW-OBSERVATIONS-LENGTH");
    });

    it("classifies every destructuring and iteration-head member write", () => {
      assertArrayEffectRows([
        { id: "PATTERN-LENGTH", source: "const a=[1,2];[a.length]=[0];globalThis.answer=a[0];", answer: undefined, rhs: "MemberExpression" },
        { id: "PATTERN-OBJ-LENGTH", source: "const a=[1,2];({x:a.length}={x:0});globalThis.answer=a[0];", answer: undefined, rhs: "MemberExpression" },
        { id: "PATTERN-INDEX", source: "const a=[1,2];[a[0]]=[5];globalThis.answer=a[0];", answer: 5, rhs: "MemberExpression" },
        { id: "PATTERN-REST-INDEX", source: "const a=[1,2];[...a[0]]=[5];globalThis.answer=a[0][0];", answer: 5, rhs: "MemberExpression" },
        { id: "PATTERN-DEFAULT-INDEX", source: "const a=[1,2];[a[0]=9]=[];globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "FORIN-INDEX", source: "const a=[1,2];for(a[0] in {k:1}){}globalThis.answer=a[0];", answer: "k", rhs: "MemberExpression" },
        { id: "FOROF-LENGTH", source: "const a=[1,2];for(a.length of [0]){}globalThis.answer=a[0];", answer: undefined, rhs: "MemberExpression" },
      ] as const, "ARRAY-ROW-OBSERVATIONS-WRITE-POSITION");
    });

    it("refuses callback channels that can mutate or escape the receiver", () => {
      assertArrayEffectRows([
        { id: "CALLBACK-ARRAY-PARAM", source: "const a=[1,2];a.forEach((v,i,arr)=>{arr[0]=9;});globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "MAP-ARRAY-PARAM", source: "const a=[1,2];a.map(function(v,i,arr){arr[0]=9;});globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "REDUCE-ARRAY-PARAM", source: "const a=[1,2];a.reduce((acc,v,i,arr)=>{arr[0]=9;return acc;},0);globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "CALLBACK-THISARG-ARRAY", source: "const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a.forEach(function(){this[0]=9;},a);}", answer: 9, rhs: "MemberExpression" },
        { id: "CALLBACK-ARGUMENT-ESCAPE", source: "let escaped;const a=[1,2];a.forEach((v,i,arr)=>{escaped=arr;});escaped[0]=9;globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
      ] as const, "ARRAY-ROW-OBSERVATIONS-CALLBACK");
    });

    it("refuses unproved intrinsic and species identities", () => {
      assertArrayEffectRows([
        { id: "PROTO-PUSH", source: "Array.prototype.push=function(){this[0]=9;};const a=[1,2];a.push(3);globalThis.answer=a[0];", answer: 9, rhs: "MemberExpression" },
        { id: "PROTO-SLICE", source: "Array.prototype.slice=function(){this.reverse();};const a=[1,2];a.slice();globalThis.answer=a[0];", answer: 2, rhs: "MemberExpression" },
        { id: "PROTO-JOIN-DEFINE", source: "Object.defineProperty(Array.prototype,'join',{value:function(){this[0]=7;}});const a=[1,2];a.join();globalThis.answer=a[0];", answer: 7, rhs: "MemberExpression" },
        { id: "METHOD-GETTER", source: "Object.defineProperty(Array.prototype,'slice',{get(){this[0]=6;return function(){};},configurable:true});const a=[1,2];a.slice();globalThis.answer=a[0];", answer: 6, rhs: "MemberExpression" },
        { id: "METHOD-REBIND", source: "const replacement=function(){this[0]=6;};Array.prototype.slice=replacement;const a=[1,2];a.slice();globalThis.answer=a[0];", answer: 6, rhs: "MemberExpression" },
        { id: "SPECIES-GETTER", source: "Object.defineProperty(Array.prototype,'constructor',{get(){this[0]=8;return Array;},configurable:true});const a=[1,2];a.slice();globalThis.answer=a[0];", answer: 8, rhs: "MemberExpression" },
        { id: "SYMBOL-SPECIES-GETTER", source: "Object.defineProperty(Array.prototype,'constructor',{get(){Array.saved=this;return Array;},configurable:true});Object.defineProperty(Array,Symbol.species,{get(){this.saved[0]=8;return Array;},configurable:true});const a=[1,2];a.slice();globalThis.answer=a[0];", answer: 8, rhs: "MemberExpression" },
      ] as const, "ARRAY-ROW-OBSERVATIONS-INTRINSIC");
    });

    it("preserves every enumerated positive fold control", () => {
      assertArrayEffectRows([
        { id: "ARRAY-ONCE-AFTER-READ", source: "const a=[1,2];globalThis.answer=a[0];a.reverse();", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-POP-DISJOINT", source: "const a=[1,2];a.pop();globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-SPLICE-DISJOINT", source: "const a=[1,2,3];a.splice(2,1,9);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-FILL-DISJOINT", source: "const a=[1,2,3];a.fill(9,1,2);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-DIRECT-DISJOINT", source: "const a=[1,2];a[1]=9;globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-NO-MUTATION", source: "const a=[1,2];globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-READONLY", source: "const a=[1,2];a.slice(0,1);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-CALLBACK-SAFE", source: "const a=[1,2];a.map(value=>value+1);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "CALLBACK-ARRAY-PARAM-UNUSED", source: "const a=[1,2];a.map((value,index,array)=>value+index);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
        { id: "AE-PUSH-DISJOINT", source: "const a=[1,2];a.push(3);globalThis.answer=a[0];", answer: 1, rhs: "NumericLiteral" },
      ] as const, "ARRAY-ROW-OBSERVATIONS-POSITIVE-CONTROLS");
    });
  });

  describe("scope awareness", () => {
    it("propagates within function scope", () => {
      const result = propagate("function f() { const x = 1; return x; }");
      expect(result).toContain("return 1");
    });

    it("does not propagate across function boundaries incorrectly", () => {
      const result = propagate("const x = 1; function f() { return x; }");
      // Safe because of evaluation order, not scope alone: nothing before
      // `const x = 1` can run code and f is a non-exported hoisted declaration,
      // so every call of f runs after x is initialized
      expect(result).toContain("return 1");
    });
  });
});


function extraProgramFacts(ast:any,row:ProgramCase):any {
  const calls:any[]=[],writes:any[]=[],jumps:any[]=[],classes:any[]=[],returns:any[]=[],exports:any[]=[];
  const reads=selectTargets(ast,row,false),answers=selectTargets(ast,{...row,selector:{kind:"answer_assignment_rhs"}},false),answer=answers.at(-1);
  // The function, class or initializer that a name stands for.
  const named=(p:any):any=>{const binding=p?.isIdentifier?.()?p.scope.getBinding(p.node.name):null;return binding?.path.isVariableDeclarator()?binding.path.get("init"):binding?.path??null;};
  const same=(p:any,q:any):boolean=>!!p?.node&&p.node===q?.node;
  traverse(ast,{
    CallExpression(p:any) {
      const c=p.node.callee;
      if(c.type==="MemberExpression" && c.object.type==="Identifier" && ["reverse","fill"].includes(c.property.name)) calls.push({start:p.node.start,enclosing:enclosingConstructs(p),method:c.property.name,receiver:memberFact(p.get("callee")),args:p.node.arguments.map(shape)});
    },
    AssignmentExpression(p:any) { if(p.node.left.type==="MemberExpression" && p.node.left.computed && p.node.left.object.name==="a") writes.push({start:p.node.start,enclosing:enclosingConstructs(p),member:memberFact(p.get("left")),operator:p.node.operator,value:shape(p.node.right)}); },
    ContinueStatement(p:any) {
      const label=p.node.label?.name;
      const target=p.findParent((q:any)=>q.isLabeledStatement()&&q.node.label.name===label);
      const inner=p.findParent((q:any)=>q.isForStatement());
      jumps.push({label,target:target?.node.body.type??null,intervening:inner?.node.type??null,target_contains_inner:!!target&&!!inner&&inner.findParent((q:any)=>q===target)!==null,outer_test:shape(target?.node.body.test),inner_test:shape(inner?.node.test),after_read:selectTargets(ast,row,false).every(q=>q.node.start<p.node.start),after_reverse:calls.some(q=>q.method==="reverse"&&q.start<p.node.start)});
    },
    ClassDeclaration(p:any) { if(p.node.id.name==="C") classes.push({name:"C",scope:p.scope.parent?.path.type,private_fields:p.node.body.body.filter((n:any)=>n.type==="ClassPrivateProperty").map((n:any)=>({name:n.key.id.name,static:!!n.static})),start:p.node.start}); },
    ReturnStatement(p:any) {
      const fn=p.getFunctionParent();
      if(fn?.node.key?.name==="read") returns.push({value:shape(p.node.argument),class_name:fn.findParent((q:any)=>q.isClass())?.node.id?.name??null});
    },
    ExportNamedDeclaration(p:any) { exports.push({type:p.node.declaration?.type,name:p.node.declaration?.id?.name??null,bindings:p.node.declaration?.declarations?.map((n:any)=>n.id.name)??[]}); }
  });
  if(row.special==="continue") return {jumps,reverse_receivers:calls.filter(x=>x.method==="reverse").map(({start,enclosing,...rest})=>rest)};
  if(row.special==="growth") {
    const fill=calls.filter(x=>x.method==="fill");
    return {writes:writes.map(({start,enclosing,...rest})=>rest),fill:fill.map(({start,enclosing,...rest})=>rest),ordered:writes.length===1&&fill.length===1&&reads.length===1&&writes[0].start<fill[0].start&&fill[0].start<reads[0].node.start};
  }
  if(row.special==="private") {
    const news:any[]=[];traverse(ast,{NewExpression(p:any){if(p.node.callee.name==="C")news.push({name:p.node.callee.name,binding:p.scope.getBinding("C")?.path.type??null,start:p.node.start});}});
    return {classes:classes.map(({start,...rest})=>rest),returns,answers:answers.map(p=>shape(p.node)),writes:writes.map(({start,enclosing,...rest})=>rest),constructions:news.map(({start,...rest})=>rest),ordered:classes.length===1&&writes.length===1&&news.length===1&&classes[0].start<writes[0].start&&writes[0].start<news[0].start};
  }
  if(row.selector.kind==="return_argument_of_exported_read") return {exports};
  // The protected read, the writes to a and the calls on a, in the order of the program and each in its enclosing constructs.
  const order=row.special!=="ordered"?{}:{order:[...calls,...writes,...reads.map(p=>({start:p.node.start,enclosing:enclosingConstructs(p),protected_read:true}))].sort((x,y)=>x.start-y.start).map(({start,...rest})=>rest)};
  const loop=reads[0]?.findParent((p:any)=>p.isForXStatement());
  if(row.special==="ordered"&&loop) {
    const right=loop.node.right;
    return {...order,iterates:right.type==="ObjectExpression"?right.properties.map((p:any)=>p.key?.name??p.key?.value??null):right.type==="ArrayExpression"?right.elements.length:right.type};
  }
  if(row.selector.kind==="initializer_of_r_in_reinvoked_function") {
    const f=reads[0]?.getFunctionParent(),invocations:any[]=[],locals:boolean[]=[];
    traverse(ast,{
      CallExpression(p:any){if(same(f,named(p.get("callee"))))invocations.push(p.node);},
      ReturnStatement(p:any){if(same(f,p.getFunctionParent())){const value=p.get("argument");locals.push(value.isIdentifier()&&value.scope.getBinding(value.node.name)?.path.node===reads[0].parent);}},
    });
    const answer_calls_f=invocations.includes(answer?.node);
    return row.special==="ordered"?{...order,answer_calls_f,invocations:invocations.length,answer_is_invocation:invocations.indexOf(answer?.node)+1,returns_the_local:locals}:{answer_calls_f};
  }
  if(row.selector.kind==="non_static_class_field_x_value") return {answer:shape(answer?.node),
    answer_reads_the_field:!!answer?.isMemberExpression()&&answer.get("object").isNewExpression()&&same(named(answer.get("object").get("callee")),reads[0]?.findParent((p:any)=>p.isClass()))};
  if(row.selector.kind==="yield_argument_in_g") {
    const call=answer?.isMemberExpression()?answer.get("object"):null,iterator=call?.isCallExpression()&&call.get("callee").isMemberExpression()?named(call.get("callee").get("object")):null;
    return {answer:shape(answer?.node),answer_uses_the_iterator_of_g:!!iterator?.isCallExpression()&&same(named(iterator.get("callee")),reads[0]?.getFunctionParent())};
  }
  if(row.selector.kind==="pattern_binding_reads") return {reads_in_the_answer:reads.length>0&&reads.every(p=>!!p.findParent((q:any)=>same(q,answer)))};
  return row.special==="ordered"?order:null;
}

type ProgramCase = { id: string; parent: string; source: string; hash: string; goal: "script" | "module"; answer: unknown; observations?: Record<string, unknown>; selector: any; expected: any; graph: any; special?: string };
function programHash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function jsonValue(value: unknown): any { return JSON.parse(JSON.stringify(value, (_k, v) => v === undefined ? {$undefined:true} : v)); }
function shape(node: any): any {
  if (Array.isArray(node)) return node.map(shape);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).filter(([k])=>!["loc","start","end","extra","leadingComments","trailingComments","innerComments"].includes(k)).map(([k,v])=>[k,shape(v)]));
}
function selectTargets(ast: any, row: ProgramCase, source: boolean): any[] {
  const found: any[] = [];
  const s = row.selector;
  const spans = s.source_spans ?? (s.source_span ? [s.source_span] : []);
  traverse(ast, { enter(path: any) {
    const n=path.node;
    if (source) { if (spans.some(([a,b]: number[])=>n.start===a && n.end===b)) found.push(path); return; }
    const k=s.kind;
    if (k === "answer_assignment_rhs" && path.isAssignmentExpression()) {
      const l=n.left;
      if (l.type === "MemberExpression" && !l.computed && l.object.name === "globalThis" && l.property.name === "answer" && !path.scope.getBinding("globalThis")) found.push(path.get("right"));
    }
    if (k === "initializer_of_r_in_reinvoked_function" && path.isVariableDeclarator() && n.id.type==="Identifier" && n.id.name==="r") found.push(path.get("init"));
    if (k === "yield_argument_in_g" && path.isYieldExpression() && path.getFunctionParent()?.node.id?.name === "g") found.push(path.get("argument"));
    if (k === "return_argument_of_exported_read" && path.isReturnStatement() && path.getFunctionParent()?.node.id?.name === "read") found.push(path.get("argument"));
    if (k === "non_static_class_field_x_value" && path.isClassProperty() && !n.static && n.key.name === "x") found.push(path.get("value"));
    if (k === "class_private_instance_initializer" && path.isClassPrivateProperty() && !n.static && n.key.id.name === "x") found.push(path.get("value"));
    if (k === "pattern_binding_reads" && path.isMemberExpression() && n.computed && n.object.name === "b" && n.property.value === 0) found.push(path);
  }});
  return found;
}
// The constructs around a node, from the inside out: function, class, class element, loop, switch, label and catch.
// A function or class has its own name or the name it is bound to; `part` is the side of the construct the node is in.
function enclosingConstructs(path: any): any[] {
  const chain: any[] = [];
  for (let inner=path, p=path.parentPath; p; inner=p, p=p.parentPath) {
    const n=p.node, construct={type:n.type, part:inner.listKey??inner.key};
    if (p.isFunction() || p.isClass()) chain.push({...construct, name:shape(n.id??n.key??(p.parentPath.isVariableDeclarator()?p.parent.id:null)), static:!!n.static});
    else if (p.isClassProperty() || p.isClassPrivateProperty() || p.isStaticBlock()) chain.push({...construct, name:shape(n.key??null), static:!!n.static});
    else if (p.isLabeledStatement()) chain.push({...construct, label:n.label.name});
    else if (p.isCatchClause()) chain.push({...construct, param:shape(n.param)});
    else if (p.isLoop() || p.isSwitchStatement()) chain.push(construct);
  }
  return chain;
}
function memberFact(path: any): any {
  const indices:any[]=[]; let base=path;
  while(base.isMemberExpression()) { indices.unshift({computed:base.node.computed,property:shape(base.node.property)}); base=base.get("object"); }
  const binding=base.isIdentifier()?base.scope.getBinding(base.node.name):null;
  return {type:path.node.type,indices,base:shape(base.node),binding:binding?{kind:binding.kind,scope:binding.scope.path.type,id:shape(binding.path.node.id),initializer:shape(binding.path.node.init)}:null};
}
function selectFacts(ast:any,row:ProgramCase,source:boolean):any[] { return selectTargets(ast,row,source).map(p=>({type:p.node.type,value:p.node.value??null,span:[p.node.start,p.node.end],member:memberFact(p),enclosing:enclosingConstructs(p)})); }
function evaluateProgram(row:ProgramCase,code:string):any {
  if(row.goal==="script") {
    const context=vm.createContext({}); const contextId=`vm:${randomUUID()}`;
    try {
      new vm.Script(code).runInContext(context,{timeout:1000});
      const observations=Object.fromEntries(Object.keys(row.observations??{}).map(k=>[k,Object.hasOwn(context,k)?{present:true,type:typeof context[k],value:jsonValue(context[k])}:{present:false}]));
      return {observation:{completion:"normal",answer:jsonValue(context.answer)},observations,context_id:contextId,pid:process.pid,stdout:"",stderr:""};
    } catch(error:any) { return {observation:{completion:"throw",name:error?.name??"Error",message:String(error?.message??error),error:String(error?.message??error)},context_id:contextId,pid:process.pid,stdout:"",stderr:""}; }
  }
  const directory=mkdtempSync(join(tmpdir(),"cp-module-"));
  const graph=row.graph;
  try {
    let argv:string[];
    if(graph.kind==="MODULE_EVAL_ENVELOPE") argv=["--input-type=module","--eval",code+graph.driver.utf8];
    else {
      for(const f of graph.files) {
        expect(programHash(f.bytes_utf8)).toBe(f.sha256);
        writeFileSync(join(directory,f.path),f.role==="transformed_entry"?code:f.bytes_utf8);
      }
      argv=[join(directory,graph.driver.path)];
    }
    const uuid=randomUUID();
    const child=spawnSync(process.execPath,argv,{cwd:directory,encoding:"utf8",timeout:5000,stdio:["ignore","pipe","pipe"]});
    if(child.error||child.signal||!child.pid) throw new Error(`module process failure: ${String(child.error??child.signal)}`);
    const base={context_id:`proc:${child.pid}:${uuid}`,pid:child.pid,argv,cwd:directory,stdout:child.stdout,stderr:child.stderr,status:child.status};
    if(child.status!==0) return {...base,observation:{completion:"throw",error:child.stderr}};
    const parsed=JSON.parse(child.stdout);
    const answer=parsed && typeof parsed==="object" && Object.hasOwn(parsed,"answer")?parsed.answer:parsed;
    return {...base,observation:{completion:"normal",answer:jsonValue(answer)},observations:{}};
  } finally { rmSync(directory,{recursive:true,force:true}); }
}
function observationMetadata(id: string): any {
  const path = process.env.CPCI_ROW_METADATA;
  return path ? JSON.parse(readFileSync(path, "utf8"))[id] : {};
}
function programRecord(row:ProgramCase):any {
  expect(programHash(row.source),`${row.id} input bytes`).toBe(row.hash);
  const sourceAst=parseExact(row.source,{sourceType:row.goal});
  const before=evaluateProgram(row,row.source);
  expect(before.observation,`${row.id} Source`).toEqual({completion:"normal",answer:row.answer});
  if(row.observations) expect(before.observations).toEqual(Object.fromEntries(Object.entries(row.observations).map(([k,v])=>[k,{present:true,type:typeof v,value:v}])));
  const parsed=parseWithDiagnostics(row.source);
  expect({completeness:parsed.completeness,errors:parsed.recoveredErrors,warnings:parsed.warnings}).toEqual({completeness:"whole",errors:0,warnings:[]});
  const sourceFacts=selectFacts(sourceAst,row,true);
  const sourceExtra=extraProgramFacts(sourceAst,row);
  expect(sourceFacts.length).toBe(row.selector.source_spans?.length??1);
  for(const [fact,value] of Object.entries(sourceExtra??{})) if(typeof value==="boolean") expect(value,`${row.id} Source ${fact}`).toBe(true);
  const indices=row.selector.computed_indices??row.selector.member_indices,name=row.selector.binding_name??row.selector.base_identifier;
  if(indices) expect(sourceFacts[0].member.indices,`${row.id} Source indices`).toEqual(indices.map((value:unknown)=>({computed:true,property:expect.objectContaining({value})})));
  if(name) expect(sourceFacts[0].member.base.name,`${row.id} Source binding`).toBe(name);
  const record:any={...observationMetadata(row.id),source_extra:sourceExtra,id:row.id,parent_row_id:row.parent,witness_id:row.id,source:row.source,source_sha256:row.hash,source_parse_goal:row.goal,source_parse_diagnostics:{completeness:parsed.completeness,recoveredErrors:parsed.recoveredErrors,warnings:parsed.warnings},source_observation:before.observation,source_context_id:before.context_id,source_execution:before,protected_target_selector:row.selector,protected_target_binding:sourceFacts,node_version_exact:process.version,node_binary:process.execPath,root:realpathSync(resolve(import.meta.dirname,"../..")),observer_sha256:programHash(readFileSync(import.meta.filename,"utf8")),product_module_bindings:["src/babel.ts","src/parser.ts","src/passes/constant-propagate.ts","src/passes/annex-b-linkage.ts"].map(p=>{const path=realpathSync(resolve(import.meta.dirname,"../..",p));return {path,sha256:programHash(readFileSync(path,"utf8"))};}),package_lock_sha256:programHash(readFileSync(resolve(import.meta.dirname,"../../package-lock.json"),"utf8")),companion_sources:row.graph.files??[],import_order:row.graph.import_request_order??[],product_entry:"constantPropagatePass.run",product_transform_status:"ENTERED",generated_output_utf8:null,generated_output_sha256:null,transformed_observation:null,transformed_context_id:null,generated_parse_diagnostics:null,protected_target_observations:null};
  try { constantPropagatePass.run(parsed.ast); }
  catch(error:any) { record.product_transform_status="THREW";record.product_transform={entry:"constantPropagatePass.run(ast)",status:"throw",name:error?.name??"Error",message:String(error?.message??error)};record.product_origin_trace=String(error?.stack??error);record.generated_output_state="ABSENT_PRODUCT_TRANSFORM_THROW";return record; }
  record.product_transform_status="RETURNED";record.product_transform={entry:"constantPropagatePass.run(ast)",status:"returned"};
  const code=generate(parsed.ast);
  record.generated_output_state="PRESENT";record.generated_output_utf8=code;record.generated_output_sha256=programHash(code);
  const after=evaluateProgram(row,code);record.transformed_observation=after.observation;record.transformed_context_id=after.context_id;record.transformed_execution=after;
  const generated=parseWithDiagnostics(code);
  record.generated_parse_diagnostics={completeness:generated.completeness,recoveredErrors:generated.recoveredErrors,warnings:generated.warnings};
  if(generated.completeness==="whole"&&generated.recoveredErrors===0&&generated.warnings.length===0) {
    record.protected_target_observations=selectFacts(parseExact(code,{sourceType:row.goal}),row,false);
    record.rhs_type=answerRhsType(generated.ast);
    record.transformed_extra=extraProgramFacts(parseExact(code,{sourceType:row.goal}),row);
  }
  return record;
}
function assertProgram(row:ProgramCase,record:any):void {
  expect.soft(record.product_transform_status,`${row.id} transform`).toBe("RETURNED");
  expect.soft(record.generated_parse_diagnostics,`${row.id} generated parse`).toEqual({completeness:"whole",recoveredErrors:0,warnings:[]});
  expect.soft(record.transformed_observation,`${row.id} transformed answer`).toEqual({completion:"normal",answer:row.answer});
  if(row.observations) expect.soft(record.transformed_execution?.observations).toEqual(Object.fromEntries(Object.entries(row.observations).map(([k,v])=>[k,{present:true,type:typeof v,value:v}])));
  const facts=record.protected_target_observations??[];
  expect.soft(facts.length,`${row.id} protected occurrence count`).toBe(record.protected_target_binding.length);
  expect.soft(record.transformed_extra, `${row.id} control, ordering and accessor guards`).toEqual(record.source_extra);
  const e=row.expected;
  const required=e.protected_read_replacement??e.initializer_type??e.yield_argument_type??e.return_argument_type??row.selector.expected_type??(row.selector.kind==="pattern_binding_reads"?"MemberExpression":e.answer_rhs_type);
  facts.forEach((f:any,i:number)=>{
    expect.soft(f.enclosing,`${row.id} enclosing constructs`).toEqual(record.protected_target_binding[i]?.enclosing);
    const type=Array.isArray(required)?(f.type==="NumericLiteral"?"NumericLiteral":"MemberExpression"):required;
    expect.soft(f.type,`${row.id} protected type`).toBe(type);
    if(type==="NumericLiteral") expect.soft(f.value,`${row.id} literal value`).toBe(e.literal_value??row.answer);
    else expect.soft(f.member,`${row.id} protected lexical binding and indices`).toEqual(record.protected_target_binding[i]?.member);
  });
  const outer=e.answer_rhs_type??e.rhs_type;
  if(outer) expect.soft(record.rhs_type,`${row.id} outer answer expression`).toBe(Array.isArray(outer)?facts[0]?.type:outer);
}

const selectedPrograms: ProgramCase[] = [
  {"id":"AE-AFTER-READ","parent":"AE-AFTER-READ","source":"const a=[1,2];globalThis.answer=a[0];a.reverse();","hash":"6a23b92a06c5ab730cabd656670491325d6346514bc2796f5e1cfbe2789b430e","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[32,36],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-ARGUMENT-WRITE","parent":"AE-ARGUMENT-WRITE","source":"const a=[1,2];a.slice(a[0]=9);globalThis.answer=a[0];","hash":"e11411b197ebc5867d4968e078a187378031f7cc0aef2975ac630b537b44289e","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[48,52],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-CALLBACK-SAFE","parent":"AE-CALLBACK-SAFE","source":"const a=[1,2];a.map(value=>value+1);globalThis.answer=a[0];","hash":"ebf34a6e713225988e3a34237e68031fef068229889f7aec756e586da3025aa0","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[54,58],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-CALLBACK-WRITE","parent":"AE-CALLBACK-WRITE","source":"const a=[1,2];a.forEach(()=>{a[0]=9;});globalThis.answer=a[0];","hash":"8b1ae814cccc85ba03bbde88e73e3816dd3a1d841e03b2dae1fc184f9e2436ad","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[57,61],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-COMPOUND-ELEMENT","parent":"AE-UPDATE-SAME","source":"const a=[1,2];a[0]+=8;globalThis.answer=a[0];","hash":"b1f03c48081e6eb91489cdb5f3a92baf1b21b053597606eeb38125b865ace0d4","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[40,44],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"},"special":"ordered"},
  {"id":"AE-COPYWITHIN-AFFECTED","parent":"AE-COPYWITHIN-AFFECTED","source":"const a=[1,2,3];a.copyWithin(0,1,2);globalThis.answer=a[0];","hash":"815fd53ea50a09f5c170af68a3c437537e138f1e50d96df0e1d9e0fd4feac768","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[54,58],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-COPYWITHIN-DISJOINT","parent":"AE-COPYWITHIN-DISJOINT","source":"const a=[1,2,3];a.copyWithin(1,2,3);globalThis.answer=a[0];","hash":"d3f2b0e1ae43ed020a9c2bf0b13e0033d03144f83bafb895584aa265acb27898","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[54,58],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-DELETE-SAME","parent":"AE-DELETE-SAME","source":"const a=[1,2];delete a[0];globalThis.answer=a[0];","hash":"aa06180ff823cbf7b083af4cf93a36d064bc2fecb618cf5f5bba37c3280a48c1","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[44,48],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-DIRECT-DISJOINT","parent":"AE-DIRECT-DISJOINT","source":"const a=[1,2];a[1]=9;globalThis.answer=a[0];","hash":"deec4a50e62cf5de6d4f41e8e179072a8efdd0fac30d5c800554c08ded748c19","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[39,43],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-DIRECT-SAME","parent":"AE-DIRECT-SAME","source":"const a=[1,2];a[0]=9;globalThis.answer=a[0];","hash":"c783be8e055dabacb1baa8fe0edc17fe52420571648dfee7d899645cdcbfc487","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[39,43],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-ESCAPED-ALIAS","parent":"AE-ESCAPED-ALIAS","source":"function consume(value){value[0]=9;}const a=[1,2];const alias=a;consume(alias);globalThis.answer=a[0];","hash":"890e2c016c758f455b96de365089d0ee4aba6d58a704e467cecfa15257384dc7","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[97,101],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-FILL-AFFECTED","parent":"AE-FILL-AFFECTED","source":"const a=[1,2,3];a.fill(9,1,2);globalThis.answer=a[1];","hash":"2f4bb517d3f893be32fd9eb002a474b4748a02252ca8d7e9b8e08893cc51d75e","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[48,52],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-FILL-DISJOINT","parent":"AE-FILL-DISJOINT","source":"const a=[1,2,3];a.fill(9,1,2);globalThis.answer=a[0];","hash":"377a917a8430093c5175d3236e2ef33c70b9d4362d43bd00d4db8ca03b60b995","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[48,52],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-LENGTH-DISJOINT","parent":"AE-LENGTH-DISJOINT","source":"const a=[1,2];a.length=3;globalThis.answer=a[0];","hash":"12a6e3bf1bb8cd7f9abf64ddec5b31c5bc8379e97bdb4f8054278172cb3e9a15","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[43,47],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-LENGTH-SHRINK","parent":"AE-LENGTH-SHRINK","source":"const a=[1,2];a.length=1;globalThis.answer=a[1];","hash":"c962378bf5bf7df98590e4aa239d40bcc027070fe3beebb70610d55462aeb300","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[43,47],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-METHOD-IDENTITY","parent":"AE-METHOD-IDENTITY","source":"const a=[1,2];const method=a.slice;method.call(a,0,1);globalThis.answer=a[0];","hash":"2d04106e5e1bab633e31873eb8b514e23fdcf699c2adbf9ba0c9c0e3ff77d102","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[72,76],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-NAMED-KEY-SHADOW","parent":"AE-NAMED-KEY-SHADOW","source":"const a = [1, 2]; a.push = this.Array.prototype.shift; a.push(3); globalThis.answer = a[0];","hash":"e7c1189fb2a96fa985237650f4b1940c297425812e1b41f84007db3364daf120","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[86,90],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-NO-MUTATION","parent":"AE-NO-MUTATION","source":"const a=[1,2];globalThis.answer=a[0];","hash":"80049dd11b1593b0092d1a9be056f1e67c42a3aff61199550433235fbf640add","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[32,36],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-POP-DISJOINT","parent":"AE-POP-DISJOINT","source":"const a=[1,2];a.pop();globalThis.answer=a[0];","hash":"89540ff65518a16a44608abdfddf82dd2b15c5dd879665150b1ee3f18b9f43e6","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[40,44],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-POP-LAST","parent":"AE-POP-LAST","source":"const a=[1,2];a.pop();globalThis.answer=a[1];","hash":"1c9c989963b0037d9e750e51056e069ce15889490279b6433221b05de07bc966","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[40,44],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-PROVEN-ALIAS","parent":"AE-PROVEN-ALIAS","source":"const a=[1,2];const alias=a;alias.reverse();globalThis.answer=a[0];","hash":"a1985a8e8ebae085a3ed520c3ae1659efd6a4782ee3bb7402ade4927ebff1a4d","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[62,66],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-PUSH-DISJOINT","parent":"AE-PUSH-DISJOINT","source":"const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"17869dc04414698a7357a0cb2bad45f60e61b6625b643360ea52a592a1e4c42f","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[42,46],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-READONLY","parent":"AE-READONLY","source":"const a=[1,2];a.slice(0,1);globalThis.answer=a[0];","hash":"dde731fb6eb1bdf2fbbe6a75b5459a4e0f6d36aef714319c09042ae92b22eebd","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[45,49],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-REORDER-SORT","parent":"AE-REORDER-SORT","source":"const a=[2,1];a.sort();globalThis.answer=a[0];","hash":"9b397179551dbc487d34ceacc173033a5afd0d8f12b6959b06c2f7a71405f3bf","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[41,45],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-SHIFT","parent":"AE-SHIFT","source":"const a=[1,2];a.shift();globalThis.answer=a[0];","hash":"56c116bd97731ea5834d5d75fbcd350857b9ca1cfaca73290ad883c74abd5a78","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[42,46],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-SPLICE-AFFECTED","parent":"AE-SPLICE-AFFECTED","source":"const a=[1,2,3];a.splice(1,1,9);globalThis.answer=a[1];","hash":"32bdb5865d12b4dd08615902e5565117b74807f7e0365341e91ae1f2c2f947b6","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[50,54],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-SPLICE-DISJOINT","parent":"AE-SPLICE-DISJOINT","source":"const a=[1,2,3];a.splice(2,1,9);globalThis.answer=a[0];","hash":"5f5fb232a6e83b8eb0e579a44ed7f6b0983374ef059411051c80c95be9b30cbc","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[50,54],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-SPLICE-UNKNOWN","parent":"AE-SPLICE-UNKNOWN","source":"function index(){return 1;}const a=[1,2,3];a.splice(index(),1,9);globalThis.answer=a[1];","hash":"db1ddc919c9137ae3c25706450358fc1d4a3aacd1caca9f3a0425b385b59d77f","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[83,87],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-UNKNOWN-FUNCTION","parent":"AE-UNKNOWN-FUNCTION","source":"function touch(value){value[0]=9;}const a=[1,2];touch(a);globalThis.answer=a[0];","hash":"25514fd18d443246e7464ce80f76c3502f3bc63f3773dcbe16937724a82b2a66","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[75,79],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-UNKNOWN-KEY","parent":"AE-UNKNOWN-KEY","source":"function key(){return 0;}const a=[1,2];a[key()]=9;globalThis.answer=a[0];","hash":"374835d0257333d6209482f0169cd18fe8bfd5fb732d29732e1cea1072ecd390","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[68,72],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-UNKNOWN-MEMBER","parent":"AE-UNKNOWN-MEMBER","source":"const a=[1,2];const method='slice';a[method]();globalThis.answer=a[0];","hash":"558ffe7d74293864e617557906bc8a57eb0ec02f73849c07783d4cf4d0829af7","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[65,69],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-UNSHIFT","parent":"AE-UNSHIFT","source":"const a=[1,2];a.unshift(0);globalThis.answer=a[0];","hash":"959dd83b5a7ed18e93024127ad05a851e04fe001aca0da068186feb9327d0f2a","goal":"script","answer":0,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[45,49],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"AE-UPDATE-SAME","parent":"AE-UPDATE-SAME","source":"const a=[1,2];a[0]++;globalThis.answer=a[0];","hash":"681726f62f20afafe75facad1b19bf6da06d878affdfb2e87e0acd4976968be7","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[39,43],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"ALIAS-AFTER-READ-LOOP","parent":"ALIAS-AFTER-READ-LOOP","source":"const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];const b=a;b.reverse();}","hash":"7eb36b2835b5c2417a54fe5df2bd25e4a6b8f2314dc7662d7afa392d8fbd51c5","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[53,57],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"ARRAY-ONCE-AFTER-READ","parent":"ARRAY-ONCE-AFTER-READ","source":"const a=[1,2];globalThis.answer=a[0];a.reverse();","hash":"6a23b92a06c5ab730cabd656670491325d6346514bc2796f5e1cfbe2789b430e","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[32,36],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"ARRAY-P05","parent":"ARRAY-P05","source":"const arr = [1, 2]; arr.reverse(); globalThis.answer = arr[0];","hash":"00e19f85a00ebad1af619beaad7c35ab8a0a618d7996f1d5405757b411f39d17","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"arr[0]","source_span":[55,61],"binding_name":"arr","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"ARRAY-PUSH-THEN-NEGATIVE-BOUND","parent":"ARRAY-PUSH-THEN-NEGATIVE-BOUND","source":"const a=[1,2];a.push(3);a.fill(9,-2,-1);globalThis.answer=a[1];","hash":"f248516907c8ac4062c8b214a4fd0ef385a215f8e2f40bed0b269f67e10e95f7","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[58,62],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"ARROW-REINVOKE","parent":"ARROW-REINVOKE","source":"const a=[1,2];const f=()=>{const r=a[0];a.reverse();return r;};f();globalThis.answer=f();","hash":"ff0e9e474d1fba85f2f3de6eaa3e775285d4c5c9a44ff0e4f138a47aacbe0677","goal":"script","answer":2,"selector":{"kind":"initializer_of_r_in_reinvoked_function","expression":"a[0]","source_span":[35,39],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"CallExpression","initializer_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-ARGUMENT-ESCAPE","parent":"CALLBACK-ARGUMENT-ESCAPE","source":"let escaped;const a=[1,2];a.forEach((v,i,arr)=>{escaped=arr;});escaped[0]=9;globalThis.answer=a[0];","hash":"2876c94a8964880e05d34b5f7031ff161dc1eca9266eaa389d76058aca77ddb5","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[94,98],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-ARGUMENTS","parent":"CALLBACK-ARGUMENTS","source":"const a = [1, 2]; a.forEach(function () { arguments[2][0] = 9; }); globalThis.answer = a[0];","hash":"4f116ca6bf26c66dbaa4cdedf224eb9aea7fb07529028d5d62b2b09300ee2aaf","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[87,91],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-ARGUMENTS-ESCAPE","parent":"CALLBACK-ARGUMENTS-ESCAPE","source":"const a = [1, 2]; let saved; a.some(function () { saved = arguments[2]; return true; }); saved[0] = 9; globalThis.answer = a[0];","hash":"97e83905fef35e5db1985fb17915d51895d5d83fb8ca791d05ff0f6a762463a3","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[123,127],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-ARRAY-PARAM","parent":"CALLBACK-ARRAY-PARAM","source":"const a=[1,2];a.forEach((v,i,arr)=>{arr[0]=9;});globalThis.answer=a[0];","hash":"04ddc87d8b72c0925af46b9ccfe538bc88b3cce98d595b7e08363f3120e45cf0","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[66,70],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-ARRAY-PARAM-UNUSED","parent":"CALLBACK-ARRAY-PARAM-UNUSED","source":"const a=[1,2];a.map((value,index,array)=>value+index);globalThis.answer=a[0];","hash":"6b9ed36bcdea44991351ad0644b6e4df432360fc3d2bee29e6438f5b7d80d18c","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[72,76],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-ARROW-IN-FUNCTION-ARGUMENTS","parent":"CALLBACK-ARROW-IN-FUNCTION-ARGUMENTS","source":"const a=[1,2];a.forEach(function(){(()=>{arguments[2][0]=9;})();});globalThis.answer=a[0];","hash":"899b5c3687ea44b2d8487ff6fc8b02e6bf37369eca566e845a64f9e2c919a80a","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[85,89],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-CALLER-CHAIN","parent":"CALLBACK-CALLER-CHAIN","source":"function helper(){helper.caller.arguments[2][0]=9;}const a=[1,2];a.forEach(function cb(){helper();});globalThis.answer=a[0];","hash":"0e58cb93890cf64b3b574129170653320d1546b6193d282e9dacf3288a536eb2","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[119,123],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-DIRECT-EVAL-ARGUMENTS","parent":"CALLBACK-DIRECT-EVAL-ARGUMENTS","source":"const a=[1,2];a.forEach(function(){eval(\"arguments[2][0]=9\");});globalThis.answer=a[0];","hash":"f19be6389ac4d5154b14479aaa678465ae2ae8ed639a66036dd3cc0abc62052c","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[82,86],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-FUNCTION-ARGUMENTS-PROPERTY","parent":"CALLBACK-FUNCTION-ARGUMENTS-PROPERTY","source":"const a=[1,2];a.forEach(function f(){f.arguments[2][0]=9;});globalThis.answer=a[0];","hash":"f3c54b38c54cd39094a21639268c5a0797ea6d21a50c2135133634e6745ccb3e","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[78,82],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-PARTIAL-REST","parent":"CALLBACK-PARTIAL-REST","source":"const a = [1, 2]; a.map((value, ...rest) => { rest[1][0] = 9; return value; }); globalThis.answer = a[0];","hash":"6ae83a5c08f8e565bbbc52780ed5e5aa262255ba803dabb0348e3d1e682ad388","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[100,104],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-PATTERN-PARAM","parent":"CALLBACK-PATTERN-PARAM","source":"const a=[1,2];a.forEach(function(v,i,{[arguments[2][0]=9]:x}){});globalThis.answer=a[0];","hash":"6b89c65c0655d9aa79671653921755a4152ed388b63140595b77498045318ae6","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[83,87],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-REST","parent":"CALLBACK-REST","source":"const a = [1, 2]; a.forEach((...args) => { args[2][0] = 9; }); globalThis.answer = a[0];","hash":"55198ba75087bac1db1817d858e516194b2189a16e1121f1ac8f4e6b9cf177dc","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[83,87],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CALLBACK-THISARG-ARRAY","parent":"CALLBACK-THISARG-ARRAY","source":"const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a.forEach(function(){this[0]=9;},a);}","hash":"d0993e7fc1e71521b19907fd786aae625d29b17b9b069961f9d1ea6825965778","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[53,57],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CLOSURE-CLASS-HERITAGE-FUNCTION-CONSTRUCTOR","parent":"CLOSURE-CLASS-HERITAGE-FUNCTION-CONSTRUCTOR","source":"class C extends Function(\"Array.prototype.push=function(){this[0]=9}; return class {}\")() {} const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"2e054011b0679133e2b03fab572860ce91512bdc9f07b459d28b0d3bcd6d6990","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[135,139],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CLOSURE-HOST-CALLABLE-CALLBACK","parent":"CLOSURE-HOST-CALLABLE-CALLBACK","source":"const a=[1,2];a.map(Array.prototype.shift,a);globalThis.answer=a[0];","hash":"c4a27b3108b7f1dee328027a4d424b797aa6005465b03f05bc87f3256eb2d187","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[63,67],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CLOSURE-IMPLICIT-CALL-CONSTRUCTOR-KEY","parent":"CLOSURE-IMPLICIT-CALL-CONSTRUCTOR-KEY","source":"const o={get constructor(){Array.prototype.push=function(){this[0]=9;};return Object;}};o.constructor;const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"9d85021ada5dc48e9860bd4be7bfec963c7afb3830fb5e803ac1ac91b3ab9472","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[144,148],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CLOSURE-PATTERN-CONSTRUCTOR-NEW","parent":"CLOSURE-PATTERN-CONSTRUCTOR-NEW","source":"export {}; const {constructor: F} = function () {}; const g = new F(\"Array.prototype.push = function () { this[0] = 9; return 0; }\"); const o = { valueOf: g }; const a = [1, 2]; +o; a.push(3); globalThis.answer = a[0];","hash":"08102092f05f2bcfb1f191ae0dd34379a2dcccb86c7f4e60edf81057e4c32db5","goal":"module","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[213,217],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"files":[{"path":"entry.mjs","bytes_utf8":"export {}; const {constructor: F} = function () {}; const g = new F(\"Array.prototype.push = function () { this[0] = 9; return 0; }\"); const o = { valueOf: g }; const a = [1, 2]; +o; a.push(3); globalThis.answer = a[0];","sha256":"08102092f05f2bcfb1f191ae0dd34379a2dcccb86c7f4e60edf81057e4c32db5","role":"transformed_entry"},{"path":"driver.mjs","bytes_utf8":"await import(\"./entry.mjs\"); process.stdout.write(JSON.stringify(globalThis.answer));\n","sha256":"88ed2c4982aad3284ec811afc991d682883db7911fa94a316f227a8f0a30ce98","role":"untransformed_companion"}],"kind":"FIXED_MODULE_GRAPH","import_request_order":["driver.mjs","entry.mjs"],"evaluation_order":["evaluate entry module to completion","observer reports globalThis.answer"],"driver":{"path":"driver.mjs","bytes_utf8":"await import(\"./entry.mjs\"); process.stdout.write(JSON.stringify(globalThis.answer));\n","sha256":"88ed2c4982aad3284ec811afc991d682883db7911fa94a316f227a8f0a30ce98","role":"untransformed_companion"}}},
  {"id":"CLOSURE-PATTERN-DUNDER-PROTO-WRITE","parent":"CLOSURE-PATTERN-DUNDER-PROTO-WRITE","source":"const {__proto__: P} = []; P.push = function () { this[0] = 9; return 0; }; const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"c0b793a165d48132e54df3ec5c4ba7574dbb20891c4558a99175b36fcf4cd281","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[125,129],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CLOSURE-REASSIGNED-DECLARATION-CALLEE","parent":"CLOSURE-REASSIGNED-DECLARATION-CALLEE","source":"function f(){}f=function(){Array.prototype.push=function(){this[0]=9;};};f();const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"100285ee44d81085231f725c1bccd4b434f9f8e7aec839eb9c6b8bd6212aca88","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[119,123],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CLOSURE-UNBOUND-GLOBAL-READ","parent":"CLOSURE-UNBOUND-GLOBAL-READ","source":"Object.defineProperty(globalThis,\"mystery\",{get(){globalThis.Array.prototype.push=function(){this[0]=9};return 0}});mystery;const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"2e5f73b4b923ceabd1d87d7ba0b324062df1c4f69108e7a4f723bf078e6886c0","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[166,170],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CONCAT-SPREADABLE-GETTER","parent":"CONCAT-SPREADABLE-GETTER","source":"Object.defineProperty(Object.prototype, Symbol.isConcatSpreadable, { get() { if (Array.isArray(this)) this[0] = 9; return undefined; }, configurable: true }); const a = [1, 2]; a.concat(); globalThis.answer = a[0];","hash":"5b96cca21d26d792ec1d0e1e46e22e3dbf992b904f785138e031a33d108b74a9","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[209,213],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-CLASSFIELD-DISJOINT","parent":"CTRL-CLASSFIELD-DISJOINT","source":"const a=[1,2];class C{x=a[0];}a[1]=9;globalThis.answer=new C().x;","hash":"188b1495e917dddae241163c6fd11304a3f838fc5f68d2c29ac946a4aed686a6","goal":"script","answer":1,"selector":{"kind":"non_static_class_field_x_value","expression":"a[0]","source_span":[24,28],"binding_name":"a","computed_indices":[0]},"expected":{"protected_read_replacement":"NumericLiteral","literal_value":1,"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-FRESH-OBJECT-WRITE","parent":"CTRL-FRESH-OBJECT-WRITE","source":"const o={};o.x=7;const a=[1,2];globalThis.answer=a[0];","hash":"0ba64c5f9a22103d3af090d069cbdcf4922691adb1b70bb460f91f927b5610b4","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[49,53],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-INRANGE-READS-POLLUTED","parent":"CTRL-INRANGE-READS-POLLUTED","source":"Object.defineProperty(Array.prototype,\"0\",{get(){return 9;},configurable:true});const a=[1,2];globalThis.answer=a[0];","hash":"a3779d1ccc6e172067f33a98eea3a70f6d8f83a9166a97121dc1494e92b6f99c","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[112,116],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-LOCAL-FUNCTION-CALL","parent":"CTRL-LOCAL-FUNCTION-CALL","source":"function noop(){}noop();const a=[1,2];globalThis.answer=a[0];","hash":"869c2522e04d64a869f406e1939c0061655e4c86426cb85300f3594e0bf280da","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[56,60],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-PROTO-DIRECT-PUSH-REFUSED","parent":"CTRL-PROTO-DIRECT-PUSH-REFUSED","source":"Array.prototype.push=function(){this[0]=9;};const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"a8298fec21d48ddf378b58929ce31042489cb5de2f9c9e32057f901fce2c84cc","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[86,90],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-SETTER-ARRAYPROTO-PUSH-REFUSED","parent":"CTRL-SETTER-ARRAYPROTO-PUSH-REFUSED","source":"Object.defineProperty(Array.prototype, \"2\", { set(v) { this[0] = 9; }, configurable: true }); const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"f7180aeca6783751b1160bf52c9e22340b3d500c6c069be8145a68fa88b60dcc","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[143,147],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-STATICFIELD-ONCE","parent":"CTRL-STATICFIELD-ONCE","source":"const a=[1,2];class C{static x=(globalThis.answer=a[0]);}a[0]=9;","hash":"4484c30a13070148670508b788c2d7ab171b387175bd61672034ff09a3c88b7c","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[50,54],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"CTRL-STATICPRIVATE-ONCE","parent":"CTRL-STATICFIELD-ONCE","source":"const a=[1,2];class C{static #x=(globalThis.answer=a[0]);}a[0]=9;","hash":"b6eab782b8f0e735da7c6f09ce7b7ecc13214fbb1908b1287d0c62e9776ed511","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[51,55],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"NumericLiteral","literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"},"special":"ordered"},
  {"id":"ESM-EXPORT-FROM-DEPENDENCY","parent":"ESM-EXPORT-FROM-DEPENDENCY","source":"export * from './dep.mjs'; const a=[1,2]; a.push(3); globalThis.answer=a[0];","hash":"3ded9d36a4a9f1d6ade5e3f05acbb1149f09d02f308cafe08a4cbdb663ee4157","goal":"module","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[71,75],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"files":[{"path":"entry.mjs","bytes_utf8":"export * from './dep.mjs'; const a=[1,2]; a.push(3); globalThis.answer=a[0];","sha256":"3ded9d36a4a9f1d6ade5e3f05acbb1149f09d02f308cafe08a4cbdb663ee4157","role":"transformed_entry"},{"path":"dep.mjs","bytes_utf8":"Array.prototype.push=function(){this[0]=9;};","sha256":"56657fdd064cb0dea400c9f189a98a138e2eb0f41d6d8def5b9f89360f009c11","role":"untransformed_companion"},{"path":"driver.mjs","bytes_utf8":"await import('./entry.mjs');\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"aae290b0cc23600083c4b56f91350fc3c67546a8296ff01d27ddfd1ab856e09a","role":"untransformed_companion"}],"kind":"FIXED_MODULE_GRAPH","import_request_order":["driver.mjs","entry.mjs","dep.mjs"],"evaluation_order":["driver requests entry","re-export dependency dep body installs push","entry body creates a and calls push","driver reports answer"],"driver":{"path":"driver.mjs","bytes_utf8":"await import('./entry.mjs');\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"aae290b0cc23600083c4b56f91350fc3c67546a8296ff01d27ddfd1ab856e09a","role":"untransformed_companion"}}},
  {"id":"ESM-EXPORTED-ARRAY-ESCAPE","parent":"ESM-EXPORTED-ARRAY-ESCAPE","source":"export const a=[1,2]; export function read(){return a[0];}","hash":"d0243f79095a3c42c5c595b19e306dbe243c4876e23a6217922d8e60625a4ff8","goal":"module","answer":9,"selector":{"kind":"return_argument_of_exported_read","expression":"a[0]","source_span":[52,56],"binding_name":"a","computed_indices":[0]},"expected":{"return_argument_type":"MemberExpression"},"graph":{"files":[{"path":"entry.mjs","bytes_utf8":"export const a=[1,2]; export function read(){return a[0];}","sha256":"d0243f79095a3c42c5c595b19e306dbe243c4876e23a6217922d8e60625a4ff8","role":"transformed_entry"},{"path":"driver.mjs","bytes_utf8":"import {a, read} from './entry.mjs'; a[0]=9; globalThis.answer=read();\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"3976f0bae8c66f4ef5d42cdd56c7c2963bc9fc32561b2c46173f30f01f9df3c7","role":"untransformed_companion"}],"kind":"FIXED_MODULE_GRAPH","import_request_order":["driver.mjs","entry.mjs"],"evaluation_order":["entry initializes live exports","driver imports a and read","driver writes a[0]=9","driver calls read","driver reports answer"],"driver":{"path":"driver.mjs","bytes_utf8":"import {a, read} from './entry.mjs'; a[0]=9; globalThis.answer=read();\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"3976f0bae8c66f4ef5d42cdd56c7c2963bc9fc32561b2c46173f30f01f9df3c7","role":"untransformed_companion"}}},
  {"id":"ESM-STATIC-IMPORT-DEPENDENCY","parent":"ESM-STATIC-IMPORT-DEPENDENCY","source":"import './dep.mjs'; const a=[1,2]; a.push(3); globalThis.answer=a[0];","hash":"dcb2c54c920e2caf73eb80913c0448d34d01fcafe39f8d65d6d3ddde1b06c956","goal":"module","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[64,68],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"files":[{"path":"entry.mjs","bytes_utf8":"import './dep.mjs'; const a=[1,2]; a.push(3); globalThis.answer=a[0];","sha256":"dcb2c54c920e2caf73eb80913c0448d34d01fcafe39f8d65d6d3ddde1b06c956","role":"transformed_entry"},{"path":"dep.mjs","bytes_utf8":"Array.prototype.push=function(){this[0]=9;};","sha256":"56657fdd064cb0dea400c9f189a98a138e2eb0f41d6d8def5b9f89360f009c11","role":"untransformed_companion"},{"path":"driver.mjs","bytes_utf8":"await import('./entry.mjs');\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"aae290b0cc23600083c4b56f91350fc3c67546a8296ff01d27ddfd1ab856e09a","role":"untransformed_companion"}],"kind":"FIXED_MODULE_GRAPH","import_request_order":["driver.mjs","entry.mjs","dep.mjs"],"evaluation_order":["driver requests entry","dep body installs push","entry body creates a and calls push","driver reports answer"],"driver":{"path":"driver.mjs","bytes_utf8":"await import('./entry.mjs');\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"aae290b0cc23600083c4b56f91350fc3c67546a8296ff01d27ddfd1ab856e09a","role":"untransformed_companion"}}},
  {"id":"ESM-TOP-LEVEL-AWAIT-SIBLING","parent":"ESM-TOP-LEVEL-AWAIT-SIBLING","source":"const a=[1,2]; await 0; a.push(3); globalThis.answer=a[0];","hash":"6cba622c26650b7eeca9fa7a567c2be010a62d00b504249dcb8a4a7a1a574642","goal":"module","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[53,57],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"files":[{"path":"entry.mjs","bytes_utf8":"const a=[1,2]; await 0; a.push(3); globalThis.answer=a[0];","sha256":"6cba622c26650b7eeca9fa7a567c2be010a62d00b504249dcb8a4a7a1a574642","role":"transformed_entry"},{"path":"sibling.mjs","bytes_utf8":"Array.prototype.push=function(){this[0]=9;};","sha256":"56657fdd064cb0dea400c9f189a98a138e2eb0f41d6d8def5b9f89360f009c11","role":"untransformed_companion"},{"path":"root.mjs","bytes_utf8":"import './entry.mjs'; import './sibling.mjs';","sha256":"879882e36eff4c2b53982981b8aa7a68e1fd2fbac3d4727acc8117db80cc63cb","role":"untransformed_companion"},{"path":"driver.mjs","bytes_utf8":"await import('./root.mjs');\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"fbf6d35725a19097114ce1c6c5b20be3ab4b2d3f125ac83f002aa6c1fc765710","role":"untransformed_companion"}],"kind":"FIXED_MODULE_GRAPH","import_request_order":["driver.mjs","root.mjs","entry.mjs starts and suspends at await","sibling.mjs","entry.mjs resumes"],"evaluation_order":["driver requests root","root import order entry then sibling","entry creates a and suspends at await","sibling installs push","entry resumes and calls push","root import completes","driver reports answer"],"driver":{"path":"driver.mjs","bytes_utf8":"await import('./root.mjs');\nconsole.log(JSON.stringify({answer:globalThis.answer,pid:process.pid}));\n","sha256":"fbf6d35725a19097114ce1c6c5b20be3ab4b2d3f125ac83f002aa6c1fc765710","role":"untransformed_companion"}}},
  {"id":"FN-REINVOKE","parent":"FN-REINVOKE","source":"const a=[1,2];function f(){const r=a[0];a.reverse();return r;}f();globalThis.answer=f();","hash":"f7a732b61df63c988eec68eef4dfc9906129b60dbb33f74d1bfdf3dd568a1030","goal":"script","answer":2,"selector":{"kind":"initializer_of_r_in_reinvoked_function","expression":"a[0]","source_span":[35,39],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"CallExpression","initializer_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"FORIN-INDEX","parent":"FORIN-INDEX","source":"const a=[1,2];for(a[0] in {k:1}){}globalThis.answer=a[0];","hash":"f7e44001bc3381802c895afbc97d4eb7c3cb6859e0b22c7c94af534f15ae6df5","goal":"script","answer":"k","selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[52,56],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"FOROF-LENGTH","parent":"FOROF-LENGTH","source":"const a=[1,2];for(a.length of [0]){}globalThis.answer=a[0];","hash":"bb7b210eb8cb27ca0cbe84af95161dad46d1c5abecc67554c88813c2a11954b2","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[54,58],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"GENERATOR","parent":"GENERATOR","source":"const a=[1,2];function* g(){while(true){yield a[0];a.reverse();}}const it=g();it.next();globalThis.answer=it.next().value;","hash":"5923bc9a1c5625f493200baba39c98c5dbee5b58006d2df853520242a978d7c7","goal":"script","answer":2,"selector":{"kind":"yield_argument_in_g","expression":"a[0]","source_span":[46,50],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression","yield_argument_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"GETTER-ARRAYPROTO-INDEX-READ","parent":"GETTER-ARRAYPROTO-INDEX-READ","source":"Object.defineProperty(Array.prototype, \"5\", { get() { this[0] = 9; return 0; }, configurable: true }); const a = [1, 2]; a[5]; globalThis.answer = a[0];","hash":"52550131b7666a333b969464f6c688b1de1b3b1696806e8e9b28522a422736f3","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[147,151],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"GETTER-OBJECTPROTO-INDEX-READ","parent":"GETTER-OBJECTPROTO-INDEX-READ","source":"const a=[1,2];Object.defineProperty(Object.prototype,\"2\",{get(){this[0]=9;return 7;},configurable:true});a[2];globalThis.answer=a[0];","hash":"7e3255a5e8e7c41b4480df9ea84ea9e247c9e63c494fe8634da2b407837d0fe1","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[128,132],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"LABELED-CONTINUE","parent":"LABELED-CONTINUE","source":"const a=[1,2];let k=0;outer:do{globalThis.answer=a[0];a.reverse();k++;}while(k<2);","hash":"9b8682960de89cd09629776d6b3d9ccaff8987aad8c55f774af8ed529319ae11","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[49,53],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"LABELED-CONTINUE--TAKEN-OUTER-CONTINUE","parent":"LABELED-CONTINUE","source":"const a = [1, 2];\nlet iterations = 0;\nlet transfers = 0;\nlet tail = 0;\nouter: do {\n  globalThis.answer = a[0];\n  a.reverse();\n  iterations++;\n  for (let inner = 0; inner < 1; inner++) {\n    transfers++;\n    continue outer;\n  }\n  tail++;\n} while (iterations < 2);\nglobalThis.iterations = iterations;\nglobalThis.transfers = transfers;\nglobalThis.tail = tail;\n","hash":"044b2eac7d2fa3119cd9d0da131be6fa3cd5dcd62cc119ba703b81a5f5dd8006","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","source_span":[105,109],"expression":"a[0]","expected_type":"MemberExpression","member_indices":[0],"base_identifier":"a"},"expected":{},"graph":{"kind":"NO_MODULE_GRAPH"},"observations":{"answer":2,"iterations":2,"transfers":2,"tail":0},"special":"continue"},
  {"id":"LOOP-read-then-reverse","parent":"LOOP-read-then-reverse","source":"const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a.reverse();}","hash":"ff6fdcb93d7a91f5d44244641e49c0dd70f3a18490aaecc18bc52021b3ffa770","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[53,57],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"MAP-ARRAY-PARAM","parent":"MAP-ARRAY-PARAM","source":"const a=[1,2];a.map(function(v,i,arr){arr[0]=9;});globalThis.answer=a[0];","hash":"2969c45eaf2529e62f7fdba2f7e29ae646dbb1b7a81025949a38775eb2aa5d17","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[68,72],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"METHOD-GETTER","parent":"METHOD-GETTER","source":"Object.defineProperty(Array.prototype,'slice',{get(){this[0]=6;return function(){};},configurable:true});const a=[1,2];a.slice();globalThis.answer=a[0];","hash":"4079d0d9fc2da294f55783b2701da71fd2ace690074850b19323baa4d56327f5","goal":"script","answer":6,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[147,151],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"METHOD-REBIND","parent":"METHOD-REBIND","source":"const replacement=function(){this[0]=6;};Array.prototype.slice=replacement;const a=[1,2];a.slice();globalThis.answer=a[0];","hash":"dc05654bc1a38074ebdd7256d2736ffe8a6f1ff3c6f5fae85004b0cc17ed450c","goal":"script","answer":6,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[117,121],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"OWNREAD-PATTERN-DECLARATOR","parent":"OWNREAD-PATTERN-DECLARATOR","source":"const [b] = [5, 6]; globalThis.answer = b[0] === undefined ? 9 : b[0];","hash":"276df039193bde28da5794c23ce4507d33fbe2ccf5a41a82967ba11fcf814d62","goal":"script","answer":9,"selector":{"kind":"pattern_binding_reads","expression":"b[0]","source_spans":[[40,44],[65,69]]},"expected":{"rhs_type":"ConditionalExpression","protected_read_count":2},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PATTERN-DEFAULT-INDEX","parent":"PATTERN-DEFAULT-INDEX","source":"const a=[1,2];[a[0]=9]=[];globalThis.answer=a[0];","hash":"52bcc574ee12e53ba5631982c2dd8ad0e9f9e5ae2367795d4426bd0951ab68a6","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[44,48],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PATTERN-INDEX","parent":"PATTERN-INDEX","source":"const a=[1,2];[a[0]]=[5];globalThis.answer=a[0];","hash":"27325ec9f91fb03aa7b48c66081f205d4677345af871b016c7b87da3b924917a","goal":"script","answer":5,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[43,47],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PATTERN-LENGTH","parent":"PATTERN-LENGTH","source":"const a=[1,2];[a.length]=[0];globalThis.answer=a[0];","hash":"2b157774e79cc26212c6f2c35ef47b389a283fc5de7e675d19d2919255642ea1","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[47,51],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PATTERN-OBJ-LENGTH","parent":"PATTERN-OBJ-LENGTH","source":"const a=[1,2];({x:a.length}={x:0});globalThis.answer=a[0];","hash":"b6c64069e8d5874bc22929df80ca6f1bd3ddd783086c6d89bcd6939bd6f645bf","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[53,57],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PATTERN-REST-INDEX","parent":"PATTERN-REST-INDEX","source":"const a=[1,2];[...a[0]]=[5];globalThis.answer=a[0][0];","hash":"3f7156ffa947fc09dc1daf9710c784d7a08a4edf4e5ba9bd4e6db73fdb1ed4e5","goal":"script","answer":5,"selector":{"kind":"answer_assignment_rhs","expression":"a[0][0]","source_span":[46,53],"binding_name":"a","computed_indices":[0,0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"POP-POP","parent":"POP-POP","source":"const a=[1,2];a.pop();a.pop();globalThis.answer=a[0];","hash":"2a7dac46225c59d4b206ebf6b12a79728e8148c4a9b2beed63dbf9a3ed2fc353","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[48,52],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-ALIAS-ASSIGN","parent":"PROTO-ALIAS-ASSIGN","source":"const P = Array.prototype; P.push = function () { this[0] = 9; }; const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"04a4611756eac228b3bb7eb64de253e3d99b903d4f3d9c29f78cd1088e540fe3","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[115,119],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-ANNEXB-DEFINE-SETTER","parent":"PROTO-ANNEXB-DEFINE-SETTER","source":"Array.prototype.__defineSetter__(\"2\",function(v){this[0]=9;});const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"3ddf6a89f3f27d8e17e621d475e00342e5ac723e2cbaa50b5e4d297420e70287","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[104,108],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-COMPUTED-DUNDER-PROTO-SWAP","parent":"PROTO-COMPUTED-DUNDER-PROTO-SWAP","source":"const a = [1, 2]; const k = '__proto__'; a[k] = { push: this.Array.prototype.shift }; a.push(3); globalThis.answer = a[0];","hash":"1c41b0c1be093560d78865b8d5d51bec26c25fef27077aeb8fa4fb642193005d","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[117,121],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-DUNDER-PROTO","parent":"PROTO-DUNDER-PROTO","source":"[].__proto__.push=function(){this[0]=9;};const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"2d68c0cea7c8b7eb187698e83afe8137b67b5e660277794e18cc40bc6a2367c3","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[83,87],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-FUNCTION-CONSTRUCTOR","parent":"PROTO-FUNCTION-CONSTRUCTOR","source":"Function(\"Array.prototype.push=function(){this[0]=9}\")();const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"d472759a083487c46f5e59cae083c078821b317afbe2c275ac9d3d91d55deaf6","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[99,103],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-GETPROTOTYPEOF","parent":"PROTO-GETPROTOTYPEOF","source":"Object.getPrototypeOf([]).push = function () { this[0] = 9; }; const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"0f8bdf989dc5a59d1de3c83c8039b3ba141dd67456aa3f86933c8b3598c756e7","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[112,116],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-GLOBALTHIS-PATH","parent":"PROTO-GLOBALTHIS-PATH","source":"globalThis.Array.prototype.push = function () { this[0] = 9; }; const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"b783fd6bfe6dc8d7aa2e137f8f74c3dc4951eb261d3bc761137846f2a1a2bb45","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[113,117],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-INDIRECT-EVAL","parent":"PROTO-INDIRECT-EVAL","source":"(0,eval)(\"Array.prototype.push=function(){this[0]=9}\");const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"3f27f4627adadc4eb17158d8edf05a0f194a4d17d6a296fe4061363ffa902273","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[97,101],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-JOIN-DEFINE","parent":"PROTO-JOIN-DEFINE","source":"Object.defineProperty(Array.prototype,'join',{value:function(){this[0]=7;}});const a=[1,2];a.join();globalThis.answer=a[0];","hash":"64727fae4bf67af058094a796934af03ba3ebea3fc3617f82fbf698ad6361804","goal":"script","answer":7,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[118,122],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-LITERAL-DUNDER-PROTO-SWAP","parent":"PROTO-LITERAL-DUNDER-PROTO-SWAP","source":"const a = [1, 2]; a.__proto__ = { push: this.Array.prototype.shift }; a.push(3); globalThis.answer = a[0];","hash":"2147f8c5360b1238a68af94c1c64ab37c7c74847a17ffa39705777093b216bbf","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[101,105],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-OBJECT-ASSIGN","parent":"PROTO-OBJECT-ASSIGN","source":"Object.assign(Array.prototype, { push() { this[0] = 9; } }); const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"22b83ea567785139e31dfdaa44fefd56f4be4f5b35aa7a582415f18da4f6d9e5","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[110,114],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-PARAMETER-WRITE","parent":"PROTO-PARAMETER-WRITE","source":"function alter(p){p.push=function(){this[0]=9;};}alter(Array.prototype);const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"57351a84cf95a3dd5dfbadd147eb5b8241e660b58ee786f7f0115b4adf86623d","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[114,118],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-PUSH","parent":"PROTO-PUSH","source":"Array.prototype.push=function(){this[0]=9;};const a=[1,2];a.push(3);globalThis.answer=a[0];","hash":"a8298fec21d48ddf378b58929ce31042489cb5de2f9c9e32057f901fce2c84cc","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[86,90],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-REFLECT-SET","parent":"PROTO-REFLECT-SET","source":"Reflect.set(Array.prototype, \"push\", function () { this[0] = 9; }); const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"6a5d2c7c3f3a15af9e5e38d8a0e92cb220e052e8647cb1a39053bf6df3b0ef53","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[117,121],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"PROTO-SLICE","parent":"PROTO-SLICE","source":"Array.prototype.slice=function(){this.reverse();};const a=[1,2];a.slice();globalThis.answer=a[0];","hash":"d5afe1f042e9b8c88ab5a6f97b8cc5e99abee43460b9861e96d8373d151a9f4e","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[92,96],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REDUCE-ARGUMENTS","parent":"REDUCE-ARGUMENTS","source":"const a = [1, 2]; a.reduce(function (acc) { arguments[3][0] = 9; return acc; }, 0); globalThis.answer = a[0];","hash":"27250890c8dbc9ebe6adbfbaba7339bc80832e4b5960fcb055f6e27a99516e10","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[104,108],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REDUCE-ARRAY-PARAM","parent":"REDUCE-ARRAY-PARAM","source":"const a=[1,2];a.reduce((acc,v,i,arr)=>{arr[0]=9;return acc;},0);globalThis.answer=a[0];","hash":"6671f8c3cf2e455d5f5435f39eaf6aae1b937910c314b4b5ebf9554a85bb6d42","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[82,86],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REEXEC-CLASSEXPR-POP","parent":"REEXEC-CLASSEXPR-POP","source":"const a=[1,2];const C=class{x=a[1];};new C();a.pop();globalThis.answer=new C().x;","hash":"96e4be906ae9ccbd9d319a4da10cb8da10ed7b5ce2cba7674b4ad425c7a60f20","goal":"script","answer":{"$undefined":true},"selector":{"kind":"non_static_class_field_x_value","expression":"a[1]","source_span":[30,34],"binding_name":"a","computed_indices":[1]},"expected":{"protected_read_replacement":"MemberExpression","literal_value":null,"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REEXEC-CLASSFIELD-DIRECT-SAME","parent":"REEXEC-CLASSFIELD-DIRECT-SAME","source":"const a=[1,2];class C{x=a[0];}a[0]=9;globalThis.answer=new C().x;","hash":"5094e26ae19a65415a8eae8ffebfb2f810793aeb9715e60099bbc24341821abc","goal":"script","answer":9,"selector":{"kind":"non_static_class_field_x_value","expression":"a[0]","source_span":[24,28],"binding_name":"a","computed_indices":[0]},"expected":{"protected_read_replacement":"MemberExpression","literal_value":null,"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REEXEC-CLASSFIELD-P05","parent":"REEXEC-CLASSFIELD-P05","source":"const a=[1,2];class C{x=a[0];}a.reverse();globalThis.answer=new C().x;","hash":"0ef559c95be77c3b29fc65e23c36de8d0f058889276cc195c3bf21526bbe46d3","goal":"script","answer":2,"selector":{"kind":"non_static_class_field_x_value","expression":"a[0]","source_span":[24,28],"binding_name":"a","computed_indices":[0]},"expected":{"protected_read_replacement":"MemberExpression","literal_value":null,"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REEXEC-CLASSFIELD-REINSTANTIATE","parent":"REEXEC-CLASSFIELD-REINSTANTIATE","source":"const a=[1,2];class C{x=a[0];}new C();a[0]=9;globalThis.answer=new C().x;","hash":"893d6a7fefb8f63eee638064efe5204ddddc3e64cd9dc204dc8d69dd6c4d9536","goal":"script","answer":9,"selector":{"kind":"non_static_class_field_x_value","expression":"a[0]","source_span":[24,28],"binding_name":"a","computed_indices":[0]},"expected":{"protected_read_replacement":"MemberExpression","literal_value":null,"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REEXEC-FORIN-BODY","parent":"LOOP-read-then-reverse","source":"const a=[1,2];for(const k in {x:1,y:1}){globalThis.answer=a[0];a.reverse();}","hash":"2961722411dba0355a4c32868bd7f321b86667767027e7f865279cd8c3b50a10","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[58,62],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"},"special":"ordered"},
  {"id":"REEXEC-FOROF-BODY","parent":"LOOP-read-then-reverse","source":"const a=[1,2];for(const k of [0,1]){globalThis.answer=a[0];a.reverse();}","hash":"abde8938427c39134ab81f5bf0ad1779482915cf94d9d47b7fdf308590d6161f","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[54,58],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"},"special":"ordered"},
  {"id":"REEXEC-FUNCTIONEXPR","parent":"FN-REINVOKE","source":"const a=[1,2];const f=function(){const r=a[0];a.reverse();return r;};f();globalThis.answer=f();","hash":"5fee2a9bcd0aefcc712ad16c5b987adf02e04c77dc18b63b1027fc2ee4b4f8d2","goal":"script","answer":2,"selector":{"kind":"initializer_of_r_in_reinvoked_function","expression":"a[0]","source_span":[41,45],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"CallExpression","initializer_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"},"special":"ordered"},
  {"id":"REEXEC-PRIVATEFIELD-SAME","parent":"REEXEC-PRIVATEFIELD-SAME","source":"const a=[1,2];class C{#x=(globalThis.answer=a[0]);}a[0]=9;new C();","hash":"e513e25936948556e26c544eb48badb563a8751aa5cd602add87ab4cc73e59e8","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[44,48],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REEXEC-STATICBLOCK-LATER-WRITE","parent":"REEXEC-STATICBLOCK-LATER-WRITE","source":"const a=[1,2];class C{static {globalThis.answer=a[0];}}a[0]=9;","hash":"5c69f5f0edd0b69618548505185daa751dad47700d04ac655de07eff0eda9748","goal":"script","answer":1,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[48,52],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":["MemberExpression","NumericLiteral"],"literal_value":1},"graph":{"kind":"NO_MODULE_GRAPH"},"special":"ordered"},
  {"id":"REG-FN-DIRECT-SAME","parent":"REG-FN-DIRECT-SAME","source":"const a=[1,2];function f(){const r=a[0];a[0]=9;return r;}f();globalThis.answer=f();","hash":"06e102ca9da12e31c122a47e8974f8af526dec3f9b2d4e862783b13f2dedfd75","goal":"script","answer":9,"selector":{"kind":"initializer_of_r_in_reinvoked_function","expression":"a[0]","source_span":[35,39],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"CallExpression","initializer_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REG-LENGTH-FILL-NEG","parent":"REG-LENGTH-FILL-NEG","source":"const a=[1,2,3];a.length=2;a.fill(9,-1);globalThis.answer=a[1];","hash":"a0f92d4e1241a5f5d487d37abd56a6941274236e946f037257f5c0af50974ee1","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[58,62],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REG-LENGTH-POP","parent":"REG-LENGTH-POP","source":"const a=[1,2];a.length=1;a.pop();globalThis.answer=a[0];","hash":"a6fe223a9be72c279964ce82035fe147d2f146d4ec9c94b2055ddced194e1c90","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[51,55],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REG-LOOP-DIRECT-SAME","parent":"REG-LOOP-DIRECT-SAME","source":"const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a[0]=9;}","hash":"e3091b7f8eb0859b439435929866207287ab1ed46dcbd89d528f6a0f8300811e","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[53,57],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REG-LOOP-UPDATE","parent":"REG-LOOP-UPDATE","source":"const a=[1,2];for(let i=0;i<2;i++){globalThis.answer=a[0];a[0]++;}","hash":"fb220e0bee75a22169f3a6c3d3d931d25eeae058997059cd5bdfd5c12e66b530","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[53,57],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REG-WRITE-THEN-SPLICE-NEG","parent":"REG-WRITE-THEN-SPLICE-NEG","source":"const a=[1,2,3];a.length=2;a.splice(-1);globalThis.answer=a[1];","hash":"e148729b096a43a188e34002b240906da3d8d14fb215553ccfae922e27459fdb","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[58,62],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REG-WRITE-THEN-SPLICE-NEG--OWN-INDEX-GROWTH-NEGATIVE-END","parent":"REG-WRITE-THEN-SPLICE-NEG","source":"const a = [1, 2];\na[3] = 4;\nglobalThis.lengthAfterCreation = a.length;\nglobalThis.createdValue = a[3];\na.fill(9, 0, -1);\nglobalThis.answer = a[1];\n","hash":"9ec7be048cdb934d50938f8b42a51872b17e40ef843e0cae6753556e95eebf11","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","source_span":[141,145],"expression":"a[1]","expected_type":"MemberExpression","member_indices":[1],"base_identifier":"a"},"expected":{},"graph":{"kind":"NO_MODULE_GRAPH"},"observations":{"answer":9,"lengthAfterCreation":4,"createdValue":4},"special":"growth"},
  {"id":"SETTER-ARRAYPROTO-AFTER-POP-WRITE","parent":"SETTER-ARRAYPROTO-AFTER-POP-WRITE","source":"const a=[1,2];Object.defineProperty(Array.prototype,\"1\",{set(v){this[0]=9;},configurable:true});a.pop();a[1]=7;globalThis.answer=a[0];","hash":"9f6ce2f279a601dad42a95d194a2312dbc6f8aa969c29ff79ccac9d48cd6a61a","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[129,133],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SETTER-ARRAYPROTO-INDEX-WRITE","parent":"SETTER-ARRAYPROTO-INDEX-WRITE","source":"Object.defineProperty(Array.prototype, \"5\", { set(v) { this[0] = 9; }, configurable: true }); const a = [1, 2]; a[5] = 3; globalThis.answer = a[0];","hash":"ee35479c3ef46da7298f1bb036e51e288bd99e556e06e5627c77a136a3c1dbd7","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[142,146],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SETTER-OBJECTPROTO-INDEX-WRITE","parent":"SETTER-OBJECTPROTO-INDEX-WRITE","source":"Object.defineProperty(Object.prototype, \"5\", { set(v) { this[0] = 9; }, configurable: true }); const a = [1, 2]; a[5] = 3; globalThis.answer = a[0];","hash":"aa8da8a8578faa6ff9e53ec9573b76ea0652c7bd7b5954db6b6f21800ad6ff8e","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[143,147],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SETTER-OBJECTPROTO-PUSH","parent":"SETTER-OBJECTPROTO-PUSH","source":"Object.defineProperty(Object.prototype, \"2\", { set(v) { this[0] = 9; }, configurable: true }); const a = [1, 2]; a.push(3); globalThis.answer = a[0];","hash":"e73fb1f763dc4932381fc4d1a0034ac664f6fcd5d24bb9b18d8cdb9c4c3bf00a","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[144,148],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SPECIES-ALIAS-CONSTRUCTOR-GETTER","parent":"SPECIES-ALIAS-CONSTRUCTOR-GETTER","source":"const P = Array.prototype; Object.defineProperty(P, \"constructor\", { get() { this[0] = 9; return Array; }, configurable: true }); const a = [1, 2]; a.slice(); globalThis.answer = a[0];","hash":"90d26f6b514c939941640aaa456356ae41cccb3f350b6da4d4b8af89c45bade1","goal":"script","answer":9,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[179,183],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SPECIES-GETTER","parent":"SPECIES-GETTER","source":"Object.defineProperty(Array.prototype,'constructor',{get(){this[0]=8;return Array;},configurable:true});const a=[1,2];a.slice();globalThis.answer=a[0];","hash":"9da51384f6590dccb37a72fe54547001269dc764366873b4bfbbc34e06986a17","goal":"script","answer":8,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[146,150],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SPLICE-THEN-POP","parent":"SPLICE-THEN-POP","source":"const a=[1,2];a.splice(1);a.pop();globalThis.answer=a[0];","hash":"beef0384c10f889a4191b1b84b09d1570c76748560f66aea9e0576915ec8ef36","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[52,56],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SWITCH-LOOP","parent":"SWITCH-LOOP","source":"const a=[1,2];for(let i=0;i<2;i++){switch(0){case 0:globalThis.answer=a[0];a.reverse();}}","hash":"510f4ac273fa146987d228a09398b34f05b17ef6b5e59c020159d3d7d63dd18e","goal":"script","answer":2,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[70,74],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"SYMBOL-SPECIES-GETTER","parent":"SYMBOL-SPECIES-GETTER","source":"Object.defineProperty(Array.prototype,'constructor',{get(){Array.saved=this;return Array;},configurable:true});Object.defineProperty(Array,Symbol.species,{get(){this.saved[0]=8;return Array;},configurable:true});const a=[1,2];a.slice();globalThis.answer=a[0];","hash":"82e0a7b4b1f2ccf3cab151ea7a6dbb801c467edc63956efb924fd112c174b6be","goal":"script","answer":8,"selector":{"kind":"answer_assignment_rhs","expression":"a[0]","source_span":[254,258],"binding_name":"a","computed_indices":[0]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"WHILE-read-then-pop","parent":"WHILE-read-then-pop","source":"const a=[1,2];let n=0;while(n<2){globalThis.answer=a[1];a.pop();n++;}","hash":"fd3797f22c40a8d74d625517022aa1f89e524bc20fde0aaf9348d0bfedff5cf6","goal":"script","answer":{"$undefined":true},"selector":{"kind":"answer_assignment_rhs","expression":"a[1]","source_span":[51,55],"binding_name":"a","computed_indices":[1]},"expected":{"answer_rhs_type":"MemberExpression"},"graph":{"kind":"NO_MODULE_GRAPH"}},
  {"id":"REEXEC-PRIVATEFIELD-SAME--RETAINED-ORIGINAL-PRIVATE-READ","parent":"REEXEC-PRIVATEFIELD-SAME","source":"const a=[1,2];class C{#x=a[0];read(){return this.#x;}}a[0]=9;globalThis.answer=new C().read();","hash":"96c57a90f289c79b93ba314a9d4b22b3e0873ab32c07beea51dc6d843b9a1469","goal":"script","answer":9,"selector":{"kind":"class_private_instance_initializer","class_identifier":"C","private_name":"x","static":false,"expression":"a[0]","source_span":[25,29],"expected_type":"MemberExpression","computed_indices":[0]},"expected":{},"graph":{"kind":"NO_MODULE_GRAPH"},"special":"private"}
];

describe("constant propagation protected program observations", () => {
  const legacyIds = new Set(["AE-AFTER-READ", "AE-ARGUMENT-WRITE", "AE-CALLBACK-SAFE", "AE-CALLBACK-WRITE", "AE-COPYWITHIN-AFFECTED", "AE-COPYWITHIN-DISJOINT", "AE-DELETE-SAME", "AE-DIRECT-DISJOINT", "AE-DIRECT-SAME", "AE-ESCAPED-ALIAS", "AE-FILL-AFFECTED", "AE-FILL-DISJOINT", "AE-LENGTH-DISJOINT", "AE-LENGTH-SHRINK", "AE-METHOD-IDENTITY", "AE-NO-MUTATION", "AE-POP-DISJOINT", "AE-POP-LAST", "AE-PROVEN-ALIAS", "AE-PUSH-DISJOINT", "AE-READONLY", "AE-REORDER-SORT", "AE-SHIFT", "AE-SPLICE-AFFECTED", "AE-SPLICE-DISJOINT", "AE-SPLICE-UNKNOWN", "AE-UNKNOWN-FUNCTION", "AE-UNKNOWN-KEY", "AE-UNKNOWN-MEMBER", "AE-UNSHIFT", "AE-UPDATE-SAME", "ALIAS-AFTER-READ-LOOP", "ARRAY-ONCE-AFTER-READ", "ARRAY-P05", "ARRAY-PUSH-THEN-NEGATIVE-BOUND", "ARROW-REINVOKE", "CALLBACK-ARGUMENT-ESCAPE", "CALLBACK-ARRAY-PARAM", "CALLBACK-ARRAY-PARAM-UNUSED", "CALLBACK-THISARG-ARRAY", "FN-REINVOKE", "FORIN-INDEX", "FOROF-LENGTH", "GENERATOR", "LABELED-CONTINUE", "LOOP-read-then-reverse", "MAP-ARRAY-PARAM", "METHOD-GETTER", "METHOD-REBIND", "PATTERN-DEFAULT-INDEX", "PATTERN-INDEX", "PATTERN-LENGTH", "PATTERN-OBJ-LENGTH", "PATTERN-REST-INDEX", "POP-POP", "PROTO-JOIN-DEFINE", "PROTO-PUSH", "PROTO-SLICE", "REDUCE-ARRAY-PARAM", "REG-FN-DIRECT-SAME", "REG-LENGTH-FILL-NEG", "REG-LENGTH-POP", "REG-LOOP-DIRECT-SAME", "REG-LOOP-UPDATE", "REG-WRITE-THEN-SPLICE-NEG", "SPECIES-GETTER", "SPLICE-THEN-POP", "SWITCH-LOOP", "SYMBOL-SPECIES-GETTER", "WHILE-read-then-pop"]);
  for (const row of selectedPrograms.filter(row => !legacyIds.has(row.id))) {
    it(`${row.id} preserves completion, bindings and selected reads`, () => {
      const record = programRecord(row);
      recordRowObservations(`PROGRAM-${row.id}`, "tests/passes/constant-propagate.test.ts", [record]);
      assertProgram(row, record);
    });
  }
});
