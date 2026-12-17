import 'katex/dist/katex.min.css'
import './styles.css'
import { MingMouApp } from './ui/app'

const mount = document.getElementById('app')
if (mount) {
  const app = new MingMouApp(mount)

  if (window.utools?.onPluginEnter) {
    window.utools.onPluginEnter((action) => {
      void app.handlePluginEnter(action)
    })
  }
}
