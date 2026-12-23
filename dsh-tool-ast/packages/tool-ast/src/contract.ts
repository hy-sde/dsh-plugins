// Ported from @oh-my-pi/pi-coding-agent (https://github.com/can1357/oh-my-pi). MIT License. Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük.
// The shared part of the two model-facing contracts. Keep search's optional path
// and edit's mandatory scope separate; validation order and diagnostics are observable.
import { AST_STRICTNESSES } from './core.ts'
import type { AstStrictness } from './core.ts'

export interface SearchArgs {
  pat: string
  path?: string
  include?: string
  lang?: string
  strictness?: AstStrictness
}

export interface EditArgs extends SearchArgs {
  rewrite: string
  apply?: boolean
}

type Scope = {
  path: string | undefined
  include: string | undefined
  lang: string | undefined
  strictness: AstStrictness | undefined
}

const keys = {
  ast_grep: ['pat', 'path', 'include', 'lang', 'strictness'],
  ast_edit: ['pat', 'rewrite', 'path', 'include', 'lang', 'strictness', 'apply'],
}

function nonBlank(key: string, result: string | undefined) {
  if (result === '') throw new Error(`${key} must be a non-empty string`)
  return result
}

export function scope(args: EditArgs, tool: 'ast_edit'): Scope & { path: string }
export function scope(args: SearchArgs, tool: 'ast_grep'): Scope
export function scope(args: SearchArgs, tool: keyof typeof keys): Scope {
  for (const key of Object.keys(args)) {
    if (!keys[tool].includes(key)) throw new Error(`unknown argument "${key}" — ${tool} accepts: ${keys[tool].join(', ')}`)
  }
  if (!args.pat.trim()) throw new Error('pat must be a non-empty string')
  if (tool === 'ast_edit' && args.path === undefined) {
    throw new Error('path is required: pass the file or directory to rewrite (ast_edit does not fall back to the session workspace)')
  }
  // A direct JS caller can bypass DSH's types. Null is not an omitted edit scope.
  const path = tool === 'ast_edit' ? args.path!.trim() : args.path?.trim()
  if (path === '') throw new Error('path must be a non-empty string')
  const include = nonBlank('include', args.include?.trim())
  const lang = nonBlank('lang', args.lang?.trim())
  const strictness = args.strictness
  if (strictness !== undefined && !AST_STRICTNESSES.includes(strictness)) {
    throw new Error(`strictness must be one of ${AST_STRICTNESSES.join(', ')}`)
  }
  return { path, include, lang, strictness }
}

// Fresh descriptors (including enum arrays) for each registration; different tool
// instances must not share objects that a host is allowed to decorate.
export const pattern = () => ({
  type: 'string', required: true, description: 'AST pattern to match, in ast-grep syntax. Must be non-empty.',
}) as const

export function filters(action: 'search' | 'rewrite') {
  return {
    include: { type: 'string', description: `One glob filter for which files to ${action} (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.` },
    lang: { type: 'string', description: 'Force the language for pattern + targets (e.g. "Python", "Rust", "TypeScript"). Normally inferred from file extensions.' },
    strictness: {
      type: 'string', enum: [...AST_STRICTNESSES],
      description: 'How strictly the pattern node kinds must match. "smart" is the default; "ast" ignores comments and trivia'
        + (action === 'search' ? '; "signature" matches node kinds without text.' : '.'),
    },
  } as const
}

export const object = <const P>(properties: P) => ({ type: 'object', additionalProperties: false, properties }) as const
export const list = <const I>(items: I) => ({ type: 'array', required: true, items }) as const
export const field = <T extends 'string' | 'integer' | 'boolean'>(type: T) => ({ type, required: true }) as const
export const nullableText = () => ({ oneOf: [{ type: 'string' }, { type: 'null' }], required: true }) as const
