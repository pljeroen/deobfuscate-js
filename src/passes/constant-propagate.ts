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
    traverse(ast, { Program(path: any) { path.scope.crawl(); path.skip(); } }); // an earlier pass can move and remove code on this tree
    let facts = runtimeNameFacts(ast), otherCode: ReturnType<typeof collectOtherCode> | undefined;
    const arrayOrderCache = new WeakMap<object, ArrayOrderLocation>();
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
        // At script global scope these names denote existing non-writable global properties. The initializer still evaluates,
        // but its value never becomes the effective binding value and therefore cannot be propagated.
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
              if (t.isStringLiteral(init.node, { value: "use strict" })) otherCode?.strings.set(bodyOf(ref), Infinity);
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
        if ((binding.kind === "const" || ((binding.kind === "let" || binding.kind === "var") && !(script && binding.scope.path.isProgram()))) && t.isArrayExpression(init.node) && isAllLiterals(init.node) && facts.intrinsicReadsSafe(init)) {
          const elements = init.node.elements;
          const repeatableStabilityByIndex = new Map<number, boolean>();
          const hasArrayAlias = binding.referencePaths.some((reference: any) =>
            reference.parentPath?.isVariableDeclarator() && reference.parentPath.node.init === reference.node);
          let allReplaced = true;
          const replacements: Array<{ memberPath: any; element: t.Expression }> = [];
          for (const ref of binding.referencePaths) {
            const memberPath = ref.parentPath;
            if (facts.dynamicLookup(ref, id.node.name)) { allReplaced = false; continue; }
            if (!memberPath?.isMemberExpression() ||
                memberPath.node.object !== ref.node ||
                !memberPath.node.computed) {
              allReplaced = false;
              continue;
            }
            if (!isArrayElementRead(memberPath)) { allReplaced = false; continue; }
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
            const cacheableRepeatableRead = !hasArrayAlias && memberPath.getFunctionParent() !== null;
            let stable = cacheableRepeatableRead ? repeatableStabilityByIndex.get(idx) : undefined;
            if (stable === undefined) {
              stable = arrayElementStableAtRead(binding, memberPath, idx, elements.length, facts, script, arrayOrderCache);
              if (cacheableRepeatableRead) repeatableStabilityByIndex.set(idx, stable);
            }
            if (!stable) { allReplaced = false; continue; }
            // Legacy octal text (010, 09, "\101") has another meaning or is an error in strict code: write the value.
            replacements.push({ memberPath, element: /^0\d|^.(?:[^\\]|\\\D|\\0)*?\\(?:[1-9]|0\d)/s.test(String(el.extra?.raw)) ? t.valueToNode((el as t.StringLiteral).value) : el });
          }
          // Without its uses the declaration goes, here or in a later pass. The array stays when that changes other code.
          if (replacements.length > 0 && foldChangesOtherCode(binding, otherCode ??= collectOtherCode(ast))) return;
          for (const replacement of replacements) {
            replacement.memberPath.replaceWith(
              t.isIdentifier(replacement.element) && !facts.intrinsicAt(replacement.memberPath, "undefined")
                ? t.unaryExpression("void", t.numericLiteral(0))
                : t.cloneNode(replacement.element),
            );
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

type ArrayAlias = { binding: any; declaration: any | null };

function isArrayElementRead(member: any): boolean {
  return !isWriteTarget(member);
}

/** Every ECMAScript write position that may transparently contain a member. */
function isWriteTarget(site: any): boolean {
  let position = site;
  for (let parent = position.parentPath; parent; parent = position.parentPath) {
    if ((parent.isAssignmentExpression() && parent.node.left === position.node)
      || (parent.isUpdateExpression() && parent.node.argument === position.node)
      || (parent.isUnaryExpression({ operator: "delete" }) && parent.node.argument === position.node)
      || ((parent.isForInStatement() || parent.isForOfStatement()) && parent.node.left === position.node)) return true;
    const transparent = parent.isParenthesizedExpression() || parent.isObjectPattern() || parent.isArrayPattern()
      || (parent.isObjectProperty() && parent.parentPath?.isObjectPattern() && parent.node.value === position.node)
      || (parent.isAssignmentPattern() && parent.node.left === position.node)
      || (parent.isRestElement() && parent.node.argument === position.node);
    if (!transparent) return false;
    position = parent;
  }
  return false;
}

/**
 * A literal array element is stable only when every use of the array (and of
 * a proven const alias) that may run before this read is known not to affect
 * the target index. Unknown ordering, receiver identity, computed members,
 * calls, callbacks, or escapes conservatively retain the read.
 */
function arrayElementStableAtRead(
  binding: any,
  read: any,
  targetIndex: number,
  literalLength: number,
  facts: RuntimeNameFacts,
  script: boolean,
  orderCache: WeakMap<object, ArrayOrderLocation>,
): boolean {
  const aliases: ArrayAlias[] = [{ binding, declaration: null }];
  const seen = new Set<any>();
  let lengthChangingEffects = 0;
  let lengthSensitiveNonChangingEffect = false;

  for (let cursor = 0; cursor < aliases.length; cursor++) {
    const alias = aliases[cursor];
    if (seen.has(alias.binding)) continue;
    seen.add(alias.binding);

    for (const reference of alias.binding.referencePaths as any[]) {
      if (reference.removed || definitelyAfterArrayRead(reference, read, orderCache)) continue;
      if (facts.dynamicLookup(reference, reference.node.name)) return false;

      const use = classifyArrayReference(reference, read, targetIndex, literalLength, facts);
      if (use.kind === "unsafe") return false;
      if (use.kind === "alias") {
        const aliasBinding = use.declaration.scope.getBinding(use.name);
        if (!aliasBinding || aliasBinding.constantViolations.length > 0) return false;
        if (!evaluatesAfter(read, use.declaration, facts, script)) return false;
        aliases.push({ binding: aliasBinding, declaration: use.declaration });
      } else if (use.kind === "safe") {
        if (use.changesLength) lengthChangingEffects += use.lengthSensitive && canRepeat(reference, binding.path) ? 2 : 1;
        if (use.lengthSensitive && !use.changesLength) lengthSensitiveNonChangingEffect = true;
      }
    }
  }
  // A proof based on the literal initializer length is valid for one effect.
  // After any length-changing effect, a second changer or a negative/default
  // length-sensitive bound requires a flow-sensitive length proof we do not
  // have; conservatively retain the read.
  return lengthChangingEffects <= 1
    && !(lengthChangingEffects === 1 && lengthSensitiveNonChangingEffect);
}

type ArrayReferenceUse =
  | { kind: "safe"; changesLength: boolean; lengthSensitive: boolean }
  | { kind: "unsafe" }
  | { kind: "alias"; declaration: any; name: string };

const safeArrayUse = (changesLength = false, lengthSensitive = false): ArrayReferenceUse =>
  ({ kind: "safe", changesLength, lengthSensitive });

function classifyArrayReference(
  reference: any,
  read: any,
  targetIndex: number,
  literalLength: number,
  facts: RuntimeNameFacts,
): ArrayReferenceUse {
  const parent = reference.parentPath;

  if (parent?.isVariableDeclarator() && parent.node.init === reference.node) {
    const id = parent.get("id");
    if (parent.parentPath?.node.kind === "const" && id.isIdentifier()) {
      return { kind: "alias", declaration: parent, name: id.node.name };
    }
    return { kind: "unsafe" };
  }

  if (!parent?.isMemberExpression() || parent.node.object !== reference.node) return { kind: "unsafe" };
  const owner = parent.parentPath;
  const writes = isWriteTarget(parent);
  const calls = owner?.isCallExpression() && owner.node.callee === parent.node;
  const index = memberIndex(parent);
  // Own literal elements and length cannot invoke an inherited accessor.
  if (!writes && !calls && ((index !== null && index < literalLength) || memberName(parent) === "length")) return safeArrayUse();
  if (!facts.arrayIntrinsicsUnmodified(reference)) return { kind: "unsafe" };
  if (isWriteTarget(parent)) {
    const effect = assignmentLeavesArrayIndexStable(owner, parent, targetIndex, literalLength);
    return effect?.stable ? safeArrayUse(effect.changesLength, false) : { kind: "unsafe" };
  }
  if (owner?.isCallExpression() && owner.node.callee === parent.node) {
    const effect = methodCallLeavesArrayIndexStable(owner, parent, targetIndex, literalLength, reference, facts);
    return effect?.stable ? safeArrayUse(effect.changesLength, effect.lengthSensitive) : { kind: "unsafe" };
  }

  if (memberIndex(parent) !== null || memberName(parent) === "length") return safeArrayUse();
  return { kind: "unsafe" };
}

type ArrayEffectProof = { stable: boolean; changesLength: boolean; lengthSensitive: boolean };

function assignmentLeavesArrayIndexStable(assignment: any, member: any, targetIndex: number, length: number): ArrayEffectProof | null {
  if (!assignment) return null;
  if (assignment.isAssignmentExpression()) {
    if (assignment.node.operator !== "=") {
      return { stable: memberDefinitelyDisjoint(member, targetIndex), changesLength: memberIndex(member)! >= length, lengthSensitive: false };
    }
  } else if (assignment.isUpdateExpression() || assignment.isUnaryExpression({ operator: "delete" })) {
    return { stable: memberDefinitelyDisjoint(member, targetIndex), changesLength: assignment.isUpdateExpression() && memberIndex(member)! >= length, lengthSensitive: false };
  } else if (assignment.isForInStatement() || assignment.isForOfStatement()
    || assignment.isArrayPattern() || assignment.isObjectPattern()
    || assignment.isObjectProperty() || assignment.isAssignmentPattern() || assignment.isRestElement()) {
    return { stable: memberDefinitelyDisjoint(member, targetIndex), changesLength: memberIndex(member)! >= length, lengthSensitive: false };
  }
  if (memberName(member) === "length") {
    const value = numericConstant(assignment.get("right"));
    return { stable: value !== null && Number.isInteger(value) && value >= 0 && value > targetIndex, changesLength: true, lengthSensitive: false };
  }
  const index = memberIndex(member);
  return { stable: index !== null && index !== targetIndex, changesLength: index !== null && index >= length, lengthSensitive: false };
}

function memberDefinitelyDisjoint(member: any, targetIndex: number): boolean {
  const index = memberIndex(member);
  return index !== null && index !== targetIndex;
}

function memberIndex(member: any): number | null {
  if (!member.node.computed) return null;
  const property = member.get("property");
  const value = numericConstant(property);
  return value !== null && Number.isInteger(value) && value >= 0 ? value : null;
}

function memberName(member: any): string | null {
  if (!member.node.computed && member.get("property").isIdentifier()) return member.node.property.name;
  if (member.node.computed && member.get("property").isStringLiteral()) return member.node.property.value;
  return null;
}

function numericConstant(path: any): number | null {
  if (path?.isNumericLiteral()) return path.node.value;
  if (path?.isUnaryExpression({ operator: "-" }) && path.get("argument").isNumericLiteral()) {
    return -path.node.argument.value;
  }
  return null;
}

function methodCallLeavesArrayIndexStable(call: any, member: any, targetIndex: number, length: number, reference: any, facts: RuntimeNameFacts): ArrayEffectProof | null {
  if (member.node.computed || !member.get("property").isIdentifier()) return null;
  if (!facts.arrayIntrinsicsUnmodified(reference)) return null;
  const name = member.node.property.name;
  const args = call.get("arguments");
  if (args.some((argument: any) => argument.isSpreadElement())) return null;

  if (["reverse", "sort", "shift", "unshift"].includes(name)) return null;
  if (name === "push") return { stable: true, changesLength: true, lengthSensitive: false };
  if (name === "pop") return { stable: targetIndex !== length - 1, changesLength: true, lengthSensitive: true };
  if (name === "splice") {
    const start = relativeArrayIndex(args[0], length);
    return { stable: start !== null && targetIndex < start, changesLength: true, lengthSensitive: numericConstant(args[0])! < 0 };
  }
  if (name === "fill") {
    const start = args.length > 1 ? relativeArrayIndex(args[1], length) : 0;
    const end = args.length > 2 ? relativeArrayIndex(args[2], length) : length;
    const sensitive = args.length <= 2 || numericConstant(args[1])! < 0 || (args.length > 2 && numericConstant(args[2])! < 0);
    return { stable: start !== null && end !== null && !(targetIndex >= start && targetIndex < end), changesLength: false, lengthSensitive: sensitive };
  }
  if (name === "copyWithin") {
    const destination = relativeArrayIndex(args[0], length);
    const start = relativeArrayIndex(args[1], length);
    const end = args.length > 2 ? relativeArrayIndex(args[2], length) : length;
    if (destination === null || start === null || end === null) return null;
    const count = Math.min(Math.max(end - start, 0), length - destination);
    const sensitive = args.length <= 2 || args.some((argument: any) => numericConstant(argument)! < 0 || numericConstant(argument)! > length);
    return { stable: targetIndex < destination || targetIndex >= destination + count, changesLength: false, lengthSensitive: sensitive };
  }

  const readOnly = ["at", "includes", "indexOf", "lastIndexOf", "join", "slice", "concat", "keys", "values", "entries"];
  if (readOnly.includes(name)) return { stable: true, changesLength: false, lengthSensitive: false };
  const callbacks = ["every", "filter", "find", "findIndex", "flatMap", "forEach", "map", "reduce", "reduceRight", "some"];
  if (callbacks.includes(name) && callbackArgumentsLocallySafe(name, args, facts)) return { stable: true, changesLength: false, lengthSensitive: false };
  return null;
}

function callbackArgumentsLocallySafe(name: string, args: any[], facts: RuntimeNameFacts): boolean {
  const callback = args[0];
  if (!callback || !callback.isArrowFunctionExpression()) return false;
  if (callback.get("params").some((parameter: any) => !parameter.isIdentifier())) return false;
  let hasDirectEval = false;
  callback.traverse({ CallExpression(path: any) {
    if (facts.possibleDirectEval(path.node.callee, path)) hasDirectEval = true;
  } });
  if (hasDirectEval) return false;
  if (args.some(argument => argument.isSpreadElement())) return false;
  const arrayParameterIndex = name === "reduce" || name === "reduceRight" ? 3 : 2;
  const arrayParameter = callback.get("params")[arrayParameterIndex];
  if (!arrayParameter) return true;
  for (const identifier of Object.keys(t.getBindingIdentifiers(arrayParameter.node))) {
    const parameterBinding = arrayParameter.scope.getBinding(identifier);
    if (!parameterBinding || parameterBinding.referencePaths.length > 0 || parameterBinding.constantViolations.length > 0) return false;
  }
  return true;
}

function relativeArrayIndex(path: any, length: number): number | null {
  const value = numericConstant(path);
  if (value === null || !Number.isInteger(value)) return null;
  if (value < 0) return Math.max(length + value, 0);
  return Math.min(value, length);
}

/** A loop, function or class between the use and the declaration of the array can run the use again on the same array. Each run of a pop, or
 *  of a splice that counts from the end, then removes another element: such a use counts as two effects. */
function canRepeat(use: any, declarator: any): boolean {
  for (let path = use; path; path = path.parentPath) {
    if (path.isLoop() || path.isFunction() || path.isClassBody()) return true;
    if (path.node === declarator.parentPath.parentPath.node) return false;
  }
  return false;
}

type ArrayOrderLocation = {
  functionNode: object | null;
  repeats: boolean;
  statementNode: t.Node | null;
  list: StatementList | null;
  index: number;
};

function arrayOrderLocation(site: any, cache: WeakMap<object, ArrayOrderLocation>): ArrayOrderLocation {
  const cached = cache.get(site);
  if (cached) return cached;
  let functionNode: object | null = null;
  for (let path = site; path?.parentPath; path = path.parentPath) {
    const parent = path.parentPath;
    if (parent.isFunctionParent()
      || (!parent.node.static && path.key === "value"
        && ["ClassProperty", "ClassPrivateProperty", "ClassAccessorProperty"].includes(parent.node.type))) {
      functionNode = parent.node;
      break;
    }
  }
  let repeats = false;
  if (functionNode === null) {
    for (let path = site; path; path = path.parentPath) {
      if (path.isWhileStatement() || path.isDoWhileStatement() || path.isForStatement()
        || path.isForInStatement() || path.isForOfStatement()) { repeats = true; break; }
    }
  }
  const statement = site.getStatementParent();
  const list = statement ? listOf(statement) : null;
  const location = { functionNode, repeats, statementNode: statement?.node ?? null, list, index: statement && list ? indexIn(list, statement.node) : -1 };
  cache.set(site, location);
  return location;
}

/** A later statement is after this read only in a region that cannot repeat. */
function definitelyAfterArrayRead(reference: any, read: any, cache: WeakMap<object, ArrayOrderLocation>): boolean {
  const referenceLocation = arrayOrderLocation(reference, cache);
  const readLocation = arrayOrderLocation(read, cache);
  if (referenceLocation.functionNode !== readLocation.functionNode) return false;
  // Any function body may be invoked again. A loop repeats every contained statement list, including nested switch cases
  // and labelled blocks. An export stands anywhere in the module, but other modules can use it before that statement.
  if (readLocation.functionNode !== null || readLocation.repeats || reference.parentPath?.isExportSpecifier() || reference.parentPath?.isExportDefaultDeclaration()) return false;
  if (!referenceLocation.statementNode || !readLocation.statementNode
    || referenceLocation.statementNode === readLocation.statementNode) return false;
  if (!referenceLocation.list || !readLocation.list
    || referenceLocation.list.node !== readLocation.list.node
    || referenceLocation.list.key !== readLocation.list.key) return false;
  return referenceLocation.index > readLocation.index;
}

function isSimpleLiteral(node: t.Node): boolean {
  if (t.isNumericLiteral(node)) return true;
  if (t.isStringLiteral(node)) return true;
  if (t.isBooleanLiteral(node)) return true;
  if (t.isNullLiteral(node)) return true;
  if (t.isIdentifier(node) && node.name === "undefined") return true;
  return false;
}

function isAllLiterals(arr: t.ArrayExpression): boolean {
  return arr.elements.length > 0 && arr.elements.every(el => el !== null && !t.isSpreadElement(el) && isSimpleLiteral(el));
}

const bodyOf = (path: any): t.Node => (path.getFunctionParent() ?? path.scope.getProgramParent().path).node;
/** What a fold can change, collected once in a run. strings: per body the place of the last plain "use strict" string, which could become a
 *  directive (in strict code: an error). functions: the sloppy ones by name; in a block they could get a var binding. order: the place
 *  of each node in the tree. The text position does not give it, because an earlier pass can move statements. repeated: some node
 *  stands at two places, as when a dispatcher names a label twice. Then no order holds, and the arrays stay until the next parse. */
function collectOtherCode(ast: File) {
  const strings = new Map<t.Node, number>(), functions = new Map<string, any[]>(), statements: any[] = [], order = new Map<t.Node, number>();
  traverse(ast, { enter(path: any) { order.set(path.node, order.size); },
    StringLiteral(path: any) {
      if (path.node.value === "use strict") strings.set(bodyOf(path), order.get(path.node)!);
    },
    ExpressionStatement(path: any) { if (t.isIdentifier(path.node.expression) || t.isMemberExpression(path.node.expression)) statements.push(path); },
    FunctionDeclaration(path: any) {
      if (path.node.id && !path.node.async && !path.node.generator && !path.isInStrictMode()) (functions.get(path.node.id.name) ?? functions.set(path.node.id.name, []).get(path.node.id.name)!).push(path);
    },
  });
  if (strings.size > 0) for (const path of statements) strings.set(bodyOf(path), Infinity); // this run can still write the string there
  const places = new Set<t.Node>(); let repeated = false;
  t.traverseFast(ast, node => {
    if (places.has(node)) repeated = true; else places.add(node);
  });
  return { strings, functions, order, repeated };
}
/** The binding that the var of a block function meets: a plain catch parameter does not stop it, any other nearer declaration does. */
const reached = (scope: any, name: string): any => { const met = scope?.getBinding(name); return met?.path.isCatchClause() && t.isIdentifier(met.path.node.param) ? reached(met.scope.parent, name) : met; };
function foldChangesOtherCode(binding: any, { strings, functions, order, repeated }: ReturnType<typeof collectOtherCode>): boolean {
  const home = bodyOf(binding.path), scope = binding.scope.path.node;
  if (repeated) return true;
  if (strings.size > 0 && [binding.path, ...binding.referencePaths].some(path => strings.has(bodyOf(path)) && !(strings.get(bodyOf(path))! < order.get(path.node)!))) return true;
  // A declaration between the array and the function does not count: a later pass can remove it. Babel gives the uses beside
  // the function of an if branch to that function, so writes to the array are not seen, nor its var in an inner function.
  return (functions.get(binding.identifier.name) ?? []).some(path => within(path, scope) && ((bodyOf(path) === home && (scope !== home || t.isProgram(home)))
    || (path.findParent((parent: any) => !parent.isLabeledStatement()).isIfStatement() && (bodyOf(path) === home || reached(path.parentPath.scope.parent, binding.identifier.name) === binding))));
}

/** The nearest IfStatement ancestor of a path, and the branch (consequent or alternate) that holds the path. */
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

/** The typeof class of a literal expression. */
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

// Evaluation-order proof. One module-private group of helpers, read on the live tree at decision time, shared by the
// literal, alias, array and typeof sites. A statement list is identified by its owner node and key: the body of a
// Program, BlockStatement or StaticBlock, or one SwitchCase consequent.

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

/** Where a function declaration is created: the start of the nearest container that holds a statement list (block, function
 *  body, StaticBlock or Program), or the whole switch statement when it sits in a case. */
function creationContainer(declaration: any): any {
  for (let p = declaration.parentPath; p; p = p.parentPath) {
    if (p.isProgram() || p.isBlockStatement() || p.isStaticBlock()) return p;
    if (p.isSwitchCase()) return p.parentPath;
  }
  return null;
}

/** Upward walk from a site. Leaving a function declaration moves the walk to its creation container (reported with `via`,
 *  the declaration left); every other node, including function and class expressions, is walked through. */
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

/** Reading the binding at `site` can neither run code nor throw: a var or function declaration outside a script's global scope,
 *  a parameter read in its function's body, a catch parameter read in its catch body, or the own name of a function expression.
 *  Lexical, class and import bindings can be read before initialization; script-level names are global object properties. */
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

/** Reached through a direct, unexported function declaration of the list, and nothing from the start of the list until the
 *  declaration completes can run user code or complete abruptly. */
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

/** The order predicate: `site` evaluates after the evaluation of `declaration` (a VariableDeclarator, or a ClassDeclaration alias
 *  target) has completed: it is anchored in a later statement of the declaration's list, lies in a later declarator, is reached
 *  through a hoisted reader after an inert prefix, or follows a for-statement init; with `sequentialOnly`, by the first two alone. */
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
