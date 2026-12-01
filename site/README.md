# ARK website

The page at https://wemiller.com/tools/ark/ lives here. The portfolio site's mirror workflow
(`mirror-app-docs.yml`) copies this folder into `tools/ark/` and the dictionaries in `i18n/` into
the portfolio's `i18n/`, then deploys it. Edit here, not in the portfolio.

- `index.html`, `features/index.html`: the two pages. They load the portfolio's shared
  `tools.css`, `app-showcase.css` and `i18n.js`, so they render only inside the portfolio.
- `assets/`: icon and social images.
- `i18n/`: one dictionary per page and language (`tools.ark.<lang>.json`,
  `tools.ark.features.<lang>.json`; nine languages, identical key sets). A key is the first four
  words plus a hash of the English text, so changing the English renames the key; the portfolio's
  `scripts/i18n-tag.py` derives it.
