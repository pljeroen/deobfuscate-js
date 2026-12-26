import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
type JsonObject = Record<string, any>;
const ROOT=resolve(process.env.CPCI_PRODUCT_ROOT??resolve(import.meta.dirname,"../.."));
const ENTRY="scripts/verify/const-propagate-correctness-ci.mts";
const CASES="scripts/verify/const-propagate-correctness-ci.cases.json";
const sha256=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
function canonicalJson(v:any):string { if(v===null||typeof v!=="object") return JSON.stringify(v); if(Array.isArray(v))return `[${v.map(canonicalJson).join(",")}]`;return `{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`; }
const rehash=(row:JsonObject)=>{const {artifact_sha256,...body}=row;return {...body,artifact_sha256:sha256(canonicalJson(body))};};
const normal=()=>({completion:{kind:"normal"},globals:{answer:{presence:"present",type:"number",value:1},side:{presence:"absent"}},async_failure:null,stdout:"",stderr:""});
describe("constant propagation CI checks",()=>{
 let directory:string;let seedDirectory:string;let seed:JsonObject[];
 const observations:JsonObject[]=[];
 const objects:Record<string,string>={};
 beforeAll(()=>{
  seedDirectory=mkdtempSync(join(tmpdir(),"cp-ci-seed-"));const output=join(seedDirectory,"rows.jsonl");
  const result=run("ci-job",join(ROOT,CASES),output,{},process.env.CPCI_SEED_CHECKER);expectAccepted(result,"complete case inventory");
  expect(result.stdout).toMatch(/^PASS ci-job /);
  seed=readFileSync(output,"utf8").trim().split("\n").map(s=>JSON.parse(s));
 },60000);
 afterAll(()=>{
  const path=process.env.CPCI_CHECK_EVIDENCE;
  if(path)writeFileSync(path,JSON.stringify({node:process.execPath,version:process.version,root:ROOT,test_file_sha256:sha256(readFileSync(import.meta.filename)),objects_base64:objects,observations},null,2)+"\n");
  rmSync(seedDirectory,{recursive:true,force:true});
 });
 beforeEach(()=>{directory=mkdtempSync(join(tmpdir(),"cp-ci-check-"));});
 afterEach(()=>rmSync(directory,{recursive:true,force:true}));
 function text(name:string,value:string):string{const p=join(directory,name);writeFileSync(p,value);return p;}
 function json(name:string,value:unknown):string{return text(name,JSON.stringify(value,null,2)+"\n");}
 function digest(path:string):string{return sha256(readFileSync(path));}
 function run(command:string,manifest:string,output?:string,options:Record<string,string>={},entryOverride?:string){
  const entry=entryOverride??process.env.CPCI_PUBLIC_CHECKER??join(ROOT,ENTRY);
  const argv=["--import","tsx",entry,command];
  if(entryOverride||process.env.CPCI_PUBLIC_CHECKER)argv.push("--root",ROOT);
  argv.push("--manifest",manifest);if(output)argv.push("--output",output);
  const result=spawnSync(process.execPath,argv,{cwd:ROOT,encoding:"utf8",timeout:30000,stdio:["ignore","pipe","pipe"],env:{...process.env,...options}});
  const retained:JsonObject[]=[];
  for(const dir of [seedDirectory,directory].filter((x):x is string=>typeof x==="string"&&existsSync(x))){
   for(const name of readdirSync(dir)){const path=join(dir,name);const bytes=readFileSync(path),hash=sha256(bytes);objects[hash]??=bytes.toString("base64");retained.push({path,sha256:hash,bytes:bytes.length});}
  }
  observations.push({entry:{path:entry,sha256:digest(entry)},fixture_files:retained,test:expect.getState().currentTestName,argv:[process.execPath,...argv],cwd:ROOT,options,
   manifest:{path:manifest,sha256:digest(manifest),utf8:readFileSync(manifest,"utf8")},
   output:output&&existsSync(output)?{path:output,sha256:digest(output),utf8:readFileSync(output,"utf8")}:null,
   status:result.status,signal:result.signal,error:result.error?String(result.error):null,stdout:result.stdout,stderr:result.stderr});
  return result;
 }
 function expectRejected(result:ReturnType<typeof run>,label:string):void{
  expect(result.error,`${label}: subprocess error`).toBeUndefined();expect(result.signal).toBeNull();
  expect(result.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|ENOENT|timed out/);
  expect(result.status,`${label}: invalid input accepted\n${result.stdout}\n${result.stderr}`).not.toBe(0);
 }
 function expectAccepted(result:ReturnType<typeof run>,label:string):void{
  expect(result.error,`${label}: subprocess error`).toBeUndefined();expect(result.signal).toBeNull();
  expect(result.status,`${label}: valid input rejected\n${result.stdout}\n${result.stderr}`).toBe(0);
 }
 function inventory(major:22|24):JsonObject[]{
  // Synthetic transport data tests checker validation on either executing runtime.
  return seed.map(original=>{
   const r=structuredClone(original);r.node_version_exact=`v${major}.0.0`;
   const unsupported=major===22&&r.case_id!=="CI-USING";
   r.capability_result=unsupported?"DIRECT_UNSUPPORTED":"DIRECT_REQUIRED";
   const kind=r.assertion_id.split(".").at(-1);
   const template=seed.find(x=>x.case_id===r.case_id&&x.assertion_id.endsWith(".CAPABILITY"))!.actual.artifact;
   const artifact={...template,node_version_exact:r.node_version_exact,exit_status:unsupported?1:0,signal:null,
    argv:[`/synthetic/node${major}`,"--check",template.fixture_path],stdout_sha256:sha256(""),
    stderr_sha256:sha256(unsupported?"SyntaxError: controlled unsupported syntax\n":"")};
   if(kind==="CAPABILITY")r.actual={result:r.capability_result,artifact};
   if(kind==="DIRECT"){
    r.status=unsupported?"NOT_EXECUTED_CAPABILITY_FALSE":"PASS";r.non_execution_reason=unsupported?"FIXTURE_NODE_CHECK_SYNTAX_ERROR":null;
    r.cleanup_status=unsupported?"NOT_APPLICABLE":"PASS";r.source_observation=unsupported?null:normal();r.candidate_observation=unsupported?null:normal();r.actual=unsupported?artifact:normal();
   }
   return rehash(r);
  });
 }
 function expectedIds():string[]{
  const cases=JSON.parse(readFileSync(join(ROOT,CASES),"utf8")).cases;
  return cases.flatMap((c:any)=>["PARSE","DECLARATION","SUCCESSOR_RHS","CAPABILITY","DIRECT","COMPANION"].map(k=>`${c.case_id}.${k}`)).sort();
 }
 function completeRows(path:string):JsonObject[]{
  const rows=readFileSync(path,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  expect(rows.map(r=>r.assertion_id).sort()).toEqual(expectedIds());
  expect(rows).toHaveLength(24);
  for(const row of rows){const {artifact_sha256,...body}=row;expect(artifact_sha256).toBe(sha256(canonicalJson(body)));}
  return rows;
 }
 function acceptedJob(result:ReturnType<typeof run>,output:string):JsonObject[]{
  expectAccepted(result,"ci-job");
  const rows=completeRows(output);
  expect(result.stdout).toBe(`PASS ci-job 24 assertions ${digest(output)}\n`);
  return rows;
 }
 function parity(mutate?:(left:JsonObject[],right:JsonObject[])=>void,required?:JsonObject):string{
  const left=inventory(22),right=inventory(24);mutate?.(left,right);
  const l=text("node22.jsonl",left.map(r=>JSON.stringify(rehash(r))).join("\n")+"\n");
  const r=text("node24.jsonl",right.map(r=>JSON.stringify(rehash(r))).join("\n")+"\n");
  const requiredPath=required?json("required.json",required):join(ROOT,CASES);
  return json("parity.json",{required_manifest_path:requiredPath,required_manifest_sha256:digest(requiredPath),node_22_path:l,node_22_sha256:digest(l),node_24_path:r,node_24_sha256:digest(r)});
 }
  it("VERIFY-CI-JOB-HOSTILE rejects an incomplete required case inventory", () => {
    const committed = JSON.parse(readFileSync(join(ROOT, CASES), "utf8"));
    const manifest = json("ci-job-missing-case.json", { ...committed, cases: committed.cases.slice(1) });
    expectRejected(run("ci-job", manifest, join(directory, "assertions.jsonl")), "ci-job");
  });
  it("VERIFY-CI-PARITY-HOSTILE rejects an empty required inventory and empty Node artifacts", () => {
    const required = json("required-empty.json", { cases: [] });
    const empty = text("empty.jsonl", "");
    const manifest = json("ci-parity.json", {
      required_manifest_path: required, required_manifest_sha256: digest(required),
      node_22_path: empty, node_22_sha256: digest(empty), node_24_path: empty, node_24_sha256: digest(empty),
    });
    expectRejected(run("ci-parity", manifest), "ci-parity");
  });

 it("VERIFY-CI-JOB-TRUTHFUL accepts the complete committed inventory",()=>{const result=run("ci-job",join(ROOT,CASES),join(directory,"job.jsonl"));expectAccepted(result,"ci-job");expect(result.stdout).toMatch(/^PASS ci-job /);});
 for(const id of ["VERIFY-CI-PARITY-TRUTHFUL","CI-PARITY-TRUTHFUL","CI-NODE24-DIRECT-FLOOR-ARTIFACT-TRUTHFUL"]){
  it(`${id} accepts consistent major inventories`,()=>{const result=run("ci-parity",parity());expectAccepted(result,id);expect(result.stdout.trim()).toBe("PASS ci-parity Node 22+24");});
 }
 it("VERIFY-CI-PARITY-COMPANION-DIVERGENT rejects unequal companion observations",()=>{expectRejected(run("ci-parity",parity((_l,r)=>{const row=r.find(x=>x.assertion_id.endsWith(".COMPANION"))!;row.actual.observation.globals.answer.value=8;})),"companion equality");});
 it("VERIFY-CI-PARITY-CAPABILITY-INCONSISTENT rejects a non-probe row inconsistent with its case",()=>{expectRejected(run("ci-parity",parity((_l,r)=>{r.find(x=>x.assertion_id.endsWith(".PARSE"))!.capability_result="DIRECT_UNSUPPORTED";})),"capability consistency");});
 for(const major of [22,24] as const){
  it(`CI-RETAIN-NODE-${major} rejects an incomplete major inventory`,()=>{expectRejected(run("ci-parity",parity((l,r)=>{(major===22?l:r).pop();})),"required row");});
  it(`CI-RETAIN-NODE-${major}-TRUTHFUL retains all six assertion kinds per case`,()=>{const rows=inventory(major);const cases=JSON.parse(readFileSync(join(ROOT,CASES),"utf8")).cases;expect(rows.map(r=>r.assertion_id).sort()).toEqual(cases.flatMap((c:any)=>["PARSE","DECLARATION","SUCCESSOR_RHS","CAPABILITY","DIRECT","COMPANION"].map(k=>`${c.case_id}.${k}`)).sort());expectAccepted(run("ci-parity",parity()),"complete major inventory");});
 }
 it("CI-PARITY-COMMITTED-MANIFEST rejects a replaced required case set",()=>{const required=JSON.parse(readFileSync(join(ROOT,CASES),"utf8"));required.cases.pop();expectRejected(run("ci-parity",parity(undefined,required)),"committed case inventory");});
 it("CI-NODE24-DIRECT-FLOOR rejects a consistent unsupported case in the newer artifact",()=>{
  const twin=parity();const twinManifest=JSON.parse(readFileSync(twin,"utf8"));
  const beforeLeft=readFileSync(twinManifest.node_22_path,"utf8"),beforeRight=readFileSync(twinManifest.node_24_path,"utf8");
  const twinResult=run("ci-parity",twin);expectAccepted(twinResult,"supported artifact twin");expect(twinResult.stdout).toBe("PASS ci-parity Node 22+24\n");
  const left=JSON.parse(beforeLeft.trim().split("\n").find((line:string)=>JSON.parse(line).assertion_id==="CI-USING.DIRECT")!);
  expect(left.capability_result).toBe("DIRECT_REQUIRED");expect(left.status).toBe("PASS");
  const right:JsonObject[]=beforeRight.trim().split("\n").map((line:string)=>JSON.parse(line));
  const capability=right.find(row=>row.assertion_id==="CI-USING.CAPABILITY")!;
  const artifact={...capability.actual.artifact,exit_status:1,signal:null,stdout_sha256:sha256(""),stderr_sha256:sha256("SyntaxError: controlled unsupported syntax\n")};
  for(const row of right.filter(row=>row.case_id==="CI-USING")){
   row.capability_result="DIRECT_UNSUPPORTED";
   if(row.assertion_id.endsWith(".CAPABILITY"))row.actual={result:"DIRECT_UNSUPPORTED",artifact};
   if(row.assertion_id.endsWith(".DIRECT"))Object.assign(row,{status:"NOT_EXECUTED_CAPABILITY_FALSE",non_execution_reason:"FIXTURE_NODE_CHECK_SYNTAX_ERROR",source_observation:null,candidate_observation:null,async_failure:null,cleanup_status:"NOT_APPLICABLE",actual:artifact});
  }
  const hostileRight=text("node24-hostile.jsonl",right.map(row=>JSON.stringify(rehash(row))).join("\n")+"\n");
  const hostile=json("floor-hostile.json",{...twinManifest,node_24_path:hostileRight,node_24_sha256:digest(hostileRight)});
  expect(readFileSync(twinManifest.node_22_path,"utf8")).toBe(beforeLeft);
  const other=(rows:JsonObject[])=>rows.filter(row=>row.case_id!=="CI-USING");
  expect(other(right)).toEqual(other(beforeRight.trim().split("\n").map((line:string)=>JSON.parse(line))));
  observations.push({test:expect.getState().currentTestName,fixture_pair:{node22_unchanged_sha256:sha256(beforeLeft),node22_utf8:beforeLeft,accepted_node24_utf8:beforeRight,hostile_node24_utf8:readFileSync(hostileRight,"utf8")}});
  expectRejected(run("ci-parity",hostile),"newer-major direct floor");
 });
 it("CI-NODE24-DIRECT-FLOOR-TRUTHFUL retains real per-fixture host capability and execution",()=>{
  const output=join(directory,"real-capability.jsonl");const rows=acceptedJob(run("ci-job",join(ROOT,CASES),output),output);
  for(const capability of rows.filter(row=>row.assertion_id.endsWith(".CAPABILITY"))){
   const direct=rows.find(row=>row.assertion_id===`${capability.case_id}.DIRECT`)!;
   if(process.versions.node.startsWith("24.")){expect(capability.capability_result).toBe("DIRECT_REQUIRED");expect(direct.status).toBe("PASS");}
   else expect(direct.status).toBe(capability.capability_result==="DIRECT_REQUIRED"?"PASS":"NOT_EXECUTED_CAPABILITY_FALSE");
  }
 });
 it("VERIFY-CI-JOB-COMPANION-CONTRACT-MISMATCH rejects a changed companion contract hash",()=>{const c=JSON.parse(readFileSync(join(ROOT,CASES),"utf8"));c.cases[0].companion_contract_sha256="0".repeat(64);expectRejected(run("ci-job",json("companion.json",c),join(directory,"job.jsonl")),"companion contract hash");});
 for(const [id,stderr,accept] of [["CI-CAPABILITY-NON-SYNTAX-EXIT","runtime unavailable\n",false],["CI-CAPABILITY-SYNTAX-EXIT-TRUTHFUL","SyntaxError: controlled unsupported syntax\n",true]] as const){
  it(`${id} classifies the actual host-check result`,()=>{
   const probeCapture=join(directory,"probe-calls.jsonl");
   const hook=text("check-hook.mjs",`import cp from "node:child_process";import fs from "node:fs";import{createHash}from"node:crypto";import{syncBuiltinESMExports}from"node:module";const original=cp.spawnSync;cp.spawnSync=function(command,args,options){if(args?.includes("--check")){const bytes=fs.readFileSync(args.at(-1));fs.appendFileSync(${JSON.stringify(probeCapture)},JSON.stringify({argv:[command,...args],fixture_base64:bytes.toString("base64"),fixture_sha256:createHash("sha256").update(bytes).digest("hex"),exit_status:1,signal:null,stdout:"",stderr:${JSON.stringify(stderr)}})+"\\n");return {pid:process.pid,output:[null,"",${JSON.stringify(stderr)}],stdout:"",stderr:${JSON.stringify(stderr)},status:1,signal:null};}return original.call(this,command,args,options)};syncBuiltinESMExports();`);
   const output=join(directory,"job.jsonl");const result=run("ci-job",join(ROOT,CASES),output,{NODE_OPTIONS:`--import=${hook}`});
   if(!accept){expectRejected(result,id);return;}
   expect(existsSync(output),"classified 24-row inventory must be retained before the job verdict").toBe(true);
   const rows=completeRows(output);
   for(const capability of rows.filter(row=>row.assertion_id.endsWith(".CAPABILITY"))){
    expect(capability.capability_result).toBe("DIRECT_UNSUPPORTED");expect(capability.actual.result).toBe("DIRECT_UNSUPPORTED");
    const artifact=capability.actual.artifact;expect(artifact.exit_status).toBe(1);expect(artifact.signal).toBeNull();
    expect(artifact.stdout_sha256).toBe(sha256(""));expect(artifact.stderr_sha256).toBe(sha256(stderr));
    const direct=rows.find(row=>row.assertion_id===`${capability.case_id}.DIRECT`)!;
    expect(direct.capability_result).toBe("DIRECT_UNSUPPORTED");expect(direct.status).toBe("NOT_EXECUTED_CAPABILITY_FALSE");expect(direct.source_observation).toBeNull();expect(direct.candidate_observation).toBeNull();expect(direct.cleanup_status).toBe("NOT_APPLICABLE");expect(direct.actual).toEqual(artifact);
   }
   for(const row of rows.filter(row=>!row.assertion_id.endsWith(".DIRECT")))expect(row.status).toBe("PASS");
   if(process.versions.node.startsWith("22."))acceptedJob(result,output);
   else {expectRejected(result,id);expect(result.status).toBe(1);expect(result.stdout).not.toMatch(/^PASS ci-job /m);expect(result.stderr).toContain("Node24 DIRECT floor");}
  });
 }
 it("workflow wiring check runs and retains both major inventories",()=>{const workflow=readFileSync(join(ROOT,".github/workflows/ci.yml"),"utf8");expect(workflow).toContain("ci-job");expect(workflow).toContain("ci-parity");expect(workflow).toContain("22");expect(workflow).toContain("24");expect(workflow).toContain("inventory-sha256");});
},30000);
