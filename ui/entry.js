const { t, text: localText } = window.usageHubLocale
void (async () => {
  const back = window.usageHubHost.backSearch()
  const isCenter = document.querySelector('meta[name="center-available"]').content === 'yes'
  if (isCenter) {
    location.replace(`dashboard/${back}`)
  } else {
    const notice = document.getElementById('entry-message')
    const revision = usageHubOptions.revision(new URL(location.href).searchParams.get('revision'))
    if (revision) {
      localText(notice, () => t('Waiting for the hub worker to apply settings…'))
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
    localText(notice, () => t('Hub usage is unavailable. Check the hub settings under Configuration.'))
    notice.className = 'loading-message'
    document.getElementById('loading-preview').hidden = true
    const configure = document.getElementById('configure')
    if (back) configure.href = `../../settings.html?${new URLSearchParams({ back })}`
    configure.hidden = false
  }
})()
