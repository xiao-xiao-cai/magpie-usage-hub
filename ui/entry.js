void (async () => {
  const back = window.usageHubHost.backSearch()
  const isCenter = document.querySelector('meta[name="center-available"]').content === 'yes'
  if (isCenter) {
    location.replace(`dashboard/${back}`)
  } else {
    const notice = document.getElementById('entry-message')
    const revision = usageHubOptions.revision(new URL(location.href).searchParams.get('revision'))
    if (revision) {
      notice.textContent = '正在等待中心后台采用设置…'
      for (const delay of [0, 500, 1000, 1600, 2400]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay))
        try {
          const status = await usageHubOptions.serviceStatus(new URL('./', location.href))
          if (status.appliedRevision === revision && status.role === 'center' && status.ready) {
            location.reload()
            return
          }
          if (status.loadedRevision === revision && status.phase === 'blocked') break
        } catch {}
      }
    }
    notice.textContent = '中心用量暂不可用。可在配置中查看中心设置。'
    notice.className = 'loading-message'
    document.getElementById('loading-preview').hidden = true
    const configure = document.getElementById('configure')
    if (back) configure.href = `../../settings.html?${new URLSearchParams({ back })}`
    configure.hidden = false
  }
})()
