// Page for the live Copilot check (copilot-live.mjs): the plugin's own ghost-text provider in the real Monaco,
// whose `orca.plugin.request` goes to the real worker code running in Node beside it.
import * as monaco from 'monaco-editor/esm/vs/editor/edcore.main'
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution'
import { registerInlineAi } from '../editor/src/ai.ts'

const bridge = new URLSearchParams(location.search).get('bridge')
const log: unknown[] = []
;(window as any).orca = {
  plugin: {
    request: async (name: string, input: unknown) => {
      const answer = await fetch(`${bridge}/request`, { method: 'POST', body: JSON.stringify({ name, input }) }).then((r) => r.json())
      log.push([name, input, answer])
      return answer
    }
  }
}
const editor = monaco.editor.create(document.getElementById('root')!, {
  value: '',
  language: 'python',
  theme: 'vs-dark',
  fontSize: 15,
  automaticLayout: true,
  inlineSuggest: { enabled: true },
  quickSuggestions: false,
  minimap: { enabled: false }
})
editor.focus()
registerInlineAi(monaco, editor, () => 'untitled.py')
Object.assign(window, { __log: log, __editor: editor, __monaco: monaco })
