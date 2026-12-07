import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const SESSION = 'session-1'

// Where each platform's script writes its runs, and the variable it reads.
const PLACES = {
  windows: { env: { TEMP: 'C:\\Temp' }, root: 'C:\\Temp\\cross-model-runs', sep: '\\' },
  macos: { env: { TMPDIR: '/var/folders/xy/T/' }, root: '/var/folders/xy/T/cross-model-runs', sep: '/' },
} as const

const PANE = {
  plugin: 'cross-model-view',
  component: 'Pane',
  requestId: 'cross-model-view',
  props: {
    title: '异构委派',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

type Run = {
  id: string
  state: 'running' | 'done' | 'failed'
  session?: string
  via?: string
  model?: string
  steps?: string
  out?: string
  prompt?: string
}

const STEPS = [
  'codex: 我先带行号读取文件。',
  '  $ Get-Content ledger.go  [succeeded in 22ms]',
  '  | 16     l.mu.Lock()',
  '  | 18         return false',
  '',
].join('\n')

// What the delegation script leaves in each run's folder, as the mod reads it.
function world(on: On, runs: readonly Run[], platform: keyof typeof PLACES = 'windows'): void {
  const { env, root, sep } = PLACES[platform]
  const files: Record<string, string | undefined> = {}
  for (const run of runs) {
    const dir = `${root}${sep}${run.id}`
    files[`${dir}${sep}meta.json`] = JSON.stringify({
      id: run.id,
      session: run.session ?? SESSION,
      via: run.via ?? 'codex',
      mode: 'exec',
      model: run.model ?? 'gpt-6.2-sol',
      effort: 'high',
      sandbox: 'read-only',
      cwd: 'D:\\repo\\rise',
      startedAt: 1000,
      timeoutSec: 1800,
      state: run.state,
      exit: run.state === 'done' ? 0 : null,
      elapsedSec: run.state === 'running' ? 0 : 53,
      tokens: '18,726',
      out: `${dir}${sep}out.md`,
      prompt: run.prompt ?? `审查 ${run.id}`,
    })
    files[`${dir}${sep}steps.log`] = run.steps
    files[`${dir}${sep}out.md`] = run.out
  }

  // Nothing sits beneath the plugin: each hook here stands for the engine.
  mock.env(on, { ...env, CLAUDE_CODE_SESSION_ID: SESSION })
  on('session.info', () => ({ value: { transcriptPath: '', platform } }))
  mock.clock(on, { now: 31000 })
  on('command.register', () => ({ value: { command: 'cross-model-view' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // A path not absolute on this machine reaches the hooks prefixed with the working directory
  const given = (path: string) => path.slice(Math.max(0, path.indexOf(root)))
  on('fs.exists', (_, e) => ({ value: given(e.path) === root }))
  on('fs.list', () => ({
    value: runs.map(run => ({
      name: run.id,
      kind: 'dir' as const,
      size: 0,
      mtimeMs: 0,
      isLink: false,
    })),
  }))
  on('fs.read', (_, e) => {
    const text = files[given(e.path)]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)

    return { value: text }
  })
}

// Whether the words are anywhere in the drawing: the root's text is all of it.
async function shows(
  ui: { find: (query: { text: RegExp }) => Promise<unknown> },
  words: RegExp,
): Promise<boolean> {
  return (await ui.find({ text: words })) !== undefined
}

test('a finished run opens on its answer, with its steps a press away', async ($, on) => {
  const id = '20261118-100000-done01'
  world(on, [{ id, state: 'done', steps: STEPS, out: '第 18 行提前返回时没有解锁。' }])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })

    // Done: the answer is unfolded, the steps are one line saying how many.
    expect(await shows(ui, /✓ 完成 · 53s · 18,726 tokens/)).toBe(true)
    expect(await shows(ui, /codex · sol · high · 委派/)).toBe(true)
    expect(await shows(ui, /提前返回时没有解锁/)).toBe(true)
    expect(await shows(ui, /过程 · 2 步/)).toBe(true)
    expect(await shows(ui, /带行号读取/)).toBe(false)

    // Unfold the steps: what codex said and the command it ran.
    await ui.press({ key: `steps:${id}` })
    expect(await shows(ui, /带行号读取/)).toBe(true)
    expect(await shows(ui, /\$ Get-Content ledger\.go ✓ 22ms/)).toBe(true)
    expect(await shows(ui, /l\.mu\.Lock/)).toBe(false)

    // Unfold the command: the head of its output.
    await ui.press({ key: `out:${id}:1` })
    expect(await shows(ui, /l\.mu\.Lock/)).toBe(true)

    // Fold the answer, then the whole run.
    await ui.press({ key: `final:${id}` })
    expect(await shows(ui, /提前返回时没有解锁/)).toBe(false)
    await ui.press({ key: `run:${id}` })
    expect(await shows(ui, /完成/)).toBe(false)
    expect(await shows(ui, /审查 20261118-100000-done01/)).toBe(true)

    // Back to how it opened, for the next surface.
    await ui.press({ key: `run:${id}` })
    await ui.press({ key: `final:${id}` })
    await ui.press({ key: `out:${id}:1` })
    await ui.press({ key: `steps:${id}` })
    await ui.unmount()
  }
})

test('a running run opens on its steps', async ($, on) => {
  world(on, [
    { id: '20261118-100100-run001', state: 'running', steps: 'codex: 正在核对循环边界。\n' },
  ])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })

    // Started at 1000 on a clock that reads 31000: thirty seconds in. A
    // surface draws the Progress as its own element or as a line of text.
    expect(await shows(ui, /运行中 · 30s/)).toBe(true)
    expect(await shows(ui, /核对循环边界/)).toBe(true)
    expect(await shows(ui, /最终答复/)).toBe(false)
    await ui.unmount()
  }
})

test('an older run starts folded and loads when unfolded', async ($, on) => {
  const older = '20261118-100200-old001'
  const newer = '20261118-100300-new001'
  world(on, [
    { id: older, state: 'done', steps: STEPS, out: '旧的一次：没有问题。' },
    { id: newer, state: 'done', steps: STEPS, out: '新的一次：有锁泄漏。' },
  ])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await shows(ui, /委派运行 · 2 次/)).toBe(true)
  expect(await shows(ui, /新的一次/)).toBe(true)
  expect(await shows(ui, /旧的一次/)).toBe(false)

  await ui.press({ key: `run:${older}` })
  expect(await shows(ui, /旧的一次/)).toBe(true)

  await ui.press({ key: 'close-all' })
  expect(await shows(ui, /新的一次/)).toBe(false)
  expect(await shows(ui, /旧的一次/)).toBe(false)

  await ui.press({ key: 'open-all' })
  expect(await shows(ui, /新的一次/)).toBe(true)
  expect(await shows(ui, /旧的一次/)).toBe(true)
  await ui.unmount()
})

test('a run is titled by what it was asked, each path cut to its file name', async ($, on) => {
  const id = '20261118-100350-title1'
  // The prompt as a caller writes it: a long absolute path in the first line.
  world(on, [
    {
      id,
      state: 'done',
      steps: STEPS,
      out: '没有问题。',
      prompt:
        '分两步检查 C:\\Users\\someone\\AppData\\Local\\Temp\\scratch\\ledger.go ，每步之前说一句。\n第二行不该出现。',
    },
  ])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await shows(ui, /分两步检查 ledger\.go ，每步之前说一句。/)).toBe(true)
  expect(await shows(ui, /AppData/)).toBe(false)
  expect(await shows(ui, /第二行不该出现/)).toBe(false)
  await ui.unmount()
})

test("on macOS, runs are read from under TMPDIR and titled by file name", async ($, on) => {
  const id = '20261207-160413-mac001'
  world(
    on,
    [
      {
        id,
        state: 'done',
        steps: STEPS,
        out: '核对了两次 token。',
        prompt: '在 /Users/someone/repo/src/Grains/PlayerGrain.Session.cs 里找 Resume。\n第二行不该出现。',
      },
    ],
    'macos',
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect(await shows(ui, /✓ 完成 · 53s · 18,726 tokens/)).toBe(true)
    expect(await shows(ui, /核对了两次 token/)).toBe(true)
    expect(await shows(ui, /在 PlayerGrain\.Session\.cs 里找 Resume。/)).toBe(true)
    expect(await shows(ui, /someone/)).toBe(false)

    await ui.press({ key: `steps:${id}` })
    expect(await shows(ui, /带行号读取/)).toBe(true)
    await ui.press({ key: `steps:${id}` })
    await ui.unmount()
  }
})

test('a run another session started is not shown', async ($, on) => {
  world(on, [
    {
      id: '20261118-100400-other1',
      state: 'done',
      session: 'someone-else',
      steps: 'codex: 别的会话的运行。\n',
      out: '不该出现。',
    },
  ])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await shows(ui, /还没有委派运行/)).toBe(true)
  expect(await shows(ui, /不该出现/)).toBe(false)
  await ui.unmount()
})

test("a run is read by its own vendor's prefix and model name", async ($, on) => {
  const id = '20261204-100450-agy001'
  world(on, [
    {
      id,
      state: 'done',
      via: 'agy',
      model: 'gemini-4-hydrogen',
      // agy's adapter indents a message's later lines by its own prefix.
      steps: [
        'agy: 先读文件，',
        '     再看差异。',
        '  $ read_file {"Path":"D:\\\\repo\\\\ledger.go"}  [succeeded in 0.2s]',
        '  $ write_file {"Path":"D:\\\\repo\\\\probe.txt"}  [failed]',
        '',
      ].join('\n'),
      out: '余额不足时没有解锁。',
    },
  ])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await shows(ui, /agy · hydrogen · high · 委派/)).toBe(true)
  expect(await shows(ui, /过程 · 3 步/)).toBe(true)

  await ui.press({ key: `steps:${id}` })
  expect(await shows(ui, /先读文件/)).toBe(true)
  expect(await shows(ui, /再看差异/)).toBe(true)
  expect(await shows(ui, /ledger\.go"\} ✓ 0\.2s/)).toBe(true)
  expect(await shows(ui, /probe\.txt"\} ✗ 失败/)).toBe(true)
  await ui.unmount()
})

test('minimized, the pane is two lines with no controls', async ($, on) => {
  world(on, [
    { id: '20261118-100500-wdgt01', state: 'done', steps: 'codex: 看完了。\n', out: '没有问题。' },
  ])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, placement: 'widget' },
    surface: 'desktop',
  })

  expect((await ui.find({ type: 'Text', text: /codex sol/ }))?.text).toBe('✓ codex sol · 53s')
  expect((await ui.find({ type: 'Button' })) === undefined).toBe(true)
  await ui.unmount()
})
