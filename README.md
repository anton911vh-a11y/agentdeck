# AgentDeck

AgentDeck is a self-hosted remote control for AI coding agents. Start a session on your computer, then follow its progress, send a prompt, or respond to a permission request from your phone or another computer.

[Downloads](https://github.com/anton911vh-a11y/agentdeck/releases) · [Self-hosting](#self-hosting) · [Contributing](#contributing) · [Announcement](https://github.com/anton911vh-a11y/agentdeck/discussions/4) · [Русский](README.ru.md)

## Demo

![Real Codex task through AgentDeck showing the prompt, Codex's reply, and successful completion](docs/media/agentdeck-codex-demo.gif)

This animation summarizes a real Codex CLI task. AgentDeck Relay sent the prompt to a paired Host and streamed the response back. Codex replied **“Hello from Codex!”** and the task exited successfully.

### Local host pairing

![Local AgentDeck demo showing a healthy Relay, successful pairing, and the host coming online](docs/media/agentdeck-local-demo.gif)

This demo summarizes a verified local run. Follow the [quickstart](#try-it-locally) to reproduce it.

## What you can do

- Connect to Codex, Claude Code, OpenCode, Antigravity, DeepSeek Harness, and other supported agents from Android, a browser, or a desktop client. Features vary by agent and client.
- Follow chat output, continue conversations, and respond to permission requests remotely.
- Pair multiple macOS, Windows, or Linux computers with your own Relay and select the workspaces agents can access.

The **Host** runs next to your coding agents. It opens an outbound connection to your **Relay**, which the Android, web, and desktop clients connect to. Your computers can stay behind NAT without inbound port forwarding.

## Try it locally

Install Node.js 22 or later, then run these commands from the repository root:

```bash
npm ci
npm run dev:relay
```

Open [the local Relay](http://127.0.0.1:8787/) in your browser and create the first account. That account becomes the Relay administrator. Use **Add computer** to generate a one-time pairing code.

On the same computer, open a second terminal in the repository root. Replace `YOUR_PAIRING_CODE` with the code you just generated:

```bash
npm exec agentdeck-host -- pair YOUR_PAIRING_CODE --relay http://127.0.0.1:8787
npm exec agentdeck-host -- run
```

Return to the web client and select your computer. Install and sign in to a supported coding agent on the host if you want to start a session.

## Self-hosting

1. Deploy your Relay with TLS using [Docker Compose and Caddy](deploy/README.md) or [nginx and systemd](deploy/README-single-server.md).
2. Install **AgentDeck Host** on each computer that runs coding agents, then pair it with the Relay. See the [Host setup guide](docs/HOST_DESKTOP.md).
3. Open the Relay in a browser or connect from **AgentDeck Desktop** or Android. Check [GitHub Releases](https://github.com/anton911vh-a11y/agentdeck/releases) for installers and the [Android build guide](docs/ANDROID_BUILD.md) for building from source.

## Contributing

Read the [contribution guide](CONTRIBUTING.md) to set up a local checkout, run checks, and open your first pull request. Browse the [good first issues](https://github.com/anton911vh-a11y/agentdeck/labels/good%20first%20issue) for a place to start.

## License

AgentDeck is released under the [MIT License](LICENSE).
