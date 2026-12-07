export type RunState = 'running' | 'done' | 'failed' | 'timeout'

/** 一次委派运行：meta.json 的字段，展开时带上过程与答复 */
export type Run = {
  id: string
  /** 委派给哪一家，即脚本的 -Via */
  via: string
  mode: string
  model: string
  effort: string
  sandbox: string
  cwd: string
  prompt: string
  state: RunState
  /** 开始时间，毫秒 */
  startedAt: number
  elapsedSec: number
  tokens: string
  /** steps.log 的行，收起时为空 */
  steps: string[]
  /** 最终答复，运行中或收起时为空 */
  final: string
}

/** 展开收起的记录，键为 run:<id>、steps:<id>、final:<id>、out:<id>:<步号> */
export type Folds = Record<string, boolean>

declare module 'claude-code' {
  interface PluginState {
    'cross-model-view': {
      runs: Shaped<Run[]>
      folds: Folds
    }
  }
}
