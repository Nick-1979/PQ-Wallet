const layout = new URLSearchParams(location.search).get('layout');
if (layout === 'sidepanel') {
  document.documentElement.classList.add('sidepanel');
} else if (layout === 'popup') {
  document.documentElement.classList.add('action-popup');
}
