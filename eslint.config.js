export default [{
  files: ['pilot/**/*.{js,mjs}', 'control/**/*.js'],
  ignores: ['**/.wrangler/**'],
  rules: {
    'no-eval': 'error', 'no-implied-eval': 'error', 'no-unreachable': 'error',
    'no-dupe-keys': 'error', 'no-dupe-args': 'error', 'no-duplicate-case': 'error',
    'no-constant-binary-expression': 'error', 'no-async-promise-executor': 'error',
    'no-self-assign': 'error', 'no-unused-vars': ['error', {args:'none',caughtErrors:'none'}],
  },
}];
