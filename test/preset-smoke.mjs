// Isolated DSH Web profile using the shipped presets; no browser or model round.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packages = process.env.DSH_PACKAGES
assert.ok(packages, 'set DSH_PACKAGES to the DSH installation node_modules directory')
const pnpm = process.env.DSH_PNPM
assert.ok(pnpm, 'set DSH_PNPM to the pnpm.mjs entrypoint')
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fs-search-presets-')))
process.env.DSH_HOME = home
process.env.DSH_AGENTS_HOME = path.join(home, 'agents-home')
process.env.DSH_TELEMETRY_DISABLED = '1'
delete process.env.DSH_PROFILE
delete process.env.DSH_PROFILE_DIR
const require = createRequire(path.join(packages, '__anchor__.js'))
const load = (name) => import(pathToFileURL(require.resolve(name)).href)

const { runProfile } = await load('@deepseek-ai/dsh/profile-boot')
const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment')
const { ToolStep } = await load('@deepseek-ai/dsh-tools/pipeline')
const fsSearch = await load('@deepseek-ai/dsh-tool-fs-search')
const root = path.join(home, 'smoke.patch.yml')
fs.writeFileSync(root, '- id: web-runtime\n  config: { printUrl: false, openBrowser: false }\n')
const cwd = path.join(home, 'fixture')
fs.mkdirSync(cwd)
fs.writeFileSync(path.join(cwd, 'sample.txt'), 'header\nALPHA\n尾行\n')
process.chdir(cwd)
let ctx
try {
  ;({ ctx } = await runProfile({
    environment: createLaunchEnvironmentSnapshot([]),
    profile: 'fs-search-smoke', fromDefaultProfile: 'web', patchFiles: [root],
    args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
    packageManager: { command: process.execPath, args: [pnpm], env: {} },
  }))
  const presets = await ctx.agentPresets.list()
  const handles = []
  for (const preset of ['standard', 'cordis', 'ptc']) {
    assert.equal(presets.find((entry) => entry.id === preset)?.broken, undefined, `broken preset: ${preset}`)
    handles.push(await ctx.agents.create({
      sessionId: `fs-search-${preset}`,
      meta: { cwd, agentPreset: preset },
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset) },
    }))
  }
  const searchFibers = [...ctx.registry.get(fsSearch)?.fibers ?? []]
  assert.ok(searchFibers.length >= 3, 'built-in preset search rows mounted')
  const name = 'dsh-fs-search-plus'
  const app = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
  const install = await ctx.pluginManager.installBundle(`file:${app}`, { enabled: false })
  assert.equal(install.application, 'applied', JSON.stringify(install))
  assert.equal((await ctx.pluginManager.listBundles({ names: [name] }))[0]?.enabled, false)
  const enable = await ctx.pluginManager.setBundleEnabled(name, true)
  assert.equal(enable.application, 'applied', JSON.stringify(enable))
  try {
    for (const { agent } of handles) {
      const preset = agent.session.header.agentPreset
      const toolStep = ToolStep.capture(ctx.tools, agent)
      const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, toolStep })
      const args = { pattern: 'alpha', path: '.', ignoreCase: true, context: 1 }
      const call = async (name, input) => {
        const { results } = await ctx.tools.execute({ agent, toolStep, signal: new AbortController().signal,
          calls: [{ type: 'tool-call', id: `grep-${preset}`, name, arguments: JSON.stringify(input) }],
        })
        return results[0].result
      }
      if (preset === 'ptc') {
        assert.equal(toolStep.declarations.some((tool) => tool.name === 'run_code'), true)
        const sdk = (assembly.sections ?? []).map(({ text }) => text).join('\n')
        assert.match(sdk, /ignoreCase\?/)
        assert.match(sdk, /context\?/)
        const result = await call('run_code', { description: 'Check search context', code: `inspect(await tools.grep(${JSON.stringify(args)}))` })
        assert.equal(result.isError, false, JSON.stringify(result))
        assert.match(result.content[0].text, /尾行/)
      } else {
        const declaration = assembly.tools.find((tool) => tool.name === 'grep')
        assert.ok(declaration?.parameters.properties.ignoreCase, `${preset}: enhanced native schema`)
        const result = await call('grep', args)
        assert.equal(result.isError, false, JSON.stringify(result))
        assert.match(result.content[0].text, /尾行/)
      }
      console.log(`${preset}: enhanced declaration and bilingual search results`)
    }
  } finally {
    const disable = await ctx.pluginManager.setBundleEnabled(name, false)
    assert.equal(disable.application, 'applied', JSON.stringify(disable))
  }
  for (const { agent } of handles.slice(0, -1)) {
    assert.equal(Object.hasOwn(ctx.tools.get('grep', agent).parameters.properties, 'ignoreCase'), false)
  }
  console.log('dispose: native declarations restored')
} finally {
  process.chdir(os.tmpdir())
  try { await ctx?.fiber.dispose() }
  finally { fs.rmSync(home, { recursive: true, force: true }) }
}
