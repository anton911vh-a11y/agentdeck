# Contributing to AgentDeck

AgentDeck welcomes documentation fixes, platform testing, bug reports, and code changes. If this is your first contribution, pick a [good first issue](https://github.com/anton911vh-a11y/agentdeck/labels/good%20first%20issue). Leave a comment if you plan to work on an issue so others can coordinate with you. For larger changes, start with an [issue or discussion](https://github.com/anton911vh-a11y/agentdeck/discussions) to agree on the scope.

## Set up a local checkout

Fork the repository on GitHub and clone your fork. Replace `YOUR_USERNAME` with your GitHub username.

```bash
git clone https://github.com/YOUR_USERNAME/agentdeck.git
cd agentdeck
git switch -c my-change
npm ci
```

Use Node.js 22 or later. Follow the [local quickstart](README.md#try-it-locally) to run the Relay, open the web client, and pair a host. Install the coding agent you intend to test on the machine that runs the host.

## Find the code

| Area | Where to start |
| --- | --- |
| Relay and browser client | [packages/relay](packages/relay) |
| Host daemon and agent adapters | [apps/host-agent](apps/host-agent) |
| Shared protocol and ACP integration | [packages/protocol](packages/protocol), [packages/acp-bridge](packages/acp-bridge), [protocol reference](docs/PROTOCOL.md) |
| Desktop client and host app | [Desktop client guide](docs/CLIENT_DESKTOP.md), [Desktop host guide](docs/HOST_DESKTOP.md) |
| Android and Rust | [Android build guide](docs/ANDROID_BUILD.md), [Rust components](rust) |

## Run checks

Run the same TypeScript checks used by CI from the repository root:

```bash
npm run typecheck
npm test
```

Run `npm run build` if you change a build or packaging path. For a Rust change, run Cargo tests for the affected crate. For example:

```bash
cargo test --manifest-path rust/agentdeck-host/Cargo.toml
```

For UI or installer changes, include the platform and the steps you tried. Use the component's build guide for platform-specific prerequisites.

## Open a pull request

1. Keep the change focused and update the docs if the setup or behavior changes.
2. Push the branch to your fork and open a pull request targeting the AgentDeck `main` branch.
3. Explain the problem, what changed, and how you verified it. Link the issue if there is one. Include screenshots for visible changes when they help reviewers.
4. Check the CI results and respond to review comments in the pull request.

When reporting a bug, include the AgentDeck version, OS, client, coding agent, steps to reproduce, and expected and actual behavior. Remove credentials, pairing codes, and private content before posting logs or screenshots.

AgentDeck is released under the [MIT License](LICENSE).
