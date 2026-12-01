# Contributing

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

Contributions are accepted under the project license, AGPL-3.0-only.
