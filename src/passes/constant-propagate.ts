/**
 * Constant propagation pass — inlines variables assigned exactly once
 * to a constant (literal) value.
 *
 * Only propagates when:
 * - The binding is const, or var/let with exactly one assignment
 * - The initializer is a literal (number, string, boolean, null, undefined)
 * - The binding is not reassigned (no constantViolations)
 * - The read is proven to run after the initializer has run
 *
 * Evaluation order. Only a read proven to run after the declaration's
 * initializer has run is replaced; any other read is left unchanged and the
 * declaration it needs is kept. The proofs are structural:
 * - the read sits, at any depth, in a later statement of the declaration's
 *   own statement list (block, function body, program or one `switch` case);
 *   closures (function and arrow expressions, object and class members)
 *   qualify when they are created there, after the initializer;
 * - the read sits in a later declarator of the same declaration;
 * - the declaration is the init of a `for` statement and the read is in its
 *   test, update or body;
 * - the read is in a function declaration of the same list, which may be
 *   called before the declaration runs. This counts only when nothing from
 *   the start of the list until the declaration completes can run code or
 *   throw: no `with` statement encloses the declaration; every earlier
 *   statement is empty, an import, a function declaration, or a declaration
 *   of plain names with literal or no initializers, and in a script none of
 *   them is a `var` with an initializer or a block-level function declaration
 *   outside any function; the declaration's own initializer, if any, is a
 *   literal, a literal array, or a name that is already initialized and is
 *   not a global property (a `var` or function declaration, unless it is
 *   global in a script; a parameter or catch parameter read inside its own
 *   body; or a function expression's own name; never a `let`, `const`,
 *   class or import binding, which may be read before it is initialized);
 *   the list is not a `switch` case; a module list has no exports.
 * A function declaration is treated as created at the start of its block,
 * never at the position of a call. An alias is replaced only when its target
 * is a parameter, a catch parameter, a function or class expression name, an
 * unmodified function declaration, or a declaration proven to run before the
 * alias; imports and script-level `var` targets are not replaced. Cross-branch
 * `typeof` folding requires each assignment to be a direct statement of its
 * branch and the `typeof` to follow the `if` statement (and any
 * `= undefined` initializer to precede it). This is an ordering guarantee for
 * these replacements only.
 */

import { traverse, t } from "../babel.js";
import type { File } from "@babel/types";
import type { NodePath } from "@babel/traverse";
import type { ASTPass } from "../types.js";
import { runtimeNameFacts } from "./annex-b-linkage.js";
import type { RuntimeNameFacts } from "./annex-b-linkage.js";

export const constantPropagatePass: ASTPass = {
  name: "constant-propagate",
  description: "Inline variables assigned once to constant values",

  run(ast: File): File {
    let facts = runtimeNameFacts(ast);
    const script = ast.program.sourceType !== "module" || ((ast as any).errors?.length ?? 0) > 0;
    const ineffectiveScriptGlobalSpecialBinding = (binding: any, name: string): boolean =>
      script && binding.kind === "var" && binding.scope.path.isProgram()
      && ["undefined", "NaN", "Infinity"].includes(name);
    traverse(ast, {
      VariableDeclarator(path) {
        const init = path.get("init");
        if (!init.node) return;

        const id = path.get("id");
        if (!id.isIdentifier()) return;

        const binding = path.scope.getBinding(id.node.name);
        if (!binding) return;
        // At script global scope these names denote existing non-writable global
        // properties. The initializer still evaluates, but its value never becomes
        // the effective binding value and therefore cannot be propagated.
        if (ineffectiveScriptGlobalSpecialBinding(binding, id.node.name)) return;
        if (facts.written(binding)) return;

        // Must not be reassigned
        if (binding.constantViolations.length > 0) return;

        // Must have references to inline into
        if (binding.referencePaths.length === 0) return;

        // Propagate literal values
        if (isSimpleLiteral(init.node) && facts.intrinsicReadsSafe(init)) {
          for (const ref of [...binding.referencePaths]) {
            if (ref.isIdentifier() && !facts.dynamicLookup(ref, id.node.name) && evaluatesAfter(ref, path, facts, script)) {
              ref.replaceWith(t.isIdentifier(init.node) && !facts.intrinsicAt(ref, "undefined") ? t.unaryExpression("void", t.numericLiteral(0)) : t.cloneNode(init.node));
            }
          }
          return;
        }

        // Propagate identifier aliases (const alias = original) when original is also constant.
        // Scope check: only replace at sites where the target resolves to the same binding,
        // to avoid semantic changes when the target name is shadowed in an inner scope.
        if (t.isIdentifier(init.node)) {
          const targetBinding = path.scope.getBinding(init.node.name);
          if (!targetBinding) return;
          if (facts.written(targetBinding) || facts.dynamicLookup(init, init.node.name)) return;
          if (targetBinding.constantViolations.length > 0) return;
          if (!aliasTargetStable(path, targetBinding, facts, script)) return;
          for (const ref of [...binding.referencePaths]) {
            if (!ref.isIdentifier() || facts.dynamicLookup(ref, id.node.name) || facts.dynamicLookup(ref, init.node.name)) continue;
            if (!evaluatesAfter(ref, path, facts, script)) continue;
            if (facts.wouldCreateDirectEval(init.node, ref)) continue;
            // Verify target resolves to the same binding at this reference site
            const refTargetBinding = ref.scope.getBinding(init.node.name);
            if (refTargetBinding !== targetBinding) continue;
            ref.replaceWith(t.cloneNode(init.node));
          }
          return;
        }

        // Propagate constant array element access: const arr = ["a", "b"]; arr[0] → "a"
        if (t.isArrayExpression(init.node) && isAllLiterals(init.node) && facts.intrinsicReadsSafe(init)) {
          // Verify no element mutations (arr[i] = value)
          const hasMutation = binding.referencePaths.some(ref => {
            const memberPath = ref.parentPath;
            if (facts.dynamicLookup(ref, id.node.name)) return true;
            if (!memberPath?.isMemberExpression() || memberPath.node.object !== ref.node) return false;
            const assignPath = memberPath.parentPath;
            if (assignPath?.isAssignmentExpression() && assignPath.node.left === memberPath.node) return true;
            if (assignPath?.isUpdateExpression()) return true;
            return false;
          });
          if (hasMutation) return;

          const elements = init.node.elements;
          let allReplaced = true;
          for (const ref of [...binding.referencePaths]) {
            const memberPath = ref.parentPath;
            if (facts.dynamicLookup(ref, id.node.name)) { allReplaced = false; continue; }
            if (!memberPath?.isMemberExpression() ||
                memberPath.node.object !== ref.node ||
                !memberPath.node.computed) {
              allReplaced = false;
              continue;
            }
            const prop = memberPath.node.property;
            if (!t.isNumericLiteral(prop)) { allReplaced = false; continue; }
            const idx = prop.value;
            if (idx < 0 || idx >= elements.length || !Number.isInteger(idx)) {
              allReplaced = false;
              continue;
            }
            const el = elements[idx];
            if (!el || t.isSpreadElement(el)) { allReplaced = false; continue; }
            if (!evaluatesAfter(memberPath, path, facts, script)) { allReplaced = false; continue; }
            memberPath.replaceWith(t.isIdentifier(el) && !facts.intrinsicAt(memberPath, "undefined") ? t.unaryExpression("void", t.numericLiteral(0)) : t.cloneNode(el));
          }
          if (allReplaced && !facts.observed(binding)) {
            path.remove();
          }
        }
      },
    });

    // Rebind after substitutions/removals before querying cross-branch dependencies.
    facts = runtimeNameFacts(ast);
    // Phase 2: Cross-branch typeof folding
    traverse(ast, {
      UnaryExpression(path) {
        if (path.node.operator !== "typeof") return;
        if (!t.isIdentifier(path.node.argument)) return;

        const binding = path.scope.getBinding(path.node.argument.name);
        if (!binding) return;
        if (ineffectiveScriptGlobalSpecialBinding(binding, path.node.argument.name)) return;
        if (facts.written(binding)) return;

        // Must have exactly 2 constant violations (assignments)
        if (binding.constantViolations.length !== 2) return;

        // Must not have a meaningful initializer (only bare `var x;` or `var x = undefined;`)
        if (binding.path.isVariableDeclarator()) {
          const init = binding.path.node.init;
          if (init && !(t.isIdentifier(init) && init.name === "undefined" && facts.intrinsicAt(binding.path.get("init"), "undefined"))) {
            return;
          }
        }

        const v0 = binding.constantViolations[0];
        const v1 = binding.constantViolations[1];

        // Both must be simple assignments
        if (!v0.isAssignmentExpression() || v0.node.operator !== "=") return;
        if (!v1.isAssignmentExpression() || v1.node.operator !== "=") return;

        // Both must be in branches of the same if/else
        const b0 = getIfBranch(v0);
        const b1 = getIfBranch(v1);
        if (!b0 || !b1) return;
        if (b0.ifNode !== b1.ifNode) return;
        if (b0.branch === b1.branch) return;

        if (!facts.intrinsicReadsSafe(v0.get("right")) || !facts.intrinsicReadsSafe(v1.get("right")) || facts.dynamicLookup(path, path.node.argument.name)) return;
        // Both assigned values must have the same typeof class
        const t0 = typeofClass(v0.node.right);
        const t1 = typeofClass(v1.node.right);
        if (!t0 || !t1 || t0 !== t1) return;
        if (!typeofAfterBranches(path, binding, v0, v1, facts, script)) return;

        path.replaceWith(t.stringLiteral(t0));
      },
    });

    return ast;
  },
};

function isSimpleLiteral(node: t.Node): boolean {
  if (t.isNumericLiteral(node)) return true;
  if (t.isStringLiteral(node)) return true;
  if (t.isBooleanLiteral(node)) return true;
  if (t.isNullLiteral(node)) return true;
  if (t.isIdentifier(node) && node.name === "undefined") return true;
  return false;
}

function isAllLiterals(arr: t.ArrayExpression): boolean {
  return arr.elements.length > 0 && arr.elements.every(
    el => el !== null && !t.isSpreadElement(el) && isSimpleLiteral(el),
  );
}

/**
 * Walk up from a path to find the nearest IfStatement ancestor and
 * determine which branch (consequent or alternate) the path is in.
 */
function getIfBranch(path: NodePath): { ifNode: t.IfStatement; branch: "consequent" | "alternate" } | null {
  let current: NodePath | null = path;
  while (current && current.parentPath) {
    if (
      (current.key === "consequent" || current.key === "alternate") &&
      current.parentPath.isIfStatement()
    ) {
      return {
        ifNode: current.parentPath.node as t.IfStatement,
        branch: current.key as "consequent" | "alternate",
      };
    }
    current = current.parentPath;
  }
  return null;
}

/**
 * Determine the typeof class for a literal expression.
 */
function typeofClass(node: t.Expression): string | null {
  if (t.isStringLiteral(node)) return "string";
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) return "string";
  if (t.isNumericLiteral(node)) return "number";
  if (t.isBooleanLiteral(node)) return "boolean";
  if (t.isNullLiteral(node)) return "object";
  if (t.isIdentifier(node) && node.name === "undefined") return "undefined";
  if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) return "function";
  return null;
}

// ---------------------------------------------------------------------------
// Evaluation-order proof. One module-private group of helpers, read on the
// live tree at decision time, shared by the literal, alias, array and typeof
// sites. A statement list is identified by its owner node and key: the body
// of a Program, BlockStatement or StaticBlock, or one SwitchCase consequent.
// ---------------------------------------------------------------------------

type StatementList = { node: t.Node; key: "body" | "consequent" };

/** The list a statement is a direct element of, if any. */
function listOf(statement: any): StatementList | null {
  const owner = statement.parentPath;
  if (!owner || !statement.inList) return null;
  if ((owner.isProgram() || owner.isBlockStatement() || owner.isStaticBlock()) && statement.listKey === "body") {
    return { node: owner.node, key: "body" };
  }
  if (owner.isSwitchCase() && statement.listKey === "consequent") return { node: owner.node, key: "consequent" };
  return null;
}

function inList(statement: any, list: StatementList): boolean {
  return statement.parentPath?.node === list.node && statement.listKey === list.key;
}

function indexIn(list: StatementList, node: t.Node): number {
  return ((list.node as any)[list.key] as t.Node[]).indexOf(node);
}

/**
 * Where a function declaration is created: the start of the nearest container
 * that holds a statement list (block, function body, StaticBlock or Program),
 * or the whole switch statement when it sits in a case.
 */
function creationContainer(declaration: any): any {
  for (let p = declaration.parentPath; p; p = p.parentPath) {
    if (p.isProgram() || p.isBlockStatement() || p.isStaticBlock()) return p;
    if (p.isSwitchCase()) return p.parentPath;
  }
  return null;
}

/**
 * Upward walk from a site. Leaving a function declaration moves the walk to
 * its creation container (reported with `via`, the declaration left); every
 * other node, including function and class expressions, is walked through.
 */
function* evaluationAncestors(site: any): Generator<{ path: any; via: any }> {
  let p = site;
  let via: any = null;
  while (p) {
    if (p.isFunctionDeclaration()) {
      via = p;
      p = creationContainer(p);
      continue;
    }
    yield { path: p, via };
    via = null;
    p = p.parentPath;
  }
}

/** Where a site is anchored in a list: an element index, the list entry (through `via`), or nowhere. */
function anchorIn(site: any, list: StatementList): { index: number } | { entry: true; via: any } | null {
  for (const { path, via } of evaluationAncestors(site)) {
    if (via && path.node === list.node && list.key === "body") return { entry: true, via };
    if (inList(path, list)) return { index: indexIn(list, path.node) };
  }
  return null;
}

/** The site is anchored in a strictly later element of the statement's own list. */
function laterSibling(site: any, statement: any): boolean {
  const list = listOf(statement);
  if (!list) return false;
  const anchor = anchorIn(site, list);
  return anchor !== null && "index" in anchor && anchor.index > indexIn(list, statement.node);
}

/** The statement holding a declaration: itself, or the export that directly wraps it. */
function holdingStatement(declaration: any): any {
  return declaration.parentPath?.isExportNamedDeclaration() ? declaration.parentPath : declaration;
}

/** The site lies in a declarator after `declarator` in the same declaration. */
function inLaterDeclarator(site: any, declarator: any): boolean {
  const declaration = declarator.parentPath;
  for (let p = site; p; p = p.parentPath) {
    if (p.parentPath === declaration && p.listKey === "declarations") {
      const declarators = declaration.node.declarations;
      return declarators.indexOf(p.node) > declarators.indexOf(declarator.node);
    }
  }
  return false;
}

/** A script-level var: a global object property whose read may run a host accessor. */
function scriptGlobalVar(binding: any, script: boolean): boolean {
  return script && binding.kind === "var" && binding.scope.path.isProgram();
}

/** A script-level function declaration: also a global object property. */
function scriptGlobalFunction(binding: any, script: boolean): boolean {
  return script && binding.kind === "hoisted" && binding.scope.path.isProgram();
}

/** A declarator whose initializing write goes to a script-level var, so through the global object. */
function scriptGlobalWrite(declarator: any, script: boolean): boolean {
  if (!declarator.node.init || !declarator.get("id").isIdentifier()) return false;
  const binding = declarator.scope.getBinding(declarator.node.id.name);
  return !!binding && scriptGlobalVar(binding, script);
}

/** The node is `site` or one of its ancestors. */
function within(site: any, node: t.Node | null | undefined): boolean {
  for (let p = site; p; p = p.parentPath) if (p.node === node) return true;
  return false;
}

/** A with statement encloses the statement, at any depth and across function boundaries. */
function withAncestor(statement: any): boolean {
  for (let p = statement.parentPath; p; p = p.parentPath) if (p.isWithStatement()) return true;
  return false;
}

/** A simple literal whose intrinsic reads (e.g. `undefined`) really are the intrinsics. */
function inertLiteral(init: any, facts: RuntimeNameFacts): boolean {
  return isSimpleLiteral(init.node) && facts.intrinsicReadsSafe(init);
}

/** A declarator that binds a plain name with no initializer or an inert literal. */
function inertDeclarator(declarator: any, facts: RuntimeNameFacts): boolean {
  return declarator.get("id").isIdentifier() && (!declarator.node.init || inertLiteral(declarator.get("init"), facts));
}

/**
 * Reading the binding at `site` can neither run code nor throw: a var or
 * function declaration outside a script's global scope, a parameter read in
 * its function's body, a catch parameter read in its catch body, or the own
 * name of a function expression. Lexical, class and import bindings can be
 * read before they are initialized; script-level names are global object
 * properties.
 */
function readRunsNoCode(binding: any, site: any, script: boolean): boolean {
  if (binding.path.isCatchClause()) return within(site, binding.path.node.body);
  if (binding.kind === "var") return !scriptGlobalVar(binding, script);
  if (binding.kind === "hoisted") return !scriptGlobalFunction(binding, script);
  if (binding.kind === "param") return within(site, binding.scope.path.node.body);
  if (binding.kind === "local") return binding.path.isFunctionExpression();
  return false;
}

/** An initializer that runs no user code and cannot throw: an inert literal, an initialized declarative name, or an inert literal array. */
function inertInitializer(init: any, facts: RuntimeNameFacts, script: boolean): boolean {
  const node = init.node;
  if (isSimpleLiteral(node)) return facts.intrinsicReadsSafe(init);
  if (t.isIdentifier(node)) {
    const binding = init.scope.getBinding(node.name);
    return !!binding && !facts.dynamicLookup(init, node.name) && readRunsNoCode(binding, init, script);
  }
  if (t.isArrayExpression(node)) return isAllLiterals(node) && facts.intrinsicReadsSafe(init);
  return false;
}

/** The declaration itself: a VariableDeclarator binding a plain name, initializer absent or inert. */
function ownDeclaratorInert(declaration: any, facts: RuntimeNameFacts, script: boolean): boolean {
  if (!declaration.isVariableDeclarator()) return false;
  if (!declaration.get("id").isIdentifier()) return false;
  return !declaration.node.init || inertInitializer(declaration.get("init"), facts, script);
}

/** A statement before the declaration that runs no user code and cannot throw when evaluated. */
function inertElement(element: any, list: StatementList, facts: RuntimeNameFacts, script: boolean): boolean {
  if (element.isEmptyStatement() || element.isImportDeclaration()) return true;
  // In a script, a block-level function outside any function is copied onto the global object.
  if (element.isFunctionDeclaration()) return !(script && !t.isProgram(list.node) && !element.getFunctionParent());
  if (!element.isVariableDeclaration() || !["var", "let", "const"].includes(element.node.kind)) return false;
  const declarators = element.get("declarations");
  return declarators.every((d: any) => inertDeclarator(d, facts))
    && !declarators.some((d: any) => scriptGlobalWrite(d, script));
}

/**
 * Reached through a direct, unexported function declaration of the list, and
 * nothing from the start of the list until the declaration completes can run
 * user code or complete abruptly.
 */
function inertPrefix(via: any, statement: any, declaration: any, list: StatementList, facts: RuntimeNameFacts, script: boolean): boolean {
  if (list.key !== "body" || !inList(via, list)) return false;
  const elements = (list.node as any)[list.key] as t.Node[];
  if (t.isProgram(list.node) && elements.some(node => t.isExportDeclaration(node))) return false;
  if (withAncestor(statement)) return false;
  const owner = statement.parentPath;
  const before = elements.indexOf(statement.node);
  for (let i = 0; i < before; i++) {
    if (!inertElement(owner.get(`${list.key}.${i}`), list, facts, script)) return false;
  }
  if (declaration.isVariableDeclarator()) {
    const declarators = declaration.parentPath.get("declarations");
    const earlier = declarators.slice(0, declarators.findIndex((d: any) => d.node === declaration.node));
    if (!earlier.every((d: any) => inertDeclarator(d, facts))) return false;
    if (earlier.some((d: any) => scriptGlobalWrite(d, script))) return false;
  }
  return ownDeclaratorInert(declaration, facts, script);
}

/** The declaration is a for statement's init and the site is reached through its test, update or body. */
function inForAfterInit(site: any, declarator: any): boolean {
  const declaration = declarator.parentPath;
  const loop = declaration?.parentPath;
  if (!loop?.isForStatement() || declaration.key !== "init") return false;
  for (const { path } of evaluationAncestors(site)) {
    if (path.parentPath?.node === loop.node && ["test", "update", "body"].includes(path.key)) return true;
  }
  return false;
}

/**
 * The order predicate: `site` evaluates after the evaluation of `declaration`
 * (a VariableDeclarator, or a ClassDeclaration alias target) has completed,
 * because it is anchored in a later statement of the declaration's list, lies
 * in a later declarator, is reached through a hoisted reader after an inert
 * prefix, or follows a for-statement init; with `sequentialOnly`, by the first
 * two alone. Anything else is not a proof.
 */
function evaluatesAfter(site: any, declaration: any, facts: RuntimeNameFacts, script: boolean, sequentialOnly = false): boolean {
  const declarator = declaration.isVariableDeclarator();
  if (!sequentialOnly && declarator && inForAfterInit(site, declaration)) return true;
  const statement = holdingStatement(declarator ? declaration.parentPath : declaration);
  const list = listOf(statement);
  if (!list) return false;
  const anchor = anchorIn(site, list);
  if (!anchor) return false;
  if ("index" in anchor) {
    const own = indexIn(list, statement.node);
    return anchor.index > own || (anchor.index === own && declarator && inLaterDeclarator(site, declaration));
  }
  return !sequentialOnly && inertPrefix(anchor.via, statement, declaration, list, facts, script);
}

/** The alias target holds its value from before the alias declarator onwards. */
function aliasTargetStable(aliasDeclarator: any, target: any, facts: RuntimeNameFacts, script: boolean): boolean {
  const declaration = target.path;
  // Targets initialized on entry (targets marked written are refused by the caller)
  if (target.kind === "param" || target.kind === "local" || declaration.isCatchClause()) return true;
  if (target.kind === "hoisted" && declaration.isFunctionDeclaration()) return true;
  // A declaration ordered before the alias that is not a script-level var
  if ((declaration.isVariableDeclarator() || declaration.isClassDeclaration()) && !scriptGlobalVar(target, script)) {
    return evaluatesAfter(aliasDeclarator, declaration, facts, script);
  }
  // Every other target kind, imports included
  return false;
}

/** An assignment that is the whole statement of an if branch, or a direct statement of its block. */
function definiteBranchAssignment(assignment: any): { ifPath: any; branch: string } | null {
  const statement = assignment.parentPath;
  if (!statement?.isExpressionStatement() || assignment.key !== "expression") return null;
  const branch = statement.parentPath?.isBlockStatement() && statement.listKey === "body" ? statement.parentPath : statement;
  if (!branch.parentPath?.isIfStatement() || (branch.key !== "consequent" && branch.key !== "alternate")) return null;
  return { ifPath: branch.parentPath, branch: branch.key };
}

/** Definite branch assignments, the typeof after the if, and any initializer before the if. */
function typeofAfterBranches(site: any, binding: any, v0: any, v1: any, facts: RuntimeNameFacts, script: boolean): boolean {
  const a0 = definiteBranchAssignment(v0);
  const a1 = definiteBranchAssignment(v1);
  if (!a0 || !a1 || a0.ifPath.node !== a1.ifPath.node || a0.branch === a1.branch) return false;
  const ifPath = a0.ifPath;
  if (!laterSibling(site, ifPath)) return false;
  if (binding.path.isVariableDeclarator() && binding.path.node.init) {
    return evaluatesAfter(ifPath, binding.path, facts, script, true);
  }
  return true;
}
