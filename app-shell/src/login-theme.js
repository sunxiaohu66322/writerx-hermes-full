// Sets data-theme on <html> before first paint: the in-app theme preference
// (?theme=dark|light|system, stamped by the shell from ui-theme.preference)
// wins over the OS scheme; "system" follows the OS live. A separate head
// script so the page never flashes the wrong palette — CSP keeps
// script-src 'self'.
;(() => {
  const pref = new URLSearchParams(location.search).get('theme')
  const media = matchMedia('(prefers-color-scheme: dark)')
  const apply = () => {
    const dark = pref === 'dark' || (pref !== 'light' && media.matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  }
  apply()
  media.addEventListener('change', apply)
})()
