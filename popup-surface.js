if (new URLSearchParams(location.search).get('surface') === 'sidepanel') {
  document.documentElement.classList.add('sidepanel');
}
if (new URLSearchParams(location.search).has('fullscreen')) {
  document.documentElement.classList.add('fullscreen');
}
