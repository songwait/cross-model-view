import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Folds, Run, RunState } from '../types'

// 读委派脚本在临时目录的 cross-model-runs/<运行 id>/ 下写的三个文件
const PANE = 'cross-model-view'
const TITLE = '异构委派'
const MAX_DIRS = 30
const MAX_RUNS = 6
const MAX_LINES = 800
const MAX_FINAL = 30000
const LIVE_STEPS = 30

// 字段变了要换 shape，旧值重载后还在
const runs = atom({ plugin: 'cross-model-view', key: 'runs' } as const, [], { shape: 'runs-1' })
const folds = atom({ plugin: 'cross-model-view', key: 'folds' } as const, {})

// 各状态的标记、主题色和文字
const LOOK: Record<RunState, { mark: string; tone: 'claude' | 'success' | 'error'; word: string }> = {
  running: { mark: '●', tone: 'claude', word: '运行中' },
  done: { mark: '✓', tone: 'success', word: '完成' },
  failed: { mark: '✗', tone: 'error', word: '失败' },
  timeout: { mark: '✗', tone: 'error', word: '超时' },
}

type Head = Omit<Run, 'steps' | 'final'>
type Content = Pick<Run, 'steps' | 'final'>
type Meta = { head: Head; session: string; timeoutSec: number; out: string }
/** 运行目录的根与路径分隔符 */
type Place = { root: string; sep: string }

type Step = {
  kind: 'say' | 'run' | 'think'
  text: string
  /** 命令输出的前几行 */
  output: string[]
}

// 模块变量重载后清零，只用来省读取和重绘
let isPolling = false
let isQueued = false
let tick = 0
let hadRunning = true
let lastDrawn = ''
let lastStatus: string | undefined
let known: Set<string> | undefined
const settled = new Map<string, Meta>()
const skipped = new Map<string, number>()
const loaded = new Map<string, Content>()

function toMeta(text: string): Meta | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const fields = raw as Record<string, unknown>
  const str = (key: string): string => {
    const value = fields[key]

    return typeof value === 'string' ? value : ''
  }
  const num = (key: string): number => {
    const value = fields[key]

    return typeof value === 'number' ? value : 0
  }
  if (str('id') === '') return undefined
  const state = str('state')

  return {
    head: {
      id: str('id'),
      via: str('via'),
      mode: str('mode'),
      model: str('model'),
      effort: str('effort'),
      sandbox: str('sandbox'),
      cwd: str('cwd'),
      prompt: str('prompt'),
      state: state === 'done' || state === 'failed' || state === 'timeout' ? state : 'running',
      startedAt: num('startedAt'),
      elapsedSec: num('elapsedSec'),
      tokens: str('tokens'),
    },
    session: str('session'),
    timeoutSec: num('timeoutSec'),
    out: str('out'),
  }
}

// 最新的和运行中的默认展开
function isRunOpen(folded: Folds, run: Head, index: number): boolean {
  return folded[`run:${run.id}`] ?? (run.state === 'running' || index === 0)
}

function toSteps(lines: readonly string[], via: string): Step[] {
  // 各家适配器以自己的名字开头写模型说的话
  const said = `${via}: `
  const indent = new RegExp(`^ {1,${said.length}}`)
  const steps: Step[] = []
  for (const line of lines) {
    const last = steps[steps.length - 1]
    if (line.startsWith(said)) {
      steps.push({ kind: 'say', text: line.slice(said.length), output: [] })
    } else if (line.startsWith('  $ ')) {
      steps.push({ kind: 'run', text: line.slice(4), output: [] })
    } else if (line.startsWith('  ~ ')) {
      steps.push({ kind: 'think', text: line.slice(4), output: [] })
    } else if (line.startsWith('  | ')) {
      if (last?.kind === 'run') last.output.push(line.slice(4))
    } else if (last?.kind === 'say') {
      // 同一段话的续行
      last.text += `\n${line.replace(indent, '')}`
    }
  }

  return steps
}

// Windows 脚本写在 %TEMP% 下，macOS 脚本写在 $TMPDIR 下
async function findPlace($: EngineInterface): Promise<Place | undefined> {
  const { platform } = await $.session.info()
  if (platform === 'windows') {
    const temp = await $.env.get('TEMP')

    return temp === undefined ? undefined : { root: `${temp}\\cross-model-runs`, sep: '\\' }
  }
  const temp = (await $.env.get('TMPDIR')) ?? '/tmp'

  return { root: `${temp.replace(/\/+$/, '')}/cross-model-runs`, sep: '/' }
}

async function readMeta(
  $: EngineInterface,
  place: Place,
  name: string,
  session: string,
  now: number,
): Promise<Meta | undefined> {
  const kept = settled.get(name)
  if (kept !== undefined) return kept
  if ((skipped.get(name) ?? 0) >= 3) return undefined
  const text = await $.fs
    .read(`${place.root}${place.sep}${name}${place.sep}meta.json`)
    .catch(() => undefined)
  const meta = text === undefined ? undefined : toMeta(text)
  if (meta === undefined) {
    // 还没写出或旧脚本留下的目录，最多试三次
    skipped.set(name, (skipped.get(name) ?? 0) + 1)
    return undefined
  }
  if (meta.session !== session) {
    skipped.set(name, 3)
    return undefined
  }
  if (meta.head.state !== 'running') {
    settled.set(name, meta)
    return meta
  }
  const age = Math.max(0, Math.round((now - meta.head.startedAt) / 1000))
  // 被杀的脚本写不了结束，超时再过两分钟算失败
  const state: RunState = age > meta.timeoutSec + 120 ? 'failed' : 'running'
  const live = { ...meta, head: { ...meta.head, elapsedSec: age, state } }
  if (state === 'failed') settled.set(name, live)

  return live
}

async function readContent($: EngineInterface, place: Place, meta: Meta): Promise<Content> {
  const kept = loaded.get(meta.head.id)
  if (kept !== undefined) return kept
  const dir = `${place.root}${place.sep}${meta.head.id}`
  const log = await $.fs.read(`${dir}${place.sep}steps.log`).catch(() => '')
  const steps = log
    .split(/\r?\n/)
    .filter(line => line !== '')
    .slice(-MAX_LINES)
  if (meta.head.state === 'running') return { steps, final: '' }
  const out = meta.out === '' ? `${dir}${place.sep}out.md` : meta.out
  const answer = await $.fs.read(out).catch(() => '')
  const final =
    answer.length > MAX_FINAL
      ? `${answer.slice(0, MAX_FINAL)}\n\n…（已截断，完整内容在 ${out}）`
      : answer
  // 结束的运行内容不再变，缓存起来
  loaded.set(meta.head.id, { steps, final })

  return { steps, final }
}

async function scan($: EngineInterface): Promise<void> {
  const place = await findPlace($)
  if (place === undefined) return
  if (!(await $.fs.exists(place.root))) return
  // 脚本用它进程继承的这个变量标记会话
  const session = (await $.env.get('CLAUDE_CODE_SESSION_ID')) ?? (await $.session.id())
  const now = await $.clock.now()
  const folded = await read($, folds)
  const entries = await $.fs.list(place.root)
  const names = entries
    .filter(entry => entry.kind === 'dir')
    .map(entry => entry.name)
    .sort()
    .reverse()
    .slice(0, MAX_DIRS)

  const list: Run[] = []
  for (const name of names) {
    if (list.length >= MAX_RUNS) break
    const meta = await readMeta($, place, name, session, now)
    if (meta === undefined) continue
    // 只读展开的运行的内容
    const content = isRunOpen(folded, meta.head, list.length)
      ? await readContent($, place, meta)
      : { steps: [], final: '' }
    list.push({ ...meta.head, ...content })
  }

  const drawn = JSON.stringify(list)
  if (drawn !== lastDrawn) {
    lastDrawn = drawn
    await update($, runs, () => list)
  }

  // 会话开着时新开始的运行把面板弹出来
  if (known === undefined) {
    known = new Set(list.map(run => run.id))
  } else {
    for (const run of list) {
      if (known.has(run.id)) continue
      known.add(run.id)
      void $.ui.open({ id: PANE, title: TITLE })
    }
  }

  const running = list.filter(run => run.state === 'running')
  hadRunning = running.length > 0
  const status =
    running[0] === undefined
      ? undefined
      : `${running[0].via} ${shortModel(running[0].model)} 运行中${running.length > 1 ? ` ×${running.length}` : ''}`
  if (status === lastStatus) return
  lastStatus = status
  $.ui.status(status)
}

async function poll($: EngineInterface, isForced = false): Promise<void> {
  if (isPolling) {
    // 轮询中途的强制刷新等这次结束后补一次
    if (isForced) isQueued = true
    return
  }
  // 没有运行中的时候每三秒才找一次新运行
  tick += 1
  if (!isForced && !hadRunning && tick % 3 !== 0) return
  isPolling = true
  try {
    await scan($)
  } catch {
    // 失败的这次下一秒再试
  } finally {
    isPolling = false
  }
  if (!isQueued) return
  isQueued = false
  await poll($, true)
}

// gpt-6.2-sol 显示为 sol，gemini-4-neon 显示为 neon
function shortModel(model: string): string {
  return model.replace(/^[a-z]+-[\d.]+-/, '')
}

function clock(seconds: number): string {
  return seconds >= 60
    ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
    : `${seconds}s`
}

function startTime(startedAt: number): string {
  if (startedAt <= 0) return ''
  const at = new Date(startedAt)

  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

function modeWord(mode: string): string {
  if (mode.startsWith('review')) return '评审'
  if (mode === 'resume') return '续接'

  return '委派'
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find(line => line.trim() !== '') ?? ''
}

// 按显示宽度截断，全角字符占两格
function clip(text: string, cells: number): string {
  let used = 0
  let cut = ''
  for (const letter of text) {
    used += (letter.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1
    if (used > cells) return `${cut}…`
    cut += letter
  }

  return cut
}

// 评审按对象起标题，其余取提示首行，绝对路径只留文件名
function titleOf(run: Run): string {
  const target = /^review\((.+)\)$/.exec(run.mode)?.[1]
  if (target === 'uncommitted') return '评审未提交的改动'
  if (target?.startsWith('base:') === true) return `评审相对 ${target.slice(5)} 的改动`
  if (target?.startsWith('commit:') === true) return `评审提交 ${target.slice(7, 14)}`
  const line = firstLine(run.prompt)
    .replace(/[A-Za-z]:\\[^\s"'`，。；：）)]+/g, path => path.slice(path.lastIndexOf('\\') + 1))
    .replace(/(?<=^|[\s"'`(（])\/[^\s"'`，。；：）)]*\/[^\s"'`，。；：）)/]+/g, path =>
      path.slice(path.lastIndexOf('/') + 1),
    )
    .replace(/\s+/g, ' ')
    .trim()

  return line === '' ? '（没有提示）' : line
}

// 把 `<命令>  [succeeded in 22ms]` 拆成命令和结论
function commandOf(text: string): { command: string; verdict: string; isOk: boolean } {
  const parts = /^(.*?)\s{2}\[(.+)\]$/.exec(text)
  if (parts === null) return { command: text, verdict: '', isOk: true }
  const [, command = text, result = ''] = parts
  const ok = /^succeeded in (.+)$/.exec(result)
  if (ok !== null) return { command, verdict: ok[1] ?? '', isOk: true }
  const exited = /^exited (-?\d+) in (.+)$/.exec(result)
  if (exited !== null) {
    return { command, verdict: `退出码 ${exited[1] ?? ''} · ${exited[2] ?? ''}`, isOk: false }
  }
  if (result === 'failed') return { command, verdict: '失败', isOk: false }

  return { command, verdict: result === 'no result' ? '无结果' : result, isOk: false }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'cross-model-view',
      description: '打开异构委派面板：本会话里委派给另一家模型的运行过程与最终答复',
    })
    $.clock.every(1000, () => {
      void poll($)
    })
    await poll($, true)

    return next(e)
  })

  on('command.run', { command: 'cross-model-view' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: '异构委派面板已打开。' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown, Progress, Code } = $.ui.resolve(e)
    const list = await read($, runs)
    const folded = await read($, folds)

    if (list.length === 0) {
      return (
        <Box flexDirection="column" gap="sm">
          <Text weight="semibold">还没有委派运行</Text>
          <Text dimColor>
            把任务委派给另一家模型之后，这里会实时显示它说的话、跑的命令和最终答复。
          </Text>
        </Box>
      )
    }

    // 最小化时只有两行，不放按钮
    if (e.props.placement === 'widget') {
      const run = list.find(one => one.state === 'running') ?? list[0]
      if (run === undefined) return <Box />
      const lastStep = toSteps(run.steps, run.via).pop()

      return (
        <Box flexDirection="column">
          <Text>
            <Text color={LOOK[run.state].tone}>{LOOK[run.state].mark}</Text> {run.via}{' '}
            {shortModel(run.model)} · {clock(run.elapsedSec)}
          </Text>
          <Text dimColor wrap="truncate-end">
            {run.state === 'running' && lastStep !== undefined
              ? firstLine(lastStep.text)
              : titleOf(run)}
          </Text>
        </Box>
      )
    }

    // 展开收起的按钮，键也是展开记录里的键
    const fold = (key: string, isOpen: boolean, parts: RenderChildren) => (
      <Button
        key={key}
        plain
        onPress={async () => {
          await update($, folds, value => ({ ...value, [key]: !isOpen }))
          // 运行的展开状态决定读不读它的内容
          if (key.startsWith('run:')) await poll($, true)
        }}
      >
        {isOpen ? '▾' : '▸'} {parts}
      </Button>
    )
    const foldAll = (isOpen: boolean) => async () => {
      await update($, folds, value => ({
        ...value,
        ...Object.fromEntries(list.map(run => [`run:${run.id}`, isOpen])),
      }))
      await poll($, true)
    }
    // 标题一行的宽度：去掉边框、内边距、箭头、标记和右侧耗时
    const titleCells = Math.max(18, e.props.bodyColumns - 20)

    return (
      <Box flexDirection="column" gap="md">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text>
            <Text weight="semibold">委派运行</Text>
            <Text dimColor> · {list.length} 次</Text>
          </Text>
          <Box flexDirection="row" columnGap="sm">
            <Button key="open-all" plain dimColor onPress={foldAll(true)}>
              全部展开
            </Button>
            <Button key="close-all" plain dimColor onPress={foldAll(false)}>
              全部收起
            </Button>
          </Box>
        </Box>

        {list.map((run, index) => {
          const isOpen = isRunOpen(folded, run, index)
          const isRunning = run.state === 'running'
          const steps = toSteps(run.steps, run.via)
          const shown = isRunning ? steps.slice(-LIVE_STEPS) : steps
          const hidden = steps.length - shown.length
          // 运行中先看过程，结束后先看答复
          const isStepsOpen = folded[`steps:${run.id}`] ?? (isRunning || run.final === '')
          const isFinalOpen = folded[`final:${run.id}`] ?? true
          const began = startTime(run.startedAt)

          return (
            <Box
              flexDirection="column"
              borderStyle="round"
              borderColor={isRunning ? 'claude' : 'subtle'}
              paddingX="md"
              paddingY="sm"
              gap="xs"
            >
              <Box flexDirection="row" justifyContent="space-between" alignItems="center">
                {fold(`run:${run.id}`, isOpen, [
                  <Text color={LOOK[run.state].tone}>{LOOK[run.state].mark}</Text>,
                  ' ',
                  <Text weight="semibold">{clip(titleOf(run), titleCells)}</Text>,
                ])}
                <Text dimColor tabular size="footnote">
                  {clock(run.elapsedSec)}
                </Text>
              </Box>
              <Text dimColor size="footnote" wrap="truncate-end">
                {run.via} · {shortModel(run.model)} · {run.effort} · {modeWord(run.mode)}
                {began === '' ? '' : ` · ${began}`}
              </Text>

              {isOpen && (
                <Box flexDirection="column" gap="sm" paddingTop="xs">
                  {isRunning ? (
                    <Progress label={`运行中 · ${clock(run.elapsedSec)}`} />
                  ) : (
                    <Text>
                      <Text color={LOOK[run.state].tone} weight="medium">
                        {LOOK[run.state].mark} {LOOK[run.state].word}
                      </Text>
                      <Text dimColor>
                        {' '}
                        · {clock(run.elapsedSec)}
                        {run.tokens === '' || run.tokens === 'n/a' ? '' : ` · ${run.tokens} tokens`}
                      </Text>
                    </Text>
                  )}
                  <Text dimColor size="footnote" wrap="truncate-middle">
                    {run.sandbox} · {run.cwd}
                  </Text>

                  {fold(`steps:${run.id}`, isStepsOpen, [
                    <Text weight="medium">过程</Text>,
                    <Text dimColor> · {steps.length} 步</Text>,
                  ])}
                  {isStepsOpen && (
                    <Box paddingLeft="md" flexDirection="column" gap="xs">
                      {steps.length === 0 && <Text dimColor>还没有输出</Text>}
                      {hidden > 0 && (
                        <Text dimColor size="footnote">
                          更早的 {hidden} 步在运行结束后显示
                        </Text>
                      )}
                      {shown.map((step, offset) => {
                        if (step.kind === 'say') return <Markdown text={step.text} />
                        if (step.kind === 'think') {
                          return (
                            <Text dimColor italic>
                              {step.text}
                            </Text>
                          )
                        }
                        const { command, verdict, isOk } = commandOf(step.text)
                        const line = [
                          <Text dimColor mono>
                            $ {command}
                          </Text>,
                          verdict !== '' && (
                            <Text color={isOk ? 'success' : 'error'} size="footnote">
                              {' '}
                              {isOk ? '✓' : '✗'} {verdict}
                            </Text>
                          ),
                        ]
                        if (step.output.length === 0) return <Text wrap="truncate-end">{line}</Text>
                        const outKey = `out:${run.id}:${hidden + offset}`
                        const isOutOpen = folded[outKey] ?? false

                        return (
                          <Box flexDirection="column" gap="xs">
                            {fold(outKey, isOutOpen, line)}
                            {isOutOpen && (
                              <Box paddingLeft="md" flexDirection="column">
                                <Code source={step.output.join('\n')} wrap="truncate-end" />
                              </Box>
                            )}
                          </Box>
                        )
                      })}
                    </Box>
                  )}

                  {run.final !== '' && fold(`final:${run.id}`, isFinalOpen, <Text weight="medium">最终答复</Text>)}
                  {run.final !== '' && isFinalOpen && (
                    <Box paddingLeft="md" flexDirection="column">
                      <Markdown text={run.final} />
                    </Box>
                  )}
                </Box>
              )}
            </Box>
          )
        })}
      </Box>
    )
  })
}
