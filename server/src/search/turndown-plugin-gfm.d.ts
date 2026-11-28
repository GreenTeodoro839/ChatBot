/**
 * `@joplin/turndown-plugin-gfm` 没有类型，也没有 DefinitelyTyped 包，这里只声明用到的
 * 组合插件。写法照 dsh 的 packages/web/tool-web/src/turndown-plugin-gfm.d.ts（MIT）。
 */
declare module '@joplin/turndown-plugin-gfm' {
  import type TurndownService from 'turndown'

  /** GFM 组合插件：表格、删除线、任务列表和代码块高亮。 */
  export const gfm: TurndownService.Plugin
}
