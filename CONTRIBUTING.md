# Come and help

Thanks for looking below deck. Bug reports, ideas and code are all welcome, and you don't need to be an expert.

**Found a bug or have an idea?** [Open an issue](https://github.com/blaineam/ark/issues). Say which tool, what you did, what
you expected and what happened instead. Please take keys, app names and store data out of any log you paste.

**Want to change the code?** Send a pull request. Small, focused changes are the easiest to review. For something big, open an
issue first so that nobody's work goes to waste.

**Found a security problem?** Please don't open an issue. Use **Report a vulnerability** on the repository's **Security** tab.
[SECURITY.md](SECURITY.md) has the details.

Everyone here follows the [code of conduct](CODE_OF_CONDUCT.md). The short version: be kind.

## Ground rules

- **No npm dependencies.** Tools use Node built-ins only.
- **No secrets, and nothing personal.** No real credentials, store data, device
  IDs, hostnames or private app names in code, tests or fixtures. Make up fixtures.
- **Defaults are safe.** Anything that publishes, spends money, runs an agent on
  other people's text or listens on the network is off until the user turns it on.
- **No shell with untrusted values.** Pass argument arrays to `spawn`; file names,
  API responses and model output are untrusted.

## Tests

Run the suite for what you changed. Tests must not touch real accounts,
Keychains or live services.

```sh
(cd hopps && npm test)
(cd soren && npm test)
(cd knox && npm test)
(cd levi && npm test)
node rocket/qa/test-rc.mjs
node rocket/test-ai.mjs
node --test screenshots/lib/display-types.test.mjs
```

## Licensing

Contributions are accepted under the project license, AGPL-3.0-only. Outside
contributions also need the [contributor agreement](CLA.md): tick its box in your pull request. If any part comes from someone
else, say so, and say under which license. The name, icon and artwork are not licensed: see [TRADEMARKS.md](TRADEMARKS.md).
