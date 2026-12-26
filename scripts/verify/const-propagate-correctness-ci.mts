#!/usr/bin/env node

import { parse as parseToolSource } from "@babel/parser";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { traverse } from "../../src/babel.js";
import { generate, parseWithDiagnostics } from "../../src/parser.js";
import { constantPropagatePass } from "../../src/passes/constant-propagate.js";


type JsonObject = { [key: string]: any };
const ROOT = resolve(import.meta.dirname, "../..");
const COMMITTED_CASES_PATH = join(ROOT, "scripts/verify/const-propagate-correctness-ci.cases.json");
const ASSERTION_KINDS = ["PARSE", "DECLARATION", "SUCCESSOR_RHS", "CAPABILITY", "DIRECT", "COMPANION"] as const;
const CODE_UNIT_COMPARE = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;
const DATA = committedCases();
const CASE_AUTHORITY: Record<string, JsonObject> = Object.fromEntries(DATA.cases.map((row: JsonObject) => [row.case_id, {
  ...row, declaration: row.structural_expectations.declaration, successor_rhs: row.structural_expectations.successor_rhs,
}]));
const COMPANION_AUTHORITY: Record<string, JsonObject> = Object.fromEntries(DATA.companions.map((row: JsonObject) => [row.companion_id, {
  ...row, successor_rhs: { type: "Identifier", name: "value", value: null },
}]));
function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}


function canonicalJson(value: any): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number cannot be canonicalized");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  throw new Error(`unsupported canonical JSON value: ${typeof value}`);
}


function directContract(authority: JsonObject): JsonObject {
  return {
    source_and_candidate_oracle: authority.source_and_candidate_oracle,
    execution_envelope: authority.execution_envelope,
    candidate_equality_rule: authority.candidate_equality_rule,
    capability_binding: authority.capability_binding,
  };
}


function directContractHash(authority: JsonObject): string {
  return sha256(canonicalJson(directContract(authority)));
}


function readJson(path: string): any {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path}: manifest must be JSON (JSON is valid YAML): ${error instanceof Error ? error.message : String(error)}`);
  }
}


function resolveEvidencePath(path: string, manifestPath?: string): string {
  if (isAbsolute(path)) return resolve(path);
  if (manifestPath) {
    const beside = resolve(dirname(manifestPath), path);
    if (existsSync(beside)) return beside;
  }
  return resolve(ROOT, path);
}


function committedCases(): JsonObject {
  const manifest = requireObject(readJson(COMMITTED_CASES_PATH), "committed CI cases");
  if (manifest.schema_version !== "1.0" || !Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    throw new Error("committed CI cases: invalid inventory");
  }
  return manifest;
}


function requireCommittedCaseInventory(manifest: JsonObject, label: string): void {
  const committed = committedCases();
  requireEqual(manifest, committed, `${label}: committed manifest parity`);
}


function requireObject(value: any, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: expected object`);
  return value;
}


function requireFields(value: JsonObject, fields: readonly string[], label: string): void {
  for (const field of fields) if (!(field in value)) throw new Error(`${label}: missing ${field}`);
}


function requireEqual(actual: any, expected: any, label: string): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) throw new Error(`${label}: mismatch`);
}


function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const [command, ...rest] = argv;
  if (!command) throw new Error("missing subcommand");
  const flags: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index];
    const value = rest[index + 1];
    if (!name?.startsWith("--") || value === undefined || value.startsWith("--")) throw new Error(`invalid argument sequence near ${name ?? "<end>"}`);
    if (name.slice(2) in flags) throw new Error(`duplicate flag ${name}`);
    flags[name.slice(2)] = value;
  }
  return { command, flags };
}


function exactFlags(flags: Record<string, string>, required: string[]): void {
  const actual = Object.keys(flags).sort();
  const expected = [...required].sort();
  requireEqual(actual, expected, "flags");
}


function transform(source: string): { diagnostics: ReturnType<typeof parseWithDiagnostics>; code: string } {
  const diagnostics = parseWithDiagnostics(source);
  const ast = diagnostics.ast;
  constantPropagatePass.run(ast);
  return { diagnostics, code: generate(ast) };
}


function declarationObservation(source: string): { parse: JsonObject; declarations: JsonObject[] } {
  const parsed = parseWithDiagnostics(source);
  const declarations: JsonObject[] = [];
  traverse(parsed.ast, {
    VariableDeclarator(path: any) {
      if (!path.get("id").isIdentifier({ name: "o" })) return;
      const binding = path.scope.getBinding("o");
      const owner = path.findParent((parent: any) => parent.isFunction() || parent.isProgram());
      declarations.push({
        parent: path.parentPath.node.type,
        kind: path.parentPath.node.kind,
        bindingKind: binding?.kind ?? null,
        id: path.node.id.type,
        owner: owner?.node.type ?? null,
      });
    },
  });
  return {
    parse: {
      completeness: parsed.completeness,
      mode: parsed.mode,
      recoveredErrors: parsed.recoveredErrors,
      warnings: parsed.warnings,
      sourceType: parsed.ast.program.sourceType,
    },
    declarations,
  };
}


function successorObservation(source: string): { code: string; rhs: JsonObject[] } {
  const transformed = transform(source);
  const rhs: JsonObject[] = [];
  traverse(transformed.diagnostics.ast, {
    AssignmentExpression(path: any) {
      const left = path.node.left;
      if (left.type !== "MemberExpression" || left.computed || left.object.type !== "Identifier" || left.object.name !== "globalThis") return;
      if (left.property.type !== "Identifier" || left.property.name !== "answer") return;
      rhs.push({ type: path.node.right.type, name: path.node.right.name ?? null, value: path.node.right.value ?? null });
    },
  });
  return { code: transformed.code, rhs };
}


function capabilityProbe(source: string, authority: JsonObject, directory: string): JsonObject {
  const fixture = join(directory, `${authority.case_id}.${authority.source_sha256}${authority.extension}`);
  writeFileSync(fixture, source, { encoding: "utf8", flag: "wx" });
  const result = spawnSync(process.execPath, ["--check", fixture], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
  const artifact = {
    probe_id: "C-01-HOST-CHECK",
    fixture_path: fixture,
    fixture_sha256: sha256(readFileSync(fixture)),
    argv: [process.execPath, "--check", fixture],
    node_version_exact: process.version,
    exit_status: result.status,
    signal: result.signal,
    stdout_sha256: sha256(result.stdout ?? ""),
    stderr_sha256: sha256(result.stderr ?? ""),
  };
  if (result.error) throw new Error(`${authority.case_id}: capability probe failed: ${result.error.message}`);
  if (result.status === 0 && result.signal === null && result.stderr === "") return { result: "DIRECT_REQUIRED", artifact };
  const syntaxError = result.signal === null && result.status === 1
    && /(?:^|\n)SyntaxError: /m.test(result.stderr ?? "");
  if (syntaxError) return { result: "DIRECT_UNSUPPORTED", artifact };
  throw new Error(`${authority.case_id}: capability probe blocked with exit ${result.status}`);
}


function captureAsyncRun(source: string): string {
  const parsed = parseWithDiagnostics(source);
  if (parsed.completeness !== "whole" || parsed.recoveredErrors !== 0) throw new Error("async capture source is not a whole parse");
  const matches = parsed.ast.program.body.filter((node: any) => node.type === "ExpressionStatement"
    && node.expression?.type === "CallExpression"
    && node.expression.callee?.type === "Identifier"
    && node.expression.callee.name === "run"
    && node.expression.arguments.length === 0);
  if (matches.length !== 1) throw new Error(`async capture requires one exact top-level run() statement, found ${matches.length}`);
  const statement: any = matches[0];
  if (typeof statement.start !== "number" || typeof statement.end !== "number") throw new Error("async capture statement lacks source bounds");
  return source.slice(0, statement.start) + "globalThis.__cpci_direct_promise = run();" + source.slice(statement.end);
}


function observerSource(kind: "sync" | "async" | "module"): string {
  const observation = `({completion:{kind:"normal"},globals:{answer:("answer" in globalThis?{presence:"present",type:typeof globalThis.answer,value:globalThis.answer}:{presence:"absent"}),side:("side" in globalThis?{presence:"present",type:typeof globalThis.side,value:globalThis.side}:{presence:"absent"})},async_failure:null})`;
  const failure = `error=>({completion:{kind:"throw",name:error?.name??"Error",message:String(error?.message??error)},globals:{answer:{presence:"absent"},side:{presence:"absent"}},async_failure:String(error?.stack??error)})`;
  if (kind === "sync") {
    return `const fs=require("node:fs");try{require(process.argv[2]);fs.writeSync(3,JSON.stringify(${observation}));}catch(error){fs.writeSync(3,JSON.stringify((${failure})(error)));process.exitCode=1;}`;
  }
  if (kind === "async") {
    return `const fs=require("node:fs");(async()=>{require(process.argv[2]);const promise=globalThis.__cpci_direct_promise;if(!promise||typeof promise.then!=="function")throw new Error("missing captured Promise");await Promise.resolve(promise);await new Promise(resolve=>queueMicrotask(resolve));delete globalThis.__cpci_direct_promise;fs.writeSync(3,JSON.stringify(${observation}));})().catch(error=>{fs.writeSync(3,JSON.stringify((${failure})(error)));process.exitCode=1;});`;
  }
  return `import fs from "node:fs";import{pathToFileURL}from"node:url";try{await import(pathToFileURL(process.argv[2]).href);await new Promise(resolve=>queueMicrotask(resolve));fs.writeSync(3,JSON.stringify(${observation}));}catch(error){fs.writeSync(3,JSON.stringify((${failure})(error)));process.exitCode=1;}`;
}


function observeProgram(source: string, authority: JsonObject, root: string, label: string): JsonObject {
  const isAsync = authority.syntax_form === "await_using_script";
  const isModule = authority.syntax_form === "await_using_module";
  const extension = isModule ? ".mjs" : ".cjs";
  const target = join(root, `${label}${extension}`);
  const wrapper = join(root, `${label}-observer${extension}`);
  writeFileSync(target, isAsync ? captureAsyncRun(source) : source, { encoding: "utf8", flag: "wx" });
  writeFileSync(wrapper, observerSource(isModule ? "module" : isAsync ? "async" : "sync"), { encoding: "utf8", flag: "wx" });
  try {
    const result = spawnSync(process.execPath, [wrapper, target], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    if (result.error) throw new Error(`${label}: execution failed: ${result.error.message}`);
    const evidenceText = result.output?.[3] ?? "";
    let evidence: JsonObject;
    try {
      evidence = JSON.parse(evidenceText);
    } catch {
      throw new Error(`${label}: missing observer evidence (exit ${result.status})`);
    }
    evidence.stdout = result.stdout ?? "";
    evidence.stderr = result.stderr ?? "";
    if (result.status !== 0 || result.signal !== null || evidence.completion?.kind !== "normal") throw new Error(`${label}: non-normal execution`);
    return evidence;
  } finally {
    rmSync(target, { force: true });
    rmSync(wrapper, { force: true });
    if (existsSync(target) || existsSync(wrapper)) throw new Error(`${label}: cleanup failed`);
  }
}


/**
 * The normalized observation that the committed oracle of a case or a companion requires.
 * The observer always reports `answer` and `side`; a global that the oracle does not name must be absent.
 */
function expectedObservation(authority: JsonObject): JsonObject {
  const oracle = authority.source_and_candidate_oracle;
  return {
    completion: { kind: oracle.completion.kind },
    globals: { answer: { presence: "absent" }, side: { presence: "absent" }, ...oracle.selected_globals },
    async_failure: oracle.async_failure.expected === "none" ? null : oracle.async_failure.expected,
    stdout: oracle.stdout.exact,
    stderr: oracle.stderr.exact,
  };
}


function makeRow(base: JsonObject): JsonObject {
  const row = {
    case_id: base.case_id,
    assertion_id: base.assertion_id,
    evidence_mode: base.evidence_mode,
    fixture_sha256: base.fixture_sha256,
    direct_contract_sha256: base.direct_contract_sha256,
    node_version_exact: process.version,
    capability_probe_id: "C-01-HOST-CHECK",
    capability_result: base.capability_result,
    source_observation: base.source_observation ?? null,
    candidate_observation: base.candidate_observation ?? null,
    async_failure: base.async_failure ?? null,
    cleanup_status: base.cleanup_status ?? "NOT_APPLICABLE",
    expected: base.expected ?? null,
    actual: base.actual ?? null,
    status: base.status,
    non_execution_reason: base.non_execution_reason ?? null,
  };
  return { ...row, artifact_sha256: sha256(canonicalJson(row)) };
}


function verifyInputCase(input: JsonObject): JsonObject {
  requireFields(input, ["case_id", "source", "source_sha256", "syntax_form", "extension", "structural_expectations", "companion_id", "companion_source", "companion_sha256", "direct_contract_sha256"], input.case_id ?? "case");
  const authority = CASE_AUTHORITY[input.case_id];
  if (!authority) throw new Error(`${input.case_id}: unexpected case`);
  if (sha256(input.source) !== input.source_sha256 || input.source_sha256 !== authority.source_sha256) throw new Error(`${input.case_id}: fixture hash mismatch`);
  if (input.syntax_form !== authority.syntax_form || input.extension !== authority.extension) throw new Error(`${input.case_id}: syntax/extension mismatch`);
  requireEqual(input.structural_expectations.declaration, authority.declaration, `${input.case_id}.declaration contract`);
  requireEqual(input.structural_expectations.successor_rhs, authority.successor_rhs, `${input.case_id}.successor contract`);
  if (input.companion_id !== authority.companion_id) throw new Error(`${input.case_id}: companion identity mismatch`);
  const companion = COMPANION_AUTHORITY[input.companion_id];
  if (!companion || input.companion_source !== companion.source || sha256(input.companion_source) !== input.companion_sha256 || input.companion_sha256 !== companion.source_sha256) {
    throw new Error(`${input.case_id}: companion hash/content mismatch`);
  }
  for (const field of ["source_and_candidate_oracle", "execution_envelope", "candidate_equality_rule", "capability_binding"]) requireEqual(input[field], authority[field], `${input.case_id}.${field}`);
  const companionContract = Object.fromEntries(["source_sha256", "source_and_candidate_oracle", "execution_envelope", "candidate_equality_rule"].map(key => [key, companion[key]]));
  if (input.companion_contract_sha256 !== companion.companion_contract_sha256 || sha256(canonicalJson(companionContract)) !== companion.companion_contract_sha256) throw new Error(`${input.case_id}: companion contract hash mismatch`);
  const recomputed = directContractHash(authority);
  if (input.direct_contract_sha256 !== recomputed) throw new Error(`${input.case_id}: direct contract hash mismatch (${recomputed})`);
  return authority;
}


function runCiCase(input: JsonObject, root: string): JsonObject[] {
  const authority = verifyInputCase(input);
  const contractHash = directContractHash(authority);
  const structural = declarationObservation(input.source);
  const expectedParse = ciParseExpectation(authority);
  requireEqual(structural.parse, expectedParse, `${input.case_id}.PARSE`);
  requireEqual(structural.declarations, [authority.declaration], `${input.case_id}.DECLARATION`);
  const successor = successorObservation(input.source);
  requireEqual(successor.rhs, [authority.successor_rhs], `${input.case_id}.SUCCESSOR_RHS`);
  const probe = capabilityProbe(input.source, authority, root);
  const common = { case_id: input.case_id, fixture_sha256: input.source_sha256, direct_contract_sha256: contractHash, capability_result: probe.result };
  const rows = [
    makeRow({ ...common, assertion_id: `${input.case_id}.PARSE`, evidence_mode: "STRUCTURAL", expected: expectedParse, actual: structural.parse, status: "PASS" }),
    makeRow({ ...common, assertion_id: `${input.case_id}.DECLARATION`, evidence_mode: "STRUCTURAL", expected: [authority.declaration], actual: structural.declarations, status: "PASS" }),
    makeRow({ ...common, assertion_id: `${input.case_id}.SUCCESSOR_RHS`, evidence_mode: "STRUCTURAL", expected: [authority.successor_rhs], actual: successor.rhs, status: "PASS" }),
    makeRow({ ...common, assertion_id: `${input.case_id}.CAPABILITY`, evidence_mode: "CAPABILITY", expected: "DIRECT_REQUIRED_OR_UNSUPPORTED", actual: probe, status: "PASS" }),
  ];

  if (probe.result === "DIRECT_UNSUPPORTED") {
    rows.push(makeRow({
      ...common,
      assertion_id: `${input.case_id}.DIRECT`,
      evidence_mode: "DIRECT",
      expected: authority.source_and_candidate_oracle,
      actual: probe.artifact,
      status: "NOT_EXECUTED_CAPABILITY_FALSE",
      non_execution_reason: "FIXTURE_NODE_CHECK_SYNTAX_ERROR",
    }));
  } else {
    const sourceObservation = observeProgram(input.source, authority, root, `${input.case_id}-source`);
    const candidateObservation = observeProgram(successor.code, authority, root, `${input.case_id}-candidate`);
    const expected = expectedObservation(authority);
    requireEqual(sourceObservation, expected, `${input.case_id}.DIRECT source oracle`);
    requireEqual(candidateObservation, sourceObservation, `${input.case_id}.DIRECT Candidate equality`);
    rows.push(makeRow({
      ...common,
      assertion_id: `${input.case_id}.DIRECT`,
      evidence_mode: "DIRECT",
      source_observation: sourceObservation,
      candidate_observation: candidateObservation,
      cleanup_status: "PASS",
      expected: authority.source_and_candidate_oracle,
      actual: candidateObservation,
      status: "PASS",
    }));
  }

  const companion = COMPANION_AUTHORITY[input.companion_id];
  const companionSuccessor = successorObservation(companion.source);
  requireEqual(companionSuccessor.rhs, [companion.successor_rhs], `${input.case_id}.COMPANION successor`);
  const companionAuthority = { ...authority, syntax_form: "companion_script" };
  const before = observeProgram(companion.source, companionAuthority, root, `${input.case_id}-companion-source`);
  const after = observeProgram(companionSuccessor.code, companionAuthority, root, `${input.case_id}-companion-candidate`);
  requireEqual(before, expectedObservation(companion), `${input.case_id}.COMPANION source oracle`);
  requireEqual(after, before, `${input.case_id}.COMPANION Candidate equality`);
  rows.push(makeRow({
    ...common,
    assertion_id: `${input.case_id}.COMPANION`,
    evidence_mode: "COMPANION",
    source_observation: before,
    candidate_observation: after,
    cleanup_status: "PASS",
    expected: { companion_id: input.companion_id, successor_rhs: companion.successor_rhs, observation: before },
    actual: { companion_id: input.companion_id, successor_rhs: companionSuccessor.rhs[0], observation: after },
    status: "PASS",
  }));
  return rows;
}


function ciJob(manifestPath: string, outputPath: string): void {
  const manifest = requireObject(readJson(manifestPath), manifestPath);
  if (manifest.schema_version !== "1.0" || !Array.isArray(manifest.cases)) throw new Error(`${manifestPath}: invalid schema/cases`);
  requireCommittedCaseInventory(manifest, "CI job");
  const ids = manifest.cases.map((item: any) => item?.case_id);
  requireEqual([...ids].sort(), Object.keys(CASE_AUTHORITY).sort(), "CI case inventory");
  if (new Set(ids).size !== ids.length) throw new Error("CI case inventory contains duplicates");
  const root = mkdtempSync(join(tmpdir(), "cpci-ci-job-"));
  try {
    const rows = manifest.cases.flatMap((item: any) => runCiCase(requireObject(item, "case"), root));
    rows.sort((left, right) => CODE_UNIT_COMPARE(left.assertion_id, right.assertion_id));
    const expectedIds = Object.keys(CASE_AUTHORITY).flatMap(caseId => ASSERTION_KINDS.map(kind => `${caseId}.${kind}`)).sort(CODE_UNIT_COMPARE);
    requireEqual(rows.map(row => row.assertion_id), expectedIds, "CI assertion inventory");
    mkdirSync(dirname(resolve(outputPath)), { recursive: true });
    writeFileSync(outputPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n", { encoding: "utf8", flag: "w" });
    if (process.versions.node.startsWith("24.") && rows.some(row => row.assertion_id.endsWith(".DIRECT") && (row.capability_result !== "DIRECT_REQUIRED" || row.status !== "PASS"))) throw new Error("Node24 DIRECT floor");
    process.stdout.write(`PASS ci-job ${rows.length} assertions ${sha256(readFileSync(outputPath))}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}


function verifyHash(path: string, expected: string, label = path): void {
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(`${label}: invalid SHA-256`);
  if (sha256(readFileSync(path)) !== expected) throw new Error(`${label}: SHA-256 mismatch`);
}


function jsonLines(path: string): JsonObject[] {
  return readFileSync(path, "utf8").split("\n").filter(line => line.length > 0).map((line, index) => {
    try { return requireObject(JSON.parse(line), `${path}:${index + 1}`); }
    catch (error) { throw new Error(`${path}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`); }
  });
}


function ciParseExpectation(authority: JsonObject): JsonObject {
  return { completeness: "whole", mode: "module-capable", recoveredErrors: 0, warnings: [], sourceType: authority.syntax_form === "await_using_module" ? "module" : "script" };
}


function ciRowExpectation(authority: JsonObject, kind: string): unknown {
  if (kind === "PARSE") return ciParseExpectation(authority);
  if (kind === "DECLARATION") return [authority.declaration];
  if (kind === "SUCCESSOR_RHS") return [authority.successor_rhs];
  if (kind === "CAPABILITY") return "DIRECT_REQUIRED_OR_UNSUPPORTED";
  if (kind === "DIRECT") return authority.source_and_candidate_oracle;
  const companion = COMPANION_AUTHORITY[authority.companion_id];
  return { companion_id: authority.companion_id, successor_rhs: companion.successor_rhs, observation: expectedObservation(companion) };
}


function ciArtifact(rows: JsonObject[], required: JsonObject, major: number): void {
  const expectedIds = required.cases.flatMap((row: JsonObject) => ASSERTION_KINDS.map(kind => `${row.case_id}.${kind}`)).sort(CODE_UNIT_COMPARE);
  requireEqual(rows.map(row => row.assertion_id), expectedIds, `Node ${major} assertion inventory`);
  const byCase = new Map<string, JsonObject>(required.cases.map((row: JsonObject) => [row.case_id, row]));
  for (const row of rows) {
    const input = byCase.get(row.case_id);
    if (!input) throw new Error("unexpected case identity");
    const authority = verifyInputCase(input);
    const kind = row.assertion_id.slice(row.case_id.length + 1);
    const mode = ["PARSE", "DECLARATION", "SUCCESSOR_RHS"].includes(kind) ? "STRUCTURAL" : kind;
    if (!ASSERTION_KINDS.includes(kind as any) || row.assertion_id !== `${row.case_id}.${kind}` || row.evidence_mode !== mode
      || row.fixture_sha256 !== input.source_sha256 || row.direct_contract_sha256 !== input.direct_contract_sha256
      || row.capability_probe_id !== "C-01-HOST-CHECK" || !new RegExp(`^v${major}\\.\\d+\\.\\d+$`).test(row.node_version_exact)) throw new Error("CI row contract/runtime mismatch");
    const { artifact_sha256, ...body } = row;
    requireEqual(Object.keys(body).sort(), ["case_id", "assertion_id", "evidence_mode", "fixture_sha256", "direct_contract_sha256", "node_version_exact", "capability_probe_id", "capability_result", "source_observation", "candidate_observation", "async_failure", "cleanup_status", "expected", "actual", "status", "non_execution_reason"].sort(), "CI row fields");
    if (sha256(canonicalJson(body)) !== artifact_sha256) throw new Error("CI row hash mismatch");
    requireEqual(row.expected, ciRowExpectation(authority, kind), "CI expected oracle");
    const capability = rows.find(candidate => candidate.assertion_id === `${row.case_id}.CAPABILITY`)!;
    if (!["DIRECT_REQUIRED", "DIRECT_UNSUPPORTED"].includes(row.capability_result) || row.capability_result !== capability.capability_result) throw new Error("CI capability consistency");
    const supported = capability.capability_result === "DIRECT_REQUIRED";
    if (major === 24 && kind === "DIRECT" && (!supported || row.status !== "PASS")) throw new Error("Node24 artifact DIRECT floor");
    if (kind === "CAPABILITY") {
      const probe = requireObject(row.actual?.artifact, "capability artifact");
      requireEqual(Object.keys(probe).sort(), ["probe_id", "fixture_path", "fixture_sha256", "argv", "node_version_exact", "exit_status", "signal", "stdout_sha256", "stderr_sha256"].sort(), "capability fields");
      if (row.actual.result !== row.capability_result || probe.probe_id !== row.capability_probe_id || probe.fixture_sha256 !== input.source_sha256 || probe.node_version_exact !== row.node_version_exact
        || !Array.isArray(probe.argv) || probe.argv.length !== 3 || probe.argv[1] !== "--check" || probe.argv[2] !== probe.fixture_path
        || typeof probe.argv[0] !== "string" || !isAbsolute(probe.argv[0]) || !isAbsolute(probe.fixture_path)
        || probe.signal !== null || probe.exit_status !== (supported ? 0 : 1) || probe.stdout_sha256 !== sha256("")
        || !/^[0-9a-f]{64}$/.test(probe.stderr_sha256) || (supported && probe.stderr_sha256 !== sha256(""))) throw new Error("CI capability probe contract mismatch");
    }
    if (kind === "DIRECT" && !supported) {
      if (row.status !== "NOT_EXECUTED_CAPABILITY_FALSE" || row.non_execution_reason !== "FIXTURE_NODE_CHECK_SYNTAX_ERROR" || row.source_observation !== null || row.candidate_observation !== null || row.cleanup_status !== "NOT_APPLICABLE" || row.async_failure !== null) throw new Error("CI unsupported DIRECT not capability-bound");
      requireEqual(row.actual, capability.actual.artifact, "DIRECT unsupported probe");
      continue;
    }
    if (row.status !== "PASS" || row.non_execution_reason !== null || row.async_failure !== null) throw new Error("CI non-PASS assertion");
    if (kind === "DIRECT" || kind === "COMPANION") {
      const observed = kind === "COMPANION" ? COMPANION_AUTHORITY[authority.companion_id] : authority;
      requireEqual(row.source_observation, expectedObservation(observed), "CI source oracle");
      requireEqual(row.candidate_observation, row.source_observation, "CI Candidate equality");
      if (row.cleanup_status !== "PASS") throw new Error("CI execution cleanup missing");
      if (kind === "DIRECT") requireEqual(row.actual, row.candidate_observation, "DIRECT actual");
      else requireEqual(row.actual, row.expected, "COMPANION actual");
    } else {
      if (row.source_observation !== null || row.candidate_observation !== null || row.cleanup_status !== "NOT_APPLICABLE") throw new Error("CI structural execution mismatch");
      if (kind !== "CAPABILITY") requireEqual(row.actual, row.expected, "CI actual oracle");
    }
  }
}
function ciParity(manifestPath: string): void {
  const manifest = requireObject(readJson(manifestPath), manifestPath);
  const perJob = Object.hasOwn(manifest, "node_major");
  const fields = perJob ? ["required_manifest_path", "required_manifest_sha256", "node_major", "artifact_path", "artifact_sha256"] : ["required_manifest_path", "required_manifest_sha256", "node_22_path", "node_22_sha256", "node_24_path", "node_24_sha256"];
  requireFields(manifest, fields, "CI parity manifest");
  const requiredPath = resolveEvidencePath(manifest.required_manifest_path, manifestPath);
  verifyHash(requiredPath, manifest.required_manifest_sha256, "required CI manifest");
  const required = requireObject(readJson(requiredPath), "required CI manifest");
  requireCommittedCaseInventory(required, "CI parity");
  const artifacts: JsonObject[][] = [];
  const majors = perJob ? [manifest.node_major] : [22, 24];
  if (majors.some(major => ![22, 24].includes(major))) throw new Error("CI job major invalid");
  for (const major of majors) {
    const path = resolveEvidencePath(perJob ? manifest.artifact_path : manifest[`node_${major}_path`], manifestPath);
    verifyHash(path, perJob ? manifest.artifact_sha256 : manifest[`node_${major}_sha256`], `Node ${major} CI artifact`);
    const bytes = readFileSync(path, "utf8");
    if (!bytes.endsWith("\n") || bytes.endsWith("\n\n")) throw new Error("CI inventory newline contract");
    const rows = jsonLines(path);
    ciArtifact(rows, required, major);
    artifacts.push(rows);
  }
  if (!perJob) for (let index = 0; index < artifacts[0].length; index += 1) {
    const left = artifacts[0][index], right = artifacts[1][index];
    const kind = left.assertion_id.slice(left.case_id.length + 1);
    for (const field of ["case_id", "assertion_id", "evidence_mode", "fixture_sha256", "direct_contract_sha256", "capability_probe_id", "expected"]) requireEqual(left[field], right[field], `CI parity ${left.assertion_id}.${field}`);
    const mayDiffer = new Set(["node_version_exact", "artifact_sha256", "capability_result"]);
    if (kind === "CAPABILITY") mayDiffer.add("actual");
    if (kind === "DIRECT" && left.capability_result !== right.capability_result) for (const field of ["actual", "status", "non_execution_reason", "source_observation", "candidate_observation", "async_failure", "cleanup_status"]) mayDiffer.add(field);
    for (const field of Object.keys(left)) if (!mayDiffer.has(field)) requireEqual(left[field], right[field], `CI parity ${left.assertion_id}.${field}`);
  }
  process.stdout.write(perJob ? `PASS ci-parity Node ${majors[0]}\n` : "PASS ci-parity Node 22+24\n");
}
function main(): void {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "ci-job") { exactFlags(flags, ["manifest", "output"]); ciJob(flags.manifest, flags.output); return; }
  if (command === "ci-parity") { exactFlags(flags, ["manifest"]); ciParity(flags.manifest); return; }
  throw new Error(`unknown subcommand ${command}`);
}
try { main(); } catch (error) {
  process.stderr.write(`BLOCKED ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
