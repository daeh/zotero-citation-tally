import { getString } from '../utils/locale'

/** Only UI belongs to the window. Jobs can outlive it. */
const active = new Set<Feedback>()

export function closeFeedback(owner?: Window) {
  for (const ui of active) if (!owner || ui.owner === owner) ui.close()
}

export class Feedback {
  private popup?: InstanceType<ZToolkit['ProgressWindow']>
  private timer?: ReturnType<typeof setTimeout>
  owner?: Window

  constructor(owner?: Window | null) {
    if (owner && !owner.closed && addon.data.alive) {
      this.owner = owner
      active.add(this)
    }
  }

  dismiss() {
    clearTimeout(this.timer)
    this.timer = undefined
    try {
      this.popup?.close()
    } catch (error) {
      Zotero.debug(String(error))
    }
    this.popup = undefined
  }

  close() {
    this.dismiss()
    this.owner = undefined
    active.delete(this)
  }

  incomplete(count: number) {
    this.message(getString('progress-incomplete', { args: { count } }), 'fail')
  }

  message(text: string, type: 'default' | 'fail' | 'success' = 'default', queued = false) {
    this.open(text, addon.data.config.addonName, type)
    if (!this.owner) return
    this.timer = setTimeout(() => (queued ? this.dismiss() : this.close()), 3000)
  }

  open(text: string, title = addon.data.config.addonName, type: 'default' | 'fail' | 'success' = 'default') {
    this.dismiss()
    if (!addon.data.alive || !this.owner || this.owner.closed) return this.close()
    try {
      this.popup = new ztoolkit.ProgressWindow(title, { window: this.owner, closeOnClick: true, closeTime: -1 })
      this.popup.createLine({ text, type }).show()
    } catch (error) {
      this.close()
      Zotero.debug(String(error))
    }
  }

  update(text: string, progress: number) {
    if (!addon.data.alive || !this.owner || this.owner.closed) return this.close()
    try {
      this.popup?.changeLine({ text, progress })
    } catch (error) {
      this.close()
      Zotero.debug(String(error))
    }
  }
}
