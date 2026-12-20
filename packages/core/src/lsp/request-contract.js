/**
 * Declarative LSP request contract, dependency-free runtime validator, and JSON
 * Schema derivation. The table is the single source for accepted fields,
 * validation order, error messages, and the shipped closed request union.
 * Runtime-only rules intentionally remain stricter where JSON Schema cannot
 * express native paths, UTF-8 byte bounds, or exchangeable Unicode text.
 */

import path from "node:path"

const ref = (definition, message) => ({
  ref: definition,
  ...(message === undefined ? {} : { message }),
})

const action = (name) => ({ const: name })

export const LSP_REQUEST_CONTRACT = {
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://omagents.dev/schemas/lsp-request-v1.json",
    title: "OmAgents LSP request v1",
    description:
      "The only shared LSP request contract. Every branch is closed and carries a constant action. Read/preview branches never accept apply tokens; apply branches accept only applyToken (no paths, edit, name, principal, root, or approvePaths). Authority comes from the host's out-of-band InvocationContext and a host-issued grant.",
  },
  errorCode: "invalid_request",
  types: {
    absolutePath: {
      type: "string",
      minLength: 1,
      maxLength: 4096,
      pattern: "^(?:/|[A-Za-z]:[\\\\/]|\\\\\\\\)",
      patternRuntime: false,
      rejectNul: true,
      absoluteNativePath: true,
    },
    position: {
      type: "object",
      additionalProperties: false,
      required: ["line", "character"],
      unknownLast: true,
      message: "the position is not a valid LSP position",
      unknownMessage: "the position has an unknown field",
      fields: {
        line: {
          type: "integer",
          minimum: 0,
          maximum: 10000000,
          message: "the position is not a valid LSP position",
        },
        character: {
          type: "integer",
          minimum: 0,
          maximum: 10000000,
          message: "the position is not a valid LSP position",
        },
      },
    },
    cursor: {
      type: "string",
      minLength: 16,
      maxLength: 256,
      pattern: "^[A-Za-z0-9_-]+$",
    },
    query: {
      type: "string",
      minLength: 1,
      maxLength: 256,
    },
    serverName: {
      type: "string",
      pattern: "^[a-z][a-z0-9_-]{0,31}$",
    },
    range: {
      type: "object",
      additionalProperties: false,
      required: ["start", "end"],
      message: "range must be an LSP range object",
      unknownMessage: "the range has an unknown field",
      fields: {
        start: ref("position"),
        end: ref("position"),
      },
    },
    applyToken: {
      type: "string",
      minLength: 16,
      maxLength: 256,
      pattern: "^[A-Za-z0-9_-]+$",
    },
    transactionId: {
      type: "string",
      minLength: 16,
      maxLength: 64,
      pattern: "^[0-9a-f]+$",
    },
    codeActionId: {
      type: "string",
      minLength: 16,
      maxLength: 256,
      pattern: "^[0-9a-f]+$",
    },
    newName: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      maxUtf8Bytes: 256,
      pattern: "^[^\\u0000\\r\\n]+$",
      rejectUnpairedSurrogates: true,
    },
    formatOptions: {
      type: "object",
      additionalProperties: false,
      required: ["tabSize", "insertSpaces"],
      message: "format options must be an object",
      unknownMessage: "format options contain an unknown field",
      fields: {
        tabSize: {
          type: "integer",
          minimum: 0,
          maximum: 16,
          message: "format options require a bounded tabSize",
        },
        insertSpaces: {
          type: "boolean",
          message: "format options require insertSpaces",
        },
        trimTrailingWhitespace: {
          type: "boolean",
          message: "trimTrailingWhitespace must be a boolean",
        },
        insertFinalNewline: {
          type: "boolean",
          message: "insertFinalNewline must be a boolean",
        },
        trimFinalNewlines: {
          type: "boolean",
          message: "trimFinalNewlines must be a boolean",
        },
      },
    },
    diagnostic: {
      type: "object",
      additionalProperties: false,
      required: ["range", "message"],
      message: "each diagnostic must be an object",
      unknownMessage: "a diagnostic has an unknown field",
      fields: {
        range: ref("range"),
        message: {
          type: "string",
          maxLength: 4096,
          message: "a diagnostic requires a bounded message",
        },
        severity: {
          type: "integer",
          minimum: 1,
          maximum: 4,
          message: "a diagnostic severity must be an integer 1-4",
        },
        code: {
          oneOf: [{ type: "string", maxLength: 128 }, { type: "integer" }],
          message: "a diagnostic code must be a bounded string or an integer",
        },
        source: {
          type: "string",
          maxLength: 128,
          message: "a diagnostic source must be a bounded string",
        },
      },
    },
  },
  actions: [
    {
      action: "diagnostics",
      variants: [
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "file"],
          fields: {
            action: action("diagnostics"),
            file: ref("absolutePath", "file must be an absolute native path"),
            cursor: ref("cursor", "the cursor is invalid"),
          },
        },
      ],
    },
    ...["definition", "type_definition", "implementation"].map((name) => ({
      action: name,
      variants: [
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "file", "position"],
          fields: {
            action: action(name),
            file: ref("absolutePath", "file must be an absolute native path"),
            position: ref("position"),
            cursor: ref("cursor", "the cursor is invalid"),
          },
        },
      ],
    })),
    {
      action: "references",
      variants: [
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "file", "position", "includeDeclaration"],
          fields: {
            action: action("references"),
            file: ref("absolutePath", "file must be an absolute native path"),
            position: ref("position"),
            includeDeclaration: {
              type: "boolean",
              message: "includeDeclaration must be a boolean",
            },
            cursor: ref("cursor", "the cursor is invalid"),
          },
        },
      ],
    },
    {
      action: "hover",
      variants: [
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "file", "position"],
          fields: {
            action: action("hover"),
            file: ref("absolutePath", "file must be an absolute native path"),
            position: ref("position"),
          },
        },
      ],
    },
    {
      action: "symbols",
      variants: [
        {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          exactlyOne: {
            fields: ["file", "query"],
            message: "symbols requires exactly one of file or query",
          },
          fields: {
            action: action("symbols"),
            file: ref("absolutePath", "file must be an absolute native path"),
            query: ref("query", "query must be a bounded string"),
            cursor: ref("cursor", "the cursor is invalid"),
          },
        },
      ],
    },
    ...["status", "capabilities", "reload"].map((name) => ({
      action: name,
      variants: [
        {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          fields: {
            action: action(name),
            server: ref("serverName", "the server name is invalid"),
          },
        },
      ],
    })),
    {
      action: "format",
      variants: [
        {
          when: { field: "apply", notEquals: true },
          type: "object",
          additionalProperties: false,
          required: ["action", "apply", "file", "options"],
          fields: {
            action: action("format"),
            apply: {
              const: false,
              message: "format requires apply:false or apply:true",
            },
            file: ref("absolutePath", "file must be an absolute native path"),
            options: ref("formatOptions"),
            range: ref("range"),
          },
        },
        {
          when: { field: "apply", equals: true },
          type: "object",
          additionalProperties: false,
          required: ["action", "apply", "applyToken"],
          fields: {
            action: action("format"),
            apply: { const: true },
            applyToken: ref("applyToken", "applyToken is invalid"),
          },
        },
      ],
    },
    {
      action: "rename",
      variants: [
        {
          when: { field: "apply", notEquals: true },
          type: "object",
          additionalProperties: false,
          required: ["action", "apply", "file", "position", "newName"],
          fields: {
            action: action("rename"),
            apply: {
              const: false,
              message: "rename requires apply:false or apply:true",
            },
            file: ref("absolutePath", "file must be an absolute native path"),
            position: ref("position"),
            newName: ref("newName", "newName must be a bounded single-line string"),
          },
        },
        {
          when: { field: "apply", equals: true },
          type: "object",
          additionalProperties: false,
          required: ["action", "apply", "applyToken"],
          fields: {
            action: action("rename"),
            apply: { const: true },
            applyToken: ref("applyToken", "applyToken is invalid"),
          },
        },
      ],
    },
    {
      action: "rename_file",
      variants: [
        {
          when: { field: "apply", notEquals: true },
          type: "object",
          additionalProperties: false,
          required: ["action", "apply", "source", "destination"],
          notEqual: {
            fields: ["source", "destination"],
            message: "source and destination must differ",
          },
          fields: {
            action: action("rename_file"),
            apply: {
              const: false,
              message: "rename_file requires apply:false or apply:true",
            },
            source: ref("absolutePath", "source and destination must be absolute native paths"),
            destination: ref(
              "absolutePath",
              "source and destination must be absolute native paths"
            ),
          },
        },
        {
          when: { field: "apply", equals: true },
          type: "object",
          additionalProperties: false,
          required: ["action", "apply", "applyToken"],
          fields: {
            action: action("rename_file"),
            apply: { const: true },
            applyToken: ref("applyToken", "applyToken is invalid"),
          },
        },
      ],
    },
    {
      action: "code_actions",
      fallback: "the code action operation is not supported",
      variants: [
        {
          when: { field: "operation", equals: "list" },
          type: "object",
          additionalProperties: false,
          required: ["action", "operation", "file", "range"],
          fields: {
            action: action("code_actions"),
            operation: { const: "list" },
            file: ref("absolutePath", "file must be an absolute native path"),
            range: ref("range"),
            diagnostics: {
              type: "array",
              maxItems: 100,
              items: ref("diagnostic"),
              message: "diagnostics must be an array",
              maxItemsMessage: "too many diagnostics were supplied",
            },
          },
        },
        {
          when: { field: "operation", equals: "select" },
          type: "object",
          additionalProperties: false,
          required: ["action", "operation", "file", "range", "codeActionId"],
          fields: {
            action: action("code_actions"),
            operation: { const: "select" },
            file: ref("absolutePath", "file must be an absolute native path"),
            range: ref("range"),
            codeActionId: ref("codeActionId", "codeActionId is invalid"),
          },
        },
        {
          when: { field: "operation", equals: "apply" },
          type: "object",
          additionalProperties: false,
          required: ["action", "operation", "applyToken"],
          fields: {
            action: action("code_actions"),
            operation: { const: "apply" },
            applyToken: ref("applyToken", "applyToken is invalid"),
          },
        },
      ],
    },
    {
      action: "recovery",
      fallback: "the recovery decision is not supported",
      variants: [
        {
          when: { field: "decision", equals: "inspect" },
          type: "object",
          additionalProperties: false,
          required: ["action", "decision"],
          exactlyOne: {
            fields: ["transactionId", "applyToken"],
            message: "recovery inspect requires exactly one of transactionId or applyToken",
          },
          fields: {
            action: action("recovery"),
            decision: { const: "inspect" },
            transactionId: ref("transactionId", "transactionId is invalid"),
            applyToken: ref("applyToken", "applyToken is invalid"),
          },
        },
        {
          when: { field: "decision", values: ["accept", "rollback"] },
          type: "object",
          additionalProperties: false,
          required: ["action", "decision", "transactionId"],
          fields: {
            action: action("recovery"),
            decision: { enum: ["accept", "rollback"] },
            transactionId: ref("transactionId", "transactionId is invalid"),
          },
        },
      ],
    },
  ],
}

export const LSP_ACTIONS = Object.freeze(LSP_REQUEST_CONTRACT.actions.map((entry) => entry.action))

const ACTIONS = new Map(LSP_REQUEST_CONTRACT.actions.map((entry) => [entry.action, entry]))

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function failure(message) {
  return { code: LSP_REQUEST_CONTRACT.errorCode, message }
}

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function validateFields(value, rule) {
  const required = new Set(rule.required ?? [])
  for (const [name, fieldRule] of Object.entries(rule.fields ?? {})) {
    if (value[name] === undefined && !required.has(name)) continue
    const error = validateRule(value[name], fieldRule)
    if (error) return error
  }
  return undefined
}

function validateUnknownFields(value, rule) {
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(rule.fields ?? {}, key)) {
      return failure(rule.unknownMessage ?? "the request has an unknown field")
    }
  }
  return undefined
}

function validateRule(value, rule) {
  if (rule.ref !== undefined) {
    const definition = LSP_REQUEST_CONTRACT.types[rule.ref]
    return validateRule(
      value,
      rule.message === undefined ? definition : { ...definition, message: rule.message }
    )
  }
  if (rule.oneOf !== undefined) {
    return rule.oneOf.some((candidate) => validateRule(value, candidate) === undefined)
      ? undefined
      : failure(rule.message)
  }
  if (rule.const !== undefined) {
    return value === rule.const ? undefined : failure(rule.message)
  }
  if (rule.enum !== undefined) {
    return rule.enum.includes(value) ? undefined : failure(rule.message)
  }

  if (rule.type === "object") {
    if (!isPlainObject(value)) return failure(rule.message)
    if (!rule.unknownLast) {
      const error = validateUnknownFields(value, rule)
      if (error) return error
    }
    const fieldError = validateFields(value, rule)
    if (fieldError) return fieldError
    if (rule.unknownLast) return validateUnknownFields(value, rule)
    return undefined
  }

  if (rule.type === "array") {
    if (!Array.isArray(value)) return failure(rule.message)
    if (rule.maxItems !== undefined && value.length > rule.maxItems) {
      return failure(rule.maxItemsMessage ?? rule.message)
    }
    for (const item of value) {
      const error = validateRule(item, rule.items)
      if (error) return error
    }
    return undefined
  }

  if (rule.type === "boolean") {
    return typeof value === "boolean" ? undefined : failure(rule.message)
  }

  if (rule.type === "integer") {
    if (
      !Number.isInteger(value) ||
      (rule.minimum !== undefined && value < rule.minimum) ||
      (rule.maximum !== undefined && value > rule.maximum)
    ) {
      return failure(rule.message)
    }
    return undefined
  }

  if (rule.type === "string") {
    if (
      typeof value !== "string" ||
      (rule.minLength !== undefined && value.length < rule.minLength) ||
      (rule.maxLength !== undefined && value.length > rule.maxLength) ||
      (rule.maxUtf8Bytes !== undefined && Buffer.byteLength(value, "utf8") > rule.maxUtf8Bytes) ||
      (rule.pattern !== undefined &&
        rule.patternRuntime !== false &&
        !new RegExp(rule.pattern).test(value)) ||
      (rule.rejectNul === true && value.includes("\u0000")) ||
      (rule.rejectUnpairedSurrogates === true && hasUnpairedSurrogate(value)) ||
      (rule.absoluteNativePath === true && !path.isAbsolute(value))
    ) {
      return failure(rule.message)
    }
    return undefined
  }

  throw new TypeError(`unsupported LSP contract rule: ${JSON.stringify(rule)}`)
}

function matchesVariant(request, variant) {
  const when = variant.when
  if (when === undefined) return true
  const value = request[when.field]
  if (Object.hasOwn(when, "equals")) return value === when.equals
  if (Object.hasOwn(when, "notEquals")) return value !== when.notEquals
  if (when.values !== undefined) return when.values.includes(value)
  throw new TypeError(`unsupported LSP contract selector: ${JSON.stringify(when)}`)
}

function validateVariant(request, variant) {
  const unknownError = validateUnknownFields(request, variant)
  if (unknownError) return unknownError

  if (variant.exactlyOne !== undefined) {
    const [left, right] = variant.exactlyOne.fields
    if ((request[left] !== undefined) === (request[right] !== undefined)) {
      return failure(variant.exactlyOne.message)
    }
  }

  const fieldError = validateFields(request, variant)
  if (fieldError) return fieldError

  if (variant.notEqual !== undefined) {
    const [left, right] = variant.notEqual.fields
    if (request[left] === request[right]) return failure(variant.notEqual.message)
  }
  return undefined
}

/** Return the first contract failure, or undefined when the request is valid. */
export function validateLspRequest(request) {
  if (!isPlainObject(request)) return failure("the request must be an object")
  if (typeof request.action !== "string" || !ACTIONS.has(request.action)) {
    return failure("the request action is not supported")
  }
  const entry = ACTIONS.get(request.action)
  const variant = entry.variants.find((candidate) => matchesVariant(request, candidate))
  if (variant === undefined) {
    return failure(entry.fallback ?? "the request action is not supported")
  }
  return validateVariant(request, variant)
}

function schemaFor(rule) {
  if (rule.ref !== undefined) return { $ref: `#/$defs/${rule.ref}` }

  const schema = {}
  for (const key of [
    "type",
    "additionalProperties",
    "const",
    "enum",
    "minLength",
    "maxLength",
    "pattern",
    "minimum",
    "maximum",
    "maxItems",
  ]) {
    if (rule[key] !== undefined) schema[key] = rule[key]
  }
  if (rule.required !== undefined) schema.required = [...rule.required]
  if (rule.fields !== undefined) {
    schema.properties = Object.fromEntries(
      Object.entries(rule.fields).map(([name, fieldRule]) => [name, schemaFor(fieldRule)])
    )
  }
  if (rule.items !== undefined) schema.items = schemaFor(rule.items)
  if (rule.oneOf !== undefined) schema.oneOf = rule.oneOf.map(schemaFor)
  if (rule.exactlyOne !== undefined) {
    const [left, right] = rule.exactlyOne.fields
    schema.oneOf = [
      { required: [left], not: { required: [right] } },
      { required: [right], not: { required: [left] } },
    ]
  }
  return schema
}

/** Derive the complete shipped JSON Schema from the same declarative table. */
export function deriveLspRequestSchema() {
  return {
    ...LSP_REQUEST_CONTRACT.schema,
    oneOf: LSP_REQUEST_CONTRACT.actions.flatMap((entry) =>
      entry.variants.map((variant) => schemaFor(variant))
    ),
    $defs: Object.fromEntries(
      Object.entries(LSP_REQUEST_CONTRACT.types).map(([name, rule]) => [name, schemaFor(rule)])
    ),
  }
}
