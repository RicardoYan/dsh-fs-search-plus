// Guards the type chain this plugin depends on.
//
// Fail type checking if the service declarations used by the search hook vanish.
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** `'ANY'` when a type collapsed to `any` (its declaration is gone). */
type Verdict<T> = 0 extends 1 & T ? 'ANY' : 'TYPED'

// The two service seats this plugin hangs off must stay typed at the Context.
export const subprocessSeat: Verdict<Context['subprocess']> = 'TYPED'
export const toolsSeat: Verdict<Context['tools']> = 'TYPED'

// The seam shapes the wrapper reads: a change here is a change in what runs.
export const spawnArgv: keyof SubprocessSpawnSpec = 'argv'
export const spawnCwd: keyof SubprocessSpawnSpec = 'cwd'
export const handleCollected: keyof SubprocessHandle = 'collected'
export const readerOffset: keyof SubprocessOutputReader = 'readFrom'

export const schemaParameters: keyof ToolDefinition = 'parameters'

// The wrapper type itself must stay callable, not `any`.
export const spawnType: Verdict<SubprocessHandle> = 'TYPED'
