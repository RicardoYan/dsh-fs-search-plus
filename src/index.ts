/**
 * dsh-fs-search-plus — extend the built-in `glob` / `grep` tools from the outside.
 *
 * DSH ships both tools in `@deepseek-ai/dsh-tool-fs-search`, driven by the
 * packaged ripgrep binary. Extend their definition during official registration,
 * and pass the local call's options to the official plugin's subprocess getter
 * via async context. Keep definition identity, tool scopes, preset config,
 * retention, presentation and spill owned by DSH.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { apply as applySearch } from '@deepseek-ai/dsh-tool-fs-search'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-fs-search-plus'

const LOG = '[fs-search-plus]'

/** How many `stat` calls the reorder keeps in flight. */
const STAT_CONCURRENCY = 32

/** The model-supplied arguments of the call being dispatched. */
type SearchTool = 'glob' | 'grep'

interface CallScope {
  readonly tool: SearchTool
  readonly args: Record<string, unknown>
}

/**
 * Carry one official search's options through to its local spawn, even across
 * awaits and the timeout policy's substitution of `exec.signal`.
 */
const currentCall = new AsyncLocalStorage<CallScope>()

/** Whether this argv is a ripgrep invocation; matched on the base name so no install path is spelled here. */
function isRipgrepArgv(argv: readonly string[] | undefined): boolean {
  const head = argv?.[0]
  return typeof head === 'string' && /(^|[\\/])rg(\.exe)?$/iu.test(head)
}

/** The index of the `--` separator, or `-1`. */
const separatorIndex = (argv: readonly string[]): number => argv.indexOf('--')

/**
 * Insert one flag before the `--` separator. Everything after the separator is
 * a path, so a trailing `--follow` would be searched for as a file name.
 */
function insertFlag(argv: readonly string[], flag: string): string[] {
  const next = [...argv]
  const separator = separatorIndex(next)
  if (separator === -1) next.push(flag)
  else next.splice(separator, 0, flag)
  return next
}

/**
 * Drop every `--sort` spelling from a glob argv.
 *
 * `glob` always appends `--sort=modified`, and ripgrep forces a single thread
 * whenever a sort is requested (`hiargs.rs`: `threads = if sort.is_some() { 1 }`
 * plus `assert_eq!(1, self.threads, "sorting implies single threaded")`). The
 * ordering is produced here instead, so the walk can stay parallel.
 * @param argv - the original vector.
 * @returns a vector without `--sort`, and whether any was present.
 */
function stripSort(argv: readonly string[]): { argv: string[]; sorting: boolean } {
  let sorting = false
  const kept: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--') {
      kept.push(...argv.slice(i))
      break
    }
    if (arg === '--sort') {
      sorting = true
      i++ // drop the value too
      continue
    }
    if (arg.startsWith('--sort=')) {
      sorting = true
      continue
    }
    kept.push(arg)
  }
  return { argv: kept, sorting }
}

/**
 * The error raised for a model-supplied argument this plugin cannot honour.
 *
 * A plain `Error` is an ordinary tool argument error: the registry catches it,
 * reports it as the tool result's message, and the model can correct itself and
 * retry. That is the only acceptable outcome for a value whose type is wrong —
 * dropping it silently would run a *different* search than the one requested,
 * and changing it silently (a cap, a coercion) is the same problem.
 * @param name - the argument name as the schema spells it.
 * @param expected - what the schema accepts.
 * @param value - what arrived.
 */
function badArgument(name: string, expected: string, value: unknown): Error {
  return new Error(`${name} must be ${expected}, got ${JSON.stringify(value)}`)
}

/** A boolean argument, or `undefined` when absent. Throws when present and not a boolean. */
function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw badArgument(name, 'true or false', value)
  return value
}

/**
 * A positive-integer argument, or `undefined` when absent.
 *
 * No upper bound is imposed: ripgrep clamps context to the file's own length,
 * and the tool's `rawOutputMaxBytes` already rejects an oversized result with a
 * clear message. Silently capping a value the model supplied would change the
 * answer without saying so.
 */
function optionalCount(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw badArgument(name, 'a positive integer', value)
  }
  return value
}

/**
 * A ripgrep `--type` name, or `undefined` when absent.
 *
 * The character set is ripgrep's own type-name grammar. There is deliberately no
 * length cap: ripgrep validates the name against its built-in list and fails the
 * run for an unknown one, which the tool already surfaces as an argument error.
 */
const FILE_TYPE = /^[A-Za-z0-9_+-]+$/

/** A `--type` name, or `undefined` when absent. Throws when present and malformed. */
function optionalFileType(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !FILE_TYPE.test(value)) {
    throw badArgument('type', 'a ripgrep file type name such as "ts" or "py"', value)
  }
  return value
}

/**
 * Translate the model's `grep` extensions into ripgrep flags.
 * @param argv - the tool's own argv.
 * @param args - the call's arguments.
 * @returns the widened argv, and whether context frames have to be promoted.
 * @throws Error when a supplied argument has the wrong type.
 */
function addGrepFlags(argv: readonly string[], args: Record<string, unknown>): { argv: string[]; context: boolean } {
  // Validate everything before touching argv, so a rejected call changes nothing.
  const ignoreCase = optionalBoolean(args.ignoreCase, 'ignoreCase')
  const type = optionalFileType(args.type)
  const after = optionalCount(args.after, 'after')
  const before = optionalCount(args.before, 'before')
  const context = optionalCount(args.context, 'context')

  const flags: string[] = []
  // No duplicate guard on any of these: `buildGrepCommand` emits a fixed vector
  // (`--json`, `--regexp=`, an optional `--glob=`, then `--`), so nothing here can
  // already be present, and ripgrep accepts a repeated flag either way.
  if (ignoreCase === true) flags.push('--ignore-case')
  if (type !== undefined) flags.push(`--type=${type}`)
  if (after !== undefined) flags.push(`--after-context=${after}`)
  if (before !== undefined) flags.push(`--before-context=${before}`)
  if (context !== undefined) flags.push(`--context=${context}`)
  let next = [...argv]
  for (const flag of flags) next = insertFlag(next, flag)
  return { argv: next, context: after !== undefined || before !== undefined || context !== undefined }
}

/** One collected stream, re-read after the process settles. */
interface CollectedReader {
  readFrom(fromByte: number): { text: string; nextOffset: number; lossy: boolean }
}

/** `mtime` for one path, `0` when it cannot be read (a dangling link, a file removed mid-walk). */
async function mtimeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Reorder one glob result newest-first.
 *
 * `--sort=modified` is ascending, and `glob` has no reverse: the 100 paths it
 * keeps are the *oldest* ones. Statting the complete list and sorting it here
 * restores the order the tool's own description promises.
 *
 * Every path is statted, whatever the list length: the shipped tool promises
 * modification-time order unconditionally, so degrading to walk order above some
 * count would break that promise silently. Measured on 50,000 files, the whole
 * stat-and-sort pass costs ~0.4 s while ripgrep's own `--sort=modified` walk
 * costs ~1.2 s, so the parallel replacement stays ahead even at that size.
 * @param paths - ripgrep's paths, in walk order.
 * @param cwd - the directory ripgrep ran in; printed paths are resolved against it.
 * @returns the paths newest-first.
 */
async function newestFirst(paths: string[], cwd: string): Promise<string[]> {
  const stamped = paths.map((path) => ({ path, mtime: 0 }))
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= stamped.length) return
      const entry = stamped[index]
      if (entry === undefined) return
      entry.mtime = await mtimeOf(resolve(cwd, entry.path))
    }
  }
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, stamped.length) }, worker))
  // Stable sort: equal timestamps keep ripgrep's own order.
  stamped.sort((a, b) => b.mtime - a.mtime)
  return stamped.map((entry) => entry.path)
}

/**
 * Promote ripgrep's `context` records to `match` records.
 *
 * `grep`'s `parseRecord` drops every non-`match` record, so a context frame
 * that arrived intact still never reaches the model. Re-typing the record is
 * the only lever a patch has, and it keeps the payload (`data.path`,
 * `data.line_number`, `data.lines`) exactly as ripgrep reported it.
 * @param text - one complete `--json` stream.
 * @returns the rewritten stream, or `undefined` when nothing had to change.
 */
function promoteContext(text: string): string | undefined {
  let changed = false
  const lines = text.split('\n').map((line) => {
    if (line.length < 2 || line.charCodeAt(0) !== 0x7b /* { */) return line
    let record: { type?: unknown }
    try {
      record = JSON.parse(line) as { type?: unknown }
    } catch {
      return line
    }
    if (record === null || typeof record !== 'object' || record.type !== 'context') return line
    changed = true
    return JSON.stringify({ ...record, type: 'match' })
  })
  return changed ? lines.join('\n') : undefined
}

type Spawn = (spec: SubprocessSpawnSpec) => SubprocessHandle

/** Decorate only the official search's local subprocess, not the shared provider. */
function spawnSearch(spawn: Spawn, spec: SubprocessSpawnSpec, call: CallScope): SubprocessHandle {
  if (!isRipgrepArgv(spec.argv)) return spawn(spec)
  let argv = [...spec.argv]
  if (call.args.follow !== false) argv = insertFlag(argv, '--follow')

  let sorting = false
  let context = false
  if (call.tool === 'glob') {
    const glob = stripSort(argv)
    argv = glob.argv
    sorting = glob.sorting
  } else {
    const grep = addGrepFlags(argv, call.args)
    argv = grep.argv
    context = grep.context
  }

  const handle = spawn({ ...spec, argv })
  if (!sorting && !context) return handle

  let rewritten: CollectedReader | undefined
  const done = handle.done.then(async (outcome) => {
    const read = handle.collected.stdout?.readFrom(0)
    // Keep original status and stderr: DSH classifies partial results and failures.
    if (!read || read.lossy || read.text.length === 0 || spec.signal?.aborted) return outcome
    const text = context ? promoteContext(read.text)
      : `${(await newestFirst(read.text.split('\n').filter(Boolean), spec.cwd)).join('\n')}\n`
    if (text !== undefined) {
      const bytes = Buffer.from(text)
      rewritten = { readFrom: (offset) => ({ text: bytes.subarray(offset).toString(), nextOffset: bytes.length, lossy: false }) }
    }
    return outcome
  })
  return new Proxy(handle, {
    get(target, prop) {
      if (prop === 'done') return done
      if (prop === 'collected' && rewritten !== undefined) return { ...target.collected, stdout: rewritten }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// ---------------------------------------------------------------- schema layer

const FOLLOW_DESCRIPTION =
  'Follow symbolic links and directory junctions while walking the tree. Defaults to true; pass false to search the literal tree only.'

/** The one description used for both tools' `follow` field verbatim. */
const EXTRA_PROPERTIES: Record<SearchTool, Record<string, { type: string; description: string }>> = {
  glob: {
    follow: { type: 'boolean', description: FOLLOW_DESCRIPTION },
  },
  grep: {
    follow: { type: 'boolean', description: FOLLOW_DESCRIPTION },
    ignoreCase: { type: 'boolean', description: 'Match case-insensitively.' },
    after: {
      type: 'number',
      description: 'Also return this many lines after each match. Those lines are reported like matches.',
    },
    before: {
      type: 'number',
      description: 'Also return this many lines before each match. Those lines are reported like matches.',
    },
    context: {
      type: 'number',
      description: 'Also return this many lines before and after each match. Those lines are reported like matches.',
    },
    type: {
      type: 'string',
      description: 'Restrict the search to one ripgrep file type, e.g. "ts", "py", "rust".',
    },
  },
}

/** Validate before the official body so failures do not become generic ripgrep launch errors. */
function validateArguments(tool: SearchTool, args: Record<string, unknown>): void {
  optionalBoolean(args.follow, 'follow')
  if (tool !== 'grep') return
  optionalBoolean(args.ignoreCase, 'ignoreCase')
  optionalFileType(args.type)
  optionalCount(args.after, 'after')
  optionalCount(args.before, 'before')
  optionalCount(args.context, 'context')
}

/** Keep the definition and parameters object that DSH's validator and spill close over. */
function enhance(definition: ToolDefinition): boolean {
  const tool = definition.name
  if (tool !== 'glob' && tool !== 'grep') return false
  const properties = definition.parameters.properties
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) return false
  const added = Object.entries(EXTRA_PROPERTIES[tool]).filter(([key]) => !Object.hasOwn(properties, key))
  for (const [key, schema] of added) Object.assign(properties, { [key]: { ...schema, description: `Local host only. ${schema.description}` } })
  const localKeys = added.map(([key]) => key)
  const execute = definition.execute
  definition.execute = async function (raw, exec) {
    const args = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    if (exec.host !== undefined) {
      const local = localKeys.filter((key) => Object.hasOwn(args, key))
      if (local.length !== 0) throw new Error(`Only the local host supports ${tool} options: ${local.join(', ')}`)
      return execute.call(this, raw, exec)
    }
    validateArguments(tool, args)
    return currentCall.run({ tool, args }, () => execute.call(this, raw, exec))
  }
  return true
}

export async function apply(ctx: Context): Promise<void> {
  const enhanced = new WeakSet<Fiber>()
  // Match the consuming plugin callback, not the row id or shared service.
  // This reaches each preset's official search row without replacing its config.
  const stop = ctx.on('internal/get', (consumer, service, _error, next) => {
    const value: unknown = next()
    if (service !== 'tools' && service !== 'subprocess') return value
    const fiber = consumer.fiber
    if (fiber.runtime?.callback !== applySearch) return value
    if (service === 'tools') {
      return new Proxy(value as Context['tools'], {
        get(target, prop) {
          if (prop !== 'register') return Reflect.get(target, prop)
          return (definition: ToolDefinition) => {
            const extended = enhance(definition)
            const dispose = target.register(definition)
            if (extended) enhanced.add(fiber)
            return dispose
          }
        },
      })
    }
    const call = currentCall.getStore()
    if (call === undefined) return value
    return new Proxy(value as Context['subprocess'], {
      get(target, prop) {
        if (prop !== 'spawn') return Reflect.get(target, prop)
        return (spec: SubprocessSpawnSpec) => spawnSearch(target.spawn.bind(target), spec, call)
      },
    })
  }, { global: true })

  const searchFibers = () => [...(ctx.registry.get(applySearch)?.fibers ?? [])]
  const restart = async (fiber: Fiber): Promise<void> => {
    if (fiber.uid === null) return
    try { await fiber.restart() }
    catch (error) { ctx.logger.warn(`${LOG} failed to restart ${fiber.name}: ${String(error)}`) }
  }
  ctx.effect(() => async () => {
    stop()
    await Promise.all(searchFibers().filter((fiber) => enhanced.has(fiber)).map(restart))
  })
  // Already-mounted presets need to register once through the hook. New preset
  // revisions and any later config reload naturally pass through it as well.
  await Promise.all(searchFibers().map(async (fiber) => {
    try { await fiber.await() } catch { return }
    if (!enhanced.has(fiber)) await restart(fiber)
  }))
}
