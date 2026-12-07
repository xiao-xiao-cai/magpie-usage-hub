(() => {
  const motion = matchMedia('(prefers-reduced-motion: no-preference)')
  const choices = ':scope > :is(a, button, label, span)'
  const active = ':scope > :is([aria-current="page"], [aria-pressed="true"], [aria-selected="true"], label:has(input:checked))'
  const attributes = ['aria-current', 'aria-pressed', 'aria-selected']

  for (const group of document.querySelectorAll('.segmented')) {
    const thumb = document.createElement('div')
    thumb.className = 'segment-thumb'
    thumb.setAttribute('aria-hidden', 'true')
    thumb.hidden = true
    group.prepend(thumb)
    let current
    let animation

    function sync(animate = false) {
      const selected = group.querySelector(active)
      const width = selected?.offsetWidth
      if (!width) {
        animation?.cancel()
        thumb.hidden = true
        current = undefined
        return
      }
      const target = {
        transform: `translate(${selected.offsetLeft}px, ${selected.offsetTop}px)`,
        width: `${width}px`,
        height: `${selected.offsetHeight}px`,
      }
      const switched = current && selected !== current
      current = selected
      if (!thumb.hidden && Object.entries(target).every(([property, value]) => thumb.style[property] === value)) return
      let start
      if (animate && switched && motion.matches) {
        // Read the painted position so a second switch can continue the glide.
        const { transform, width, height } = getComputedStyle(thumb)
        start = { transform, width, height }
      }
      animation?.cancel()
      Object.assign(thumb.style, target)
      thumb.hidden = false
      if (start) animation = thumb.animate([start, target], {
        duration: 280,
        easing: 'cubic-bezier(.2, .8, .2, 1)',
      })
    }

    const resize = new ResizeObserver(() => sync())
    const selection = new MutationObserver(() => sync(true))
    for (const choice of group.querySelectorAll(choices)) {
      resize.observe(choice)
      selection.observe(choice, { attributeFilter: attributes })
    }
    resize.observe(group)
    group.addEventListener('change', event => sync(event.isTrusted))
    motion.addEventListener('change', () => animation?.cancel())
    sync()
  }
})()
