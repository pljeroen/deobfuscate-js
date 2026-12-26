import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { traverse, parse as parseExact } from "../../src/babel.js";
import { parse, generate, parseWithDiagnostics } from "../../src/parser.js";
import { constantPropagatePass } from "../../src/passes/constant-propagate.js";

type Mode = "script" | "module";
type CatchRow = {
  id: string;
  mode: Mode;
  source: string;
  sourceSha256: string;
  expectedAnswer: number | string;
  protectedRead: "alias" | "typeof" | "control";
};

const rows: CatchRow[] = [
  {
    id: "CATCH-P04",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; var e = 5; return a; } } globalThis.answer = main();",
    sourceSha256: "85adf0d37a67ab577d7dfbf62e3d3746d5f3243044e49ece6fd0f8b2111b549a",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-P51",
    mode: "script",
    source: "function main(q) { try { throw 3; } catch (e) { if (q) { e = 1; } else { e = 2; } var e = 's'; return typeof e; } } globalThis.answer = main(true);",
    sourceSha256: "f8f8d0fccc92fe3771b53ff66de0d49af00cf8a9b6ca3886a00c89ccc4a6f96a",
    expectedAnswer: "string",
    protectedRead: "typeof",
  },
  {
    id: "CATCH-P53",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; { var e = 7; } return a; } } globalThis.answer = main();",
    sourceSha256: "74a65dd8de8c2cc185a6889ae4f545d4c2ef72b9a7fe2d0434c02f9e096f56a8",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-R1",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; var e = 5; function h() { return a; } return h(); } } globalThis.answer = main();",
    sourceSha256: "c15fdf358fa4d30cdfab4c35b0f10e479b5ca7d2fef6960335c0479169cc6ec8",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-R2",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; for (var e = 9; false;) {} return a; } } globalThis.answer = main();",
    sourceSha256: "f627abe9414ad60617fcf45e60976454f332bbdf2379571a10677a7e83b8044e",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-R5",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; var e = 5; const g = function () { return a; }; return g(); } } globalThis.answer = main();",
    sourceSha256: "ae3f4feeb6e6543c586e154ffd1cfcd9f2f62289182f009bce4c823ab43449b3",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-R6",
    mode: "script",
    source: "function main(q) { try { throw 3; } catch (e) { if (q) { e = 1; } else { e = 2; } { var e = 's'; } return typeof e; } } globalThis.answer = main(false);",
    sourceSha256: "f94a60239b7cdc75356fcf6e50a982cd47c23aa8afa1099da87ec3cedf719bff",
    expectedAnswer: "string",
    protectedRead: "typeof",
  },
  {
    id: "CATCH-R7",
    mode: "script",
    source: "try { throw 3; } catch (e) { const a = e; var e = 5; globalThis.answer = a; }",
    sourceSha256: "c5e0a9ceb448111e25082899efe7378b7f1ebc2205790ddfac19ef9dd6912a1a",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-S1",
    mode: "script",
    source: "\"use strict\"; function main() { try { throw 3; } catch (e) { const a = e; var e = 5; return a; } } globalThis.answer = main();",
    sourceSha256: "d774ce9b1f0beb2b9472e679f4fd0f26284dc1b0b7d875c91f5d2f2ac11e7d1f",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-S2",
    mode: "module",
    source: "export function main() { try { throw 3; } catch (e) { const a = e; var e = 5; return a; } } globalThis.answer = main();",
    sourceSha256: "c62b2b8800cc30beaf0665764e006a90617482b111c02e8a72646f12d828495d",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-S3",
    mode: "script",
    source: "\"use strict\"; function main(q) { try { throw 3; } catch (e) { if (q) { e = 1; } else { e = 2; } var e = 's'; return typeof e; } } globalThis.answer = main(true);",
    sourceSha256: "e7eb4a00a70fd433c9cf9fecea228b780e62953533694146ee8518d77be7c915",
    expectedAnswer: "string",
    protectedRead: "typeof",
  },
  {
    id: "CATCH-FORIN-VAR",
    mode: "script",
    source: "function main(){try{throw 3;}catch(e){const a=e;for(var e in {k:1}){}return a;}}globalThis.answer=main();",
    sourceSha256: "77dd92b6d6b732aa57089341729de495d8bc61ef6ecb6770339f662b20074c80",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-FORIN-VAR-TYPEOF",
    mode: "script",
    source: "function main(q){try{throw 3;}catch(e){if(q){e=1;}else{e=2;}for(var e in {k:1}){}return typeof e;}}globalThis.answer=main(true);",
    sourceSha256: "40210af96d56e86732707cf6864eb42b8fd8df3c6c6c9fc70e43ab3af7096433",
    expectedAnswer: "string",
    protectedRead: "typeof",
  },
  {
    id: "CATCH-FORIN-VAR-STRICT",
    mode: "script",
    source: "\"use strict\";function main(){try{throw 3;}catch(e){const a=e;for(var e in {k:1}){}return a;}}globalThis.answer=main();",
    sourceSha256: "7a326d9ebdf81caab2cae03914f47addc6cd1059ea9cb31cbf3918d10ee9408d",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-FORIN-VAR-MODULE",
    mode: "module",
    source: "export function main(){try{throw 3;}catch(e){const a=e;for(var e in {k:1}){}return a;}}globalThis.answer=main();",
    sourceSha256: "1080d2ef55bc292bdb0e1e2a09e45036711537b711037ddc6700c7338351ad0f",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-FORIN-PATTERN",
    mode: "script",
    source: "function main(){try{throw 3;}catch(e){const a=e;for(var {e} in {k:1}){}return a;}}globalThis.answer=main();",
    sourceSha256: "41ff2aa231631771391a7c952b946bcb251574da910fc44e0bdc02e0b8ba6d10",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-FOROF-VAR",
    mode: "script",
    source: "function main(){try{throw 3;}catch(e){const a=e;for(var e of [\"x\"]){}return a;}}globalThis.answer=main();",
    sourceSha256: "6b1d032cab296e1a50c2a30368401bb4670ac7602aedd8b3ed8b1f76ce737917",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-FOROF-VAR-TYPEOF",
    mode: "script",
    source: "function main(q){try{throw 3;}catch(e){if(q){e=1;}else{e=2;}for(var e of [\"x\"]){}return typeof e;}}globalThis.answer=main(true);",
    sourceSha256: "e3886c7717075a34f4f07ba27a90003c8fd5a6f8d0ff81ece5fe287430f55228",
    expectedAnswer: "string",
    protectedRead: "typeof",
  },
  {
    id: "CATCH-FOROF-PATTERN",
    mode: "script",
    source: "function main(){try{throw 3;}catch(e){const a=e;for(var {e} of [{e:5}]){}return a;}}globalThis.answer=main();",
    sourceSha256: "5805e1f448332e37e6c2caee32f89314d2127b3ee0e042bfd2007e4c5ee56667",
    expectedAnswer: 3,
    protectedRead: "alias",
  },
  {
    id: "CATCH-CTRL-NO-INIT",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; var e; return a; } } globalThis.answer = main();",
    sourceSha256: "cde91a4f7f6617f352eec375d5af1148d9cca43c97f281214b7aca035b171101",
    expectedAnswer: 3,
    protectedRead: "control",
  },
  {
    id: "CATCH-CTRL-PLAIN-ASSIGNMENT",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; e = 5; return a; } } globalThis.answer = main();",
    sourceSha256: "93004585a0568e920f179403ca9d9e69753ce032e44fbff65c3ebddb9b8097cc",
    expectedAnswer: 3,
    protectedRead: "control",
  },
  {
    id: "CATCH-CTRL-INVOKE-BEFORE-WRITE",
    mode: "script",
    source: "function main() { try { throw 3; } catch (e) { const a = e; const g = () => a; const before = g(); var e = 5; return before; } } globalThis.answer = main();",
    sourceSha256: "c2cc6da53cba28c08f51408b965027d8a60daf62cdc5a3494e64e9acff6b2c26",
    expectedAnswer: 3,
    protectedRead: "control",
  },
{"id":"CATCH-P04--MULTI-DECLARATOR-INITIALIZER","mode":"script","source":"function main() { try { throw 3; } catch (e) { const a = e; var x = 1, e = 5; return a; } } globalThis.answer = main();","sourceSha256":"fa95d45671cb9cfa0c09532f6a1b8e43ce02e72335283637633a506b04c34ef3","expectedAnswer":3,"protectedRead":"alias"},
{"id":"CATCH-P04--DESTRUCTURING-INITIALIZER","mode":"script","source":"function main() { try { throw 3; } catch (e) { const a = e; var { e } = { e: 5 }; return a; } } globalThis.answer = main();","sourceSha256":"b482b779d3becaae13021ac87f90a20e85964fdda16241f78e70b5ad0dcea4b3","expectedAnswer":3,"protectedRead":"alias"},
{"id":"CATCH-P04--ARRAY-PATTERN-INITIALIZER","mode":"script","source":"function main() { try { throw 3; } catch (e) { const a = e; var [e] = [5]; return a; } } globalThis.answer = main();","sourceSha256":"587667a579f500fac57e2faf8e44d9d6d0bef5836e413565cde1502304a0ef9e","expectedAnswer":3,"protectedRead":"alias"},
{"id":"CATCH-P04--DEFAULT-LEAF-INITIALIZER","mode":"script","source":"function main() { try { throw 3; } catch (e) { const a = e; var { e = 5 } = {}; return a; } } globalThis.answer = main();","sourceSha256":"fd4a795892b63f5a06d0ee775cde8579cea2d6a7cfe13a513ede15448576d7fb","expectedAnswer":3,"protectedRead":"alias"},
{"id":"CATCH-P04--REST-LEAF-INITIALIZER","mode":"script","source":"function main() { try { throw 3; } catch (e) { const a = e; var [...e] = [5]; return a; } } globalThis.answer = main();","sourceSha256":"f4e92f08fe9eba5eeb036afa93fac3321b55be652ec4b0c5905042a78d02c69e","expectedAnswer":3,"protectedRead":"alias"}
];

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

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function transform(source: string): { ast: ReturnType<typeof parse>; code: string } {
  const ast = parse(source);
  constantPropagatePass.run(ast);
  return { ast, code: generate(ast) };
}

function observe(source: string, mode: Mode): any {
  if (mode === "module") {
    const uuid = randomUUID();
    const argv = ["--input-type=module", "--eval", `${source}\nprocess.stdout.write(JSON.stringify(globalThis.answer));`];
    const result = spawnSync(process.execPath, argv, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.signal || !result.pid) throw new Error(`module process failure: ${String(result.error ?? result.signal)}`);
    const metadata = { context_id: `proc:${result.pid}:${uuid}`, pid: result.pid, argv, cwd: process.cwd(), stdout: result.stdout, stderr: result.stderr, status: result.status };
    if (result.status !== 0) return { ...metadata, observation: { completion: "throw", error: result.stderr } };
    return { ...metadata, observation: { completion: "normal", answer: JSON.parse(result.stdout) } };
  }
  const context = vm.createContext({});
  const contextId = `vm:${randomUUID()}`;
  try {
    new vm.Script(source).runInContext(context, { timeout: 1000 });
    return { context_id: contextId, pid: process.pid, observation: { completion: "normal", answer: context.answer } };
  } catch (error) {
    return { context_id: contextId, pid: process.pid, observation: { completion: "throw", error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) } };
  }
}

function protectedReadFacts(ast: ReturnType<typeof parse>, kind: CatchRow["protectedRead"]): any[] {
  if (kind === "control") return [];
  const found: any[] = [];
  traverse(ast, {
    VariableDeclarator(path: any) {
      if (kind !== "alias" || path.node.id.type !== "Identifier" || path.node.id.name !== "a") return;
      const init = path.get("init");
      const owner = path.findParent((p: any) => p.isCatchClause());
      const binding = init.isIdentifier() ? init.scope.getBinding(init.node.name) : null;
      found.push({ type: init.node?.type ?? null, name: init.node?.name ?? null, catch_binding: !!owner && binding?.identifier === owner.node.param, alias_declaration: path.parentPath.node.kind });
    },
    UnaryExpression(path: any) {
      if (kind !== "typeof" || path.node.operator !== "typeof") return;
      const argument = path.get("argument");
      const owner = path.findParent((p: any) => p.isCatchClause());
      const binding = argument.isIdentifier() ? argument.scope.getBinding(argument.node.name) : null;
      found.push({ type: path.node.type, operator: path.node.operator, argument_type: argument.node.type, name: argument.node.name ?? null, catch_binding: !!owner && binding?.identifier === owner.node.param });
    },
  });
  return found;
}
function protectedReadPresent(ast: ReturnType<typeof parse>, kind: CatchRow["protectedRead"]): boolean {
  if (kind === "control") return true;
  const found = protectedReadFacts(ast, kind);
  return found.length === 1 && found[0].name === "e" && found[0].catch_binding === true
    && (kind === "alias" ? found[0].type === "Identifier" && found[0].alias_declaration === "const" : found[0].type === "UnaryExpression" && found[0].operator === "typeof" && found[0].argument_type === "Identifier");
}

function normalizedNode(value: any): any {
  if (Array.isArray(value)) return value.map(normalizedNode);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !["start", "end", "loc", "extra", "leadingComments", "trailingComments", "innerComments"].includes(key)).map(([key, child]) => [key, normalizedNode(child)]));
}
function carrierFacts(ast: ReturnType<typeof parse>): any {
  const catches: any[] = [];
  traverse(ast, { CatchClause(path: any) {
    const statements = path.get("body.body");
    const capture = statements.find((p: any) => p.isVariableDeclaration({ kind: "const" }) && p.node.declarations.some((d: any) => d.id.name === "a"));
    const carriers = statements.filter((p: any) => p.isVariableDeclaration({ kind: "var" }));
    const returned = statements.find((p: any) => p.isReturnStatement());
    const alias = capture?.get("declarations").find((p: any) => p.node.id.name === "a");
    const read = returned?.get("argument");
    const leaves: any[] = [];
    function visit(pattern: any): void {
      if (pattern.isIdentifier()) {
        const binding = pattern.scope.getBinding(pattern.node.name);
        leaves.push({ name: pattern.node.name, catch_binding: binding?.identifier === path.node.param });
      } else if (pattern.isObjectPattern()) pattern.get("properties").forEach((p: any) => visit(p.isRestElement() ? p.get("argument") : p.get("value")));
      else if (pattern.isArrayPattern()) pattern.get("elements").filter((p: any) => p.node).forEach(visit);
      else if (pattern.isAssignmentPattern()) visit(pattern.get("left"));
      else if (pattern.isRestElement()) visit(pattern.get("argument"));
    }
    carriers.forEach((p: any) => p.get("declarations").forEach((d: any) => visit(d.get("id"))));
    catches.push({ carriers: carriers.map((p: any) => normalizedNode(p.node)), leaves,
      ordered: !!capture && !!returned && carriers.length === 1 && capture.node.end <= carriers[0].node.start && carriers[0].node.end <= returned.node.start,
      returns_captured_alias: !!alias && !!read?.isIdentifier({ name: "a" }) && read.scope.getBinding("a")?.path === alias,
    });
  } });
  return catches;
}
// The const a declarators in a catch body whose initializer e resolves to the parameter of that CatchClause.
function capturedAliases(ast: ReturnType<typeof parse>): any[] {
  const found: any[] = [];
  traverse(ast, { VariableDeclarator(path: any) {
    const init = path.get("init"), clause = path.findParent((p: any) => p.isCatchClause());
    if (!clause || path.node.id.name !== "a" || !init.isIdentifier({ name: "e" })) return;
    if (init.scope.getBinding("e")?.identifier === clause.node.param) found.push({ alias: path, clause });
  } });
  return found;
}
// Each use that resolves to the captured alias: how many functions stand between it and the clause, and its place in its parent.
function laterUses(ast: ReturnType<typeof parse>): string[] {
  return capturedAliases(ast).flatMap(({ alias, clause }) => alias.scope.getBinding("a").referencePaths.map((use: any) =>
    `${use.getAncestry().filter((p: any) => p.isFunction() && p.isDescendant(clause)).length} functions, ${use.parent.type}.${use.key}`));
}
// Each CatchClause with parameter e: the function it stands in, and whether the returns of that function after the capture use the captured a.
function catchClausesOfE(ast: ReturnType<typeof parse>): any[] {
  const aliases = capturedAliases(ast), found: any[] = [];
  traverse(ast, { CatchClause(path: any) {
    if (path.node.param?.name !== "e") return;
    const owner = path.getFunctionParent(), alias = aliases.find(entry => entry.clause.node === path.node)?.alias, returns: boolean[] = [];
    path.traverse({ ReturnStatement(ret: any) {
      if (ret.getFunctionParent()?.node !== owner?.node || (alias && ret.node.start < alias.node.end)) return;
      const value = ret.get("argument");
      returns.push(!!alias && value.isIdentifier({ name: "a" }) && value.scope.getBinding("a")?.identifier === alias.node.id);
    } });
    found.push({ function: owner?.node.id?.name ?? null, later_returns_use_captured_a: returns });
  } });
  return found;
}
function observationMetadata(id: string): any {
  const path = process.env.CPCI_ROW_METADATA;
  return path ? JSON.parse(readFileSync(path, "utf8"))[id] : {};
}

describe("constant propagation catch-variable write visibility", () => {
  it("CATCH semantic matrix and alias/typeof controls", () => {
    const details: any[] = [];
    const actual = rows.map(row => {
      expect(sha256(row.source), `${row.id} frozen source`).toBe(row.sourceSha256);
      const sourceAst = parseExact(row.source, { sourceType: row.mode });
      expect(protectedReadPresent(sourceAst, row.protectedRead)).toBe(true);
      const before = observe(row.source, row.mode);
      expect(before.observation).toEqual({ completion: "normal", answer: row.expectedAnswer });
      const sourceParse = parseWithDiagnostics(row.source);
      expect({ whole: sourceParse.completeness, errors: sourceParse.recoveredErrors, warnings: sourceParse.warnings }).toEqual({ whole: "whole", errors: 0, warnings: [] });
      const transformed = transform(row.source);
      const after = observe(transformed.code, row.mode);
      if (row.id.includes("--")) {
        const originalCarrier = carrierFacts(sourceAst);
        expect(originalCarrier).toHaveLength(1);
        expect(originalCarrier[0].ordered).toBe(true);
        expect(originalCarrier[0].returns_captured_alias).toBe(true);
        expect(originalCarrier[0].leaves.filter((leaf: any) => leaf.name === "e")).toEqual([{ name: "e", catch_binding: true }]);
        expect.soft(carrierFacts(transformed.ast), `${row.id} evaluated carrier, binding and order`).toEqual(originalCarrier);
        const unique = [{ function: "main", later_returns_use_captured_a: [true] }];
        expect(catchClausesOfE(sourceAst), `${row.id} Source main CatchClause(e)`).toEqual(unique);
        expect.soft(catchClausesOfE(parseExact(transformed.code, { sourceType: row.mode })), `${row.id} unique main CatchClause(e) and its later return`).toEqual(unique);
      } else if (row.protectedRead === "alias") {
        const uses = laterUses(sourceAst), kept = laterUses(parseExact(transformed.code, { sourceType: row.mode }));
        expect(uses.length, `${row.id} Source uses of the captured a`).toBeGreaterThan(0);
        const lost = uses.filter(use => { const at = kept.indexOf(use); if (at >= 0) kept.splice(at, 1); return at < 0; });
        expect.soft(lost, `${row.id} later uses that no longer resolve to the captured a`).toEqual([]);
      }
      const outputParse = parseWithDiagnostics(transformed.code);
      details.push({ ...observationMetadata(row.id), parent_row_id: row.id.split("--")[0], witness_id: row.id, node_version_exact: process.version, package_lock_sha256: sha256(readFileSync(resolve(import.meta.dirname, "../../package-lock.json"),"utf8")), actual_product_module_bindings: ["src/babel.ts", "src/parser.ts", "src/passes/constant-propagate.ts", "src/passes/annex-b-linkage.ts"].map(name => { const path = realpathSync(resolve(import.meta.dirname,"../..",name)); return { path, sha256: sha256(readFileSync(path,"utf8")) }; }), protected_target_selector: row.protectedRead, protected_target_binding: protectedReadFacts(sourceAst, row.protectedRead), protected_target_observations: protectedReadFacts(transformed.ast, row.protectedRead), source: row.source, source_parse_goal: row.mode, source_parse_diagnostics: { completeness: sourceParse.completeness, recoveredErrors: sourceParse.recoveredErrors, warnings: sourceParse.warnings }, source_execution: before, source_context_id: before.context_id, transformed_execution: after, transformed_context_id: after.context_id, generated_output_utf8: transformed.code, generated_output_sha256: sha256(transformed.code), generated_output_state: "PRESENT", generated_parse_diagnostics: { completeness: outputParse.completeness, recoveredErrors: outputParse.recoveredErrors, warnings: outputParse.warnings }, product_entry: "constantPropagatePass.run", product_transform_status: "RETURNED", root: realpathSync(resolve(import.meta.dirname, "../..")), observer_sha256: sha256(readFileSync(import.meta.filename,"utf8")), node_binary: process.execPath });
      return {
        id: row.id,
        source: before.observation,
        transformed: after.observation,
        protectedReadPresent: protectedReadPresent(transformed.ast, row.protectedRead),
      };
    });
    const expected = rows.map(row => ({
      id: row.id,
      source: { completion: "normal", answer: row.expectedAnswer },
      transformed: { completion: "normal", answer: row.expectedAnswer },
      protectedReadPresent: true,
    }));
    recordRowObservations("CATCH-ROW-OBSERVATIONS", "tests/passes/constant-propagate-catch-var.test.ts", actual.map((result, index) => ({
      ...details[index],
      id: result.id,
      source_sha256: sha256(rows[index].source),
      mode: rows[index].mode,
      source_observation: result.source,
      transformed_observation: result.transformed,
      protected_read_present: result.protectedReadPresent,
    })));
    expect(actual.map(row => ({ id: row.id, source: row.source }))).toEqual(
      rows.map(row => ({ id: row.id, source: { completion: "normal", answer: row.expectedAnswer } })),
    );
    actual.forEach((result, index) => {
      expect.soft(result, rows[index].id).toEqual(expected[index]);
    });
  });
});
