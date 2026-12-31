<p align="center">
  <a href="https://wemiller.com/tools/ark/"><img src="docs/readme/icon.png" width="128" height="128" alt="Ark's icon, a small blue boat under the moon"></a>
</p>

<h1 align="center">Ark</h1>

<p align="center"><b>One vessel, all the animals, built to ship.</b></p>

<p align="center">
  <a href="https://wemiller.com/tools/ark/features/"><img src="docs/readme/crew.png" height="44" alt="Meet the crew"></a>&nbsp;
  <a href="https://wemiller.com/tools/ark/"><img src="docs/readme/website.png" height="44" alt="See more on the website"></a>
</p>

<p align="center">
  <img src="docs/readme/hero.webp" width="100%" alt="A blue ark at night with an owl, a fox, a big cat, a raccoon, an octopus and a rabbit on deck, towing a small boat with a monkey and a gecko">
</p>

Making an app is the fun part. Then come the tests, the screenshots, eight languages, three stores and a review from someone whose phone was upside down. If you are the whole team, that's a lot of hats.

Ark hands the hats to animals. Each one is a small command-line tool with one job. Take the whole crew, or just the one you need.

## Meet the crew

- **[Soren](soren/), the owl, tests.** Runs every test your project has and won't let a release out while anything is red.
- **[Knox](knox/), the fox, audits.** Reads your code with an AI's help and lists what looks unsafe. A good first pass, not a replacement for an expert.
- **[Levi](levi/), the big cat, translates.** Finds missing or outdated words in eight languages and fills them in for you to review.
- **[Rocket](rocket/), the raccoon, ships.** Takes your app and its store page to the App Store, Google Play and the Microsoft Store.
- **[Hank](hank/), the octopus, drives devices.** Taps, types and takes screenshots on simulators, emulators, browsers and virtual machines.
- **[Hopps](hopps/), the rabbit, keeps watch.** Puts sales, reviews, crashes and support mail on one private dashboard, on your own computer.

Two friends sail alongside in their own boats: [Monkr](https://github.com/blaineam/Monkr), the monkey who frames your screenshots, and [Tom](https://github.com/blaineam/Tom), the gecko who writes the music.

The crew has one rule. Out of the box, the animals only write files and reports, and nothing is published until you say so.

## Come aboard

You need [Node.js](https://nodejs.org) 18 or newer. Hopps wants 22.13, Hank is built with [Rust](https://www.rust-lang.org), and anything for Apple needs a Mac with Xcode. There's nothing to `npm install`.

```sh
git clone https://github.com/blaineam/ark.git
cd ark
node soren/soren.mjs help
node rocket/rocket.mjs setup
```

Ark is free. The AI jobs use your own AI provider, and they send it the text they work on.

**Before you set sail:** Ark can hold the keys to your store accounts, and it runs scripts that it finds in your projects. Only use it on code you trust, and read [getting started](docs/GETTING-STARTED.md) first.

## The charts

- [Getting started](docs/GETTING-STARTED.md): what each tool needs, where to put things, and how to stay safe.
- [The pipeline](docs/PIPELINE.md): the whole trip, from a finished change to every store.
- [The build and screenshot scripts](docs/BUILD-AND-SCREENSHOT-SCRIPTS.md): the engine room under Rocket.

## Join the crew

Bugs, ideas and pull requests are all welcome. [Open an issue](https://github.com/blaineam/ark/issues), or read [how to contribute](CONTRIBUTING.md) first. We keep things friendly here, and the [code of conduct](CODE_OF_CONDUCT.md) says how. For a security problem, please use **Report a vulnerability** on the Security tab.

## License

Ark's code is free software under the [GNU AGPL, version 3](LICENSE). Read it, learn from it, change it and share it, as long as you pass the same freedoms on. Using Ark to build, test or ship your own apps doesn't change your apps' license.

The name, icon and artwork stay with Ark, and [TRADEMARKS.md](TRADEMARKS.md) explains what that means for a fork.

<p align="center"><sub>Made by <a href="https://wemiller.com">Blaine Miller</a>, along with <a href="https://wemiller.com/apps/">a whole family of apps</a>.</sub></p>
