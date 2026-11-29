import { h } from '../core/dom.js'
import { openModal } from '../core/modal.js'
import { btn } from '../ui/kit.js'
import { launcherApi } from './api.js'

export function openSupportReport(id, options = {}) {
  const body = h('div', {}, h('p', { role: 'status' }, '正在生成脱敏求助报告…'))
  let report = null
  let closed = false
  const download = btn('导出文本', {
    iconName: 'download',
    disabled: true,
    onClick: () => {
      if (!report) return
      const url = URL.createObjectURL(new Blob([report.text], { type: 'text/plain;charset=utf-8' }))
      const link = h('a', { href: url, download: report.filename })
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1500)
    }
  })
  const modal = openModal({
    title: '预览脱敏求助报告', size: 'lg', body,
    buttons: [{ label: '关闭' }, download], onClose: () => { closed = true }
  })

  async function load() {
    try {
      const data = await launcherApi.supportReport(id, options)
      if (closed) return
      if (typeof data?.filename !== 'string' || typeof data?.text !== 'string' || !data.text) {
        throw new Error('求助报告为空')
      }
      report = data
      const preview = h('pre', {
        class: 'mono', tabindex: '0', 'aria-label': '求助报告正文',
        style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }
      })
      preview.textContent = report.text
      body.replaceChildren(preview)
      download.disabled = false
    } catch {
      if (!closed) body.replaceChildren(h('p', { role: 'alert' }, '生成求助报告失败，请关闭后重试。'))
    }
  }
  void load()
  return modal
}
