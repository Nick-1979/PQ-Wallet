const title = process.argv[2] || '';
const conventional = /^(feat|fix|perf|refactor|revert|docs|build|ci|chore|test|style)(\([^)]+\))?!?: .+$/;

if (!conventional.test(title)) {
  console.error('Use a Conventional Commit PR title, for example: feat(send): combine vault inputs');
  process.exit(1);
}

console.log('PR title follows Conventional Commits.');
