const propertyName = (member) => (member.property.type === "Identifier" ? member.property.name : String(member.property.value))

const isEffectMember = (node, names) =>
  node?.type === "MemberExpression" &&
  node.object.type === "Identifier" &&
  node.object.name === "Effect" &&
  names.includes(propertyName(node))

const isEffectCall = (node, names) => node?.type === "CallExpression" && isEffectMember(node.callee, names)

const fileIs = (context, suffix) => context.filename.replaceAll("\\", "/").endsWith(suffix)

const unscopedRunners = [
  "runFork",
  "runPromise",
  "runPromiseExit",
  "runSync",
  "runSyncExit",
  "runCallback",
  "forkDetach",
  "forkDaemon",
  "forkIn"
]

const spawnerModules = ["effect/process", "node:child_process", "child_process"]

const spawnerExports = ["NodeServices", "NodeChildProcessSpawner"]

const scopedProcesses = {
  meta: {
    type: "problem",
    docs: {
      description: "Only Proc may start processes, nothing may run or fork work outside a scope, and only the reaper may send signals"
    }
  },
  create: (context) => ({
    ImportDeclaration: (node) => {
      if (fileIs(context, "src/Proc.ts")) return

      if (fileIs(context, "src/platform/Os.ts")) return

      if (spawnerModules.includes(node.source.value))
        context.report({
          node,
          message: `Only src/Proc.ts may import ${node.source.value}. Start processes through Proc so their lifetime is scoped.`
        })
      node.specifiers
        .filter((specifier) => specifier.type === "ImportSpecifier" && spawnerExports.includes(specifier.imported.name))
        .forEach((specifier) =>
          context.report({
            node: specifier,
            message: `${specifier.imported.name} carries the process spawner. Use Platform.layer, and start processes through Proc.`
          })
        )
    },
    MemberExpression: (node) => {
      if (isEffectMember(node, unscopedRunners))
        context.report({
          node,
          message: `Effect.${propertyName(node)} runs work outside a scope. Use forkScoped, a FiberMap, or run the program once at the entry point.`
        })

      if (
        node.object.type === "Identifier" &&
        node.object.name === "process" &&
        propertyName(node) === "kill" &&
        !fileIs(context, "src/platform/Os.ts")
      ) {
        context.report({
          node,
          message: "Only the platform layer (src/platform/Os.ts) may signal processes. Close the process's scope instead."
        })
      }
    }
  })
}

const isGenWrapperBody = (body) => {
  if (isEffectCall(body, ["gen"])) return true

  return (
    body?.type === "CallExpression" &&
    body.callee.type === "MemberExpression" &&
    propertyName(body.callee) === "pipe" &&
    isEffectCall(body.callee.object, ["gen"])
  )
}

const returnedExpression = (fn) => {
  if (fn.body.type !== "BlockStatement") return fn.body

  const [only] = fn.body.body

  if (fn.body.body.length !== 1) return undefined

  if (only.type !== "ReturnStatement") return undefined

  return only.argument
}

const isNamedFunction = (node) => {
  if (node.type === "FunctionDeclaration") return true

  return ["VariableDeclarator", "Property", "PropertyDefinition", "MethodDefinition"].includes(node.parent?.type)
}

const noGenWrapper = {
  meta: {
    type: "suggestion",
    docs: { description: "A function that only returns Effect.gen should be Effect.fn (traced) or Effect.fnUntraced" }
  },
  create: (context) => {
    const check = (node) => {
      if (node.generator) return

      if (!isNamedFunction(node)) return

      if (isGenWrapperBody(returnedExpression(node)))
        context.report({
          node,
          message: 'This function only wraps Effect.gen. Write it as Effect.fn("Module.name")(function*(...) {...}) or Effect.fnUntraced.'
        })
    }

    return { ArrowFunctionExpression: check, FunctionExpression: check, FunctionDeclaration: check }
  }
}

const keyName = (key) => (key?.type === "Identifier" ? key.name : key?.value)

const isTagRead = (node) => node?.type === "MemberExpression" && !node.computed && propertyName(node) === "_tag"

const comparisons = ["===", "!==", "==", "!="]

const noHandWrittenTag = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Tagged values come from one definition (Schema.TaggedUnion, Schema.TaggedStruct or Data.TaggedEnum) and are branched on with its exhaustive match"
    }
  },
  create: (context) => ({
    Property: (node) => {
      if (node.parent?.type !== "ObjectExpression") return

      if (keyName(node.key) === "_tag")
        context.report({
          node,
          message:
            "Do not write _tag by hand. Build the value with its union's constructor (cases.X.make, or the Data.taggedEnum constructor)."
        })
    },
    TSPropertySignature: (node) => {
      if (keyName(node.key) === "_tag")
        context.report({
          node,
          message: "Do not declare a _tag field by hand. Define the union once with Schema.TaggedUnion or Data.TaggedEnum."
        })
    },
    BinaryExpression: (node) => {
      if (!comparisons.includes(node.operator)) return

      if (isTagRead(node.left) || isTagRead(node.right))
        context.report({
          node,
          message: "Do not compare _tag. Use the union's exhaustive match ($match, .match) so a new variant is a compile error here."
        })
    },
    SwitchStatement: (node) => {
      if (isTagRead(node.discriminant))
        context.report({
          node,
          message: "Do not switch on _tag. Use the union's exhaustive match ($match, .match) so a new variant is a compile error here."
        })
    }
  })
}

const isMethodCall = (node, name) =>
  node?.type === "CallExpression" && node.callee.type === "MemberExpression" && propertyName(node.callee) === name

const noFilterMap = {
  meta: {
    type: "suggestion",
    docs: { description: "A filter followed by a map is one Array.filterMap" }
  },
  create: (context) => ({
    CallExpression: (node) => {
      if (!isMethodCall(node, "map")) return

      if (isMethodCall(node.callee.object, "filter"))
        context.report({
          node,
          message: "Write .filter(...).map(...) as Array.filterMap(items, (item) => keep ? Result.succeed(value) : Result.failVoid)."
        })
    }
  })
}

const returnedValues = (fn) => {
  if (fn.body.type !== "BlockStatement") return [fn.body]

  return fn.body.body.flatMap((statement) => (statement.type === "ReturnStatement" ? [statement.argument] : []))
}

const spreadsName = (node, name) => {
  if (!["ObjectExpression", "ArrayExpression"].includes(node?.type)) return false
  const items = node.type === "ObjectExpression" ? node.properties : node.elements

  return items.some((item) => item?.type === "SpreadElement" && item.argument.type === "Identifier" && item.argument.name === name)
}

const unwrapped = (node) => (node?.type === "ParenthesizedExpression" ? node.expression : node)

const noAccumulatingSpread = {
  meta: {
    type: "suggestion",
    docs: { description: "A reduce does not copy its accumulator into a new object or array on every step" }
  },
  create: (context) => ({
    CallExpression: (node) => {
      if (!isMethodCall(node, "reduce")) return
      const [reducer] = node.arguments

      if (!["ArrowFunctionExpression", "FunctionExpression"].includes(reducer?.type)) return
      const accumulator = reducer.params[0]

      if (accumulator?.type !== "Identifier") return

      if (returnedValues(reducer).some((value) => spreadsName(unwrapped(value), accumulator.name)))
        context.report({
          node,
          message:
            "Spreading the accumulator copies everything so far on each step. Merge records with Record.union (or mergeEnvs), build arrays with map, flatMap or Array.scan, and group with Array.groupBy."
        })
    }
  })
}

const isWideType = (type) => ["TSUnknownKeyword", "TSAnyKeyword"].includes(type?.type)

const noDoubleCast = {
  meta: {
    type: "problem",
    docs: { description: "A value is not cast through unknown or any; mint branded values with Schema.brand" }
  },
  create: (context) => ({
    TSAsExpression: (node) => {
      if (node.expression.type !== "TSAsExpression") return

      if (isWideType(node.expression.typeAnnotation))
        context.report({
          node,
          message: "Casting through unknown or any accepts anything. Make the value with a schema (Schema.brand and its make) instead."
        })
    }
  })
}

const noInGuard = {
  meta: {
    type: "problem",
    docs: { description: "A union is not narrowed by probing for a field with the in operator" }
  },
  create: (context) => ({
    BinaryExpression: (node) => {
      if (node.operator !== "in") return
      context.report({
        node,
        message:
          "Narrowing with `in` pokes for a field, ignores the union's tag and lets the other cases go undecided. Decode the value into a tagged union (Schema or Data.TaggedEnum) where it enters, then use its exhaustive match."
      })
    }
  })
}

const functionTypes = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]

const isElseIf = (ifNode, child) => child === ifNode.alternate && child.type === "IfStatement"

const enclosingIf = (node, child) => {
  if (!node) return undefined

  if (functionTypes.includes(node.type)) return undefined

  if (node.type === "IfStatement" && child !== node.test && !isElseIf(node, child)) return node

  return enclosingIf(node.parent, node)
}

const noNestedIf = {
  meta: {
    type: "suggestion",
    docs: { description: "An if is not written inside another if's body" }
  },
  create: (context) => ({
    IfStatement: (node) => {
      if (node.alternate?.type === "IfStatement")
        context.report({
          node: node.alternate,
          message: "Do not chain else if. Write each case as a guard clause that returns (`if (x) return ...`), or match on a tagged union."
        })

      if (enclosingIf(node.parent, node))
        context.report({
          node,
          message: "Do not nest an if inside another if. Use guard clauses (`if (!x) return`), or pull the inner part into a named step."
        })
    }
  })
}

const isFnPipeline = (node) => {
  const call = node.parent

  if (call?.type !== "CallExpression") return false

  if (call.arguments[0] === node) return false

  if (isEffectMember(call.callee, ["fnUntraced"])) return true

  return isEffectCall(call.callee, ["fn"])
}

const declaredName = (node) => {
  if (node.id) return node.id.name

  if (node.parent?.type === "VariableDeclarator") return node.parent.id.name

  return undefined
}

const maxPositionalParams = {
  meta: {
    type: "suggestion",
    docs: { description: "A function takes at most two positional parameters; more go in one named object" },
    schema: [{ type: "object", properties: { publicApi: { type: "array", items: { type: "string" } } } }]
  },
  create: (context) => {
    const publicApi = context.options[0]?.publicApi ?? []

    const check = (node) => {
      if (node.params.length <= 2) return

      if (isFnPipeline(node)) return

      if (publicApi.includes(declaredName(node))) return

      context.report({
        node,
        message: `This function takes ${node.params.length} positional parameters. Take at most two, and put the rest in one named object.`
      })
    }

    return { FunctionDeclaration: check, FunctionExpression: check, ArrowFunctionExpression: check }
  }
}

const isPipeCall = (node) =>
  node?.type === "CallExpression" && node.callee.type === "MemberExpression" && propertyName(node.callee) === "pipe"

const enclosingPipe = (node) => {
  if (!node?.parent) return undefined

  if (isPipeCall(node.parent) && node.parent.arguments.includes(node)) return node.parent

  return enclosingPipe(node.parent)
}

const noNestedPipe = {
  meta: {
    type: "suggestion",
    docs: { description: "A pipe is a flat chain; a pipe inside a pipe's steps becomes Effect.gen with named yield* steps" }
  },
  create: (context) => ({
    CallExpression: (node) => {
      if (!isPipeCall(node)) return

      if (!enclosingPipe(node)) return

      context.report({
        node,
        message:
          "This pipe sits inside another pipe's steps. Keep pipes flat: write the outer flow as Effect.gen with named yield* steps, or pull the inner chain into a named function."
      })
    }
  })
}

const isLogical = (node) => node?.type === "LogicalExpression" && node.operator !== "??"

const mixesLogic = (node) => {
  const operands = [node.left, node.right].filter(isLogical)

  return operands.some((operand) => operand.operator !== node.operator)
}

const noMixedConditions = {
  meta: {
    type: "suggestion",
    docs: { description: "A condition does not mix && with || or feed a logical chain into a ternary" }
  },
  create: (context) => ({
    ConditionalExpression: (node) => {
      if (isLogical(node.test))
        context.report({
          node: node.test,
          message:
            "Do not put a && or || chain in a ternary's condition. Name it as a helper made of guard clauses, then branch on the helper."
        })
    },
    LogicalExpression: (node) => {
      if (mixesLogic(node))
        context.report({
          node,
          message:
            "Do not mix && and || in one condition: the reader has to know the precedence. Name the parts as a helper made of guard clauses."
        })
    }
  })
}

export default {
  meta: { name: "forkyard" },
  rules: {
    "scoped-processes": scopedProcesses,
    "no-gen-wrapper": noGenWrapper,
    "no-hand-written-tag": noHandWrittenTag,
    "no-filter-map": noFilterMap,
    "no-accumulating-spread": noAccumulatingSpread,
    "no-double-cast": noDoubleCast,
    "no-in-guard": noInGuard,
    "no-nested-if": noNestedIf,
    "no-mixed-conditions": noMixedConditions,
    "max-positional-params": maxPositionalParams,
    "no-nested-pipe": noNestedPipe
  }
}
