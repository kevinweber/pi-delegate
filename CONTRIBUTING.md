# Contributing

Repository: <https://github.com/kevinweber/pi-delegate>.

Before submitting a change, run:

```bash
npm install
npm run ci
npm pack --dry-run
```

`npm run ci` runs syntax checks, strict typechecks and unit tests against the development Pi version pinned in `package.json`. Tests do not spawn real sub-agents; all Pi API calls are mocked. Inspect the package payload before publication.

Keep each change focused. Add unit tests in `src/index.test.mjs` for new behavior. Ensure the recursion guard (`PI_SUBAGENT_ROLE`) is exercised in tests; never spawn a real sub-agent in automated checks.
