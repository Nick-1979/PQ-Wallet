const surfaceParams = new URLSearchParams(location.search);
if (surfaceParams.get('surface') === 'sidepanel'
  || surfaceParams.get('surface') === 'dapp-payment' && surfaceParams.get('layout') === 'sidepanel') {
  document.documentElement.classList.add('sidepanel');
}
if (new URLSearchParams(location.search).has('fullscreen')) {
  document.documentElement.classList.add('fullscreen');
}
