# mcpd for coding agents

Records what Claude Code and OpenAI Codex CLI do in [mcpd](https://mcpd.sh), an open-source tracing server that you run yourself or use hosted. Each turn becomes one run: your prompt, every model call with its tokens and cost, every tool call with its input, output and error, and the sub-agents.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="store/claude-code-run-dark.png" />
  <img alt="A Claude Code turn in mcpd: the agent, five model calls and five tool calls on one timeline, with the error of the failed test beside it" src="store/claude-code-run-light.png" />
</picture>

## Claude Code

You need Claude Code 2.1.326 or later. The plugin runs inside Claude Code and needs nothing else on the machine.

1. Start an mcpd, if you have none:

   ```sh
   docker run -d --name mcpd -p 127.0.0.1:4317:4317 -v mcpd-data:/data ghcr.io/loruorg/mcpd
   ```

2. Install the plugin in a Claude Code session:

   ```text
   /plugin install mcpd --marketplace loruorg/mcpd-coding-agents
   ```

3. Send a prompt. When the turn ends, open http://localhost:4317/app.

`/plugin marketplace add loruorg/mcpd-coding-agents` and then `/plugin install mcpd@mcpd` do the same in two steps.

For another mcpd, run `/plugin configure mcpd@mcpd` and set the address and an ingest key. The address of the hosted version is `https://api.mcpd.sh`.

| Setting | What it is | When it is empty |
| --- | --- | --- |
| mcpd address | Where your mcpd listens | `MCPD_ENDPOINT`, then `http://localhost:4317` |
| Ingest key | A key with the ingest scope. Claude Code keeps it in its credential store | `MCPD_API_KEY`, then no key |
| Project | The mcpd project for the runs. A hosted key already names its project | `MCPD_PROJECT`, then `default` |
| Record prompts and answers | Off leaves out all text. See [Privacy](#privacy) | On |

## Codex

You need Codex CLI 0.180 or later and Node.js 20 or later on the `PATH`.

```sh
codex plugin marketplace add loruorg/mcpd-coding-agents
codex plugin add mcpd@mcpd
```

Codex runs the hooks of a plugin only after you reviewed them. Start `codex`, enter `/hooks`, read what they run and press `t` to trust them. Codex asks again after each update of the plugin.

A local mcpd without keys needs no settings. For another one, write `~/.codex/mcpd.json`:

```json
{
  "endpoint": "https://api.mcpd.sh",
  "api_key": "YOUR_INGEST_KEY",
  "project": "default",
  "content": true
}
```

`MCPD_ENDPOINT`, `MCPD_API_KEY` and `MCPD_PROJECT` work too, for each field that the file leaves out. Use the file for the terminal interface of Codex: its sessions share one background process, which keeps the environment it was first started with.

## What it records

| In mcpd | From the session |
| --- | --- |
| A run | One turn: from your prompt to the end of the answer, with its status. A turn that you stop is `cancelled`, and one whose model request failed is `error` |
| A session | The conversation, so its turns stay together |
| A model call | Model, tokens with cache reads and cache writes apart, reasoning tokens, stop reason, the answer, and what was new in the prompt since the last call |
| A tool call | Name, input, output, error, start and end. MCP calls name their server |
| A sub-agent | An agent of its own under the call that started it, with its model calls and tools |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="store/claude-code-sub-agent-dark.png" />
  <img alt="A run with a sub-agent: its own model calls and its Bash call are under the Agent call that started it" src="store/claude-code-sub-agent-light.png" />
</picture>

mcpd works out the cost from its price book. A model that the book does not know has tokens and no cost.

Some things to know when you read a run:

- The input of a model call is what was added since the last one. The whole context would be stored again at each call. The token counts are those of the whole context.
- The system prompt, `CLAUDE.md`, `AGENTS.md` and tool definitions are not recorded.
- A command or tool call that failed is marked as failed with its error. The run fails only when the turn itself failed, because an agent reads a failed command and goes on.
- One text keeps 60,000 characters, its beginning and its end. Images are left out.
- Only turns that begin after the installation are recorded.

## It stays out of the way

The plugin reads the session file after the turn ended. In Claude Code this happens inside its own process for plugins, in Codex in a separate process, so no turn waits for it.

Nothing is queued in memory. When mcpd is down or refuses the key, you see one message in that session, and the turns wait in the session file. They are sent after the next turn that finds mcpd, or in the next session.

## Privacy

The plugin sends data to the mcpd address you set and to nobody else. It has no telemetry.

By default it sends your prompts, the answers, and the input and output of every tool. That includes file contents and command output. mcpd redacts secrets and personal data that it recognises before it stores a run. [The documentation](https://mcpd.sh/docs/privacy) lists the rules.

With "Record prompts and answers" off (`"content": false` for Codex), prompts, answers, tool inputs, tool results, error texts, folder and branch names stay on your machine. mcpd then gets times, models, tokens, the names of tools, MCP servers and Claude Code's sub-agent types, the kind of each error, and the ids of the session, the requests and the tool calls.

## Read the runs from Claude Code

A second plugin connects Claude Code to the MCP server of mcpd, so that Claude can find a run and read its steps. It is optional and only reads.

```text
/plugin install mcpd-mcp --marketplace loruorg/mcpd-coding-agents
```

It needs a key with the read scope when your mcpd has keys. The [mcpd skill](https://github.com/loruorg/mcpd/tree/main/skills/mcpd) and [the guide for coding agents](https://mcpd.sh/docs/agents) tell an agent how to read runs and how to trace an app of yours.

## Development

The plugins are plain JavaScript with types in comments. There is no build.

```sh
npm ci
npm run lint
npm run types
npm test
```

`MCPD_TEST_ENDPOINT=http://localhost:4317 npm test` also sends the sample sessions to a running mcpd. With the same variable, `npm run e2e claude` and `npm run e2e codex` install the plugin into the real tool and run it against a stub of the model. On Windows, first put the folders of `claude.exe` and `codex.exe` on the `PATH`. CI runs all of them, once a week with the newest version of each tool.

To try a change in Claude Code, start it with `claude --plugin-dir plugins/mcpd`.

[CONTRIBUTING.md](CONTRIBUTING.md) says how to report a problem.

## Star History

<a href="https://gitdebt.com/loruorg/mcpd-coding-agents?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-coding-agents/chart.svg?theme=dark&animate=1" />
    <img alt="Cumulative GitHub stars for loruorg/mcpd-coding-agents over time" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-coding-agents/chart.svg?theme=light&animate=1" />
  </picture>
</a>

## Contributors

<a href="https://gitdebt.com/loruorg/mcpd-coding-agents?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-coding-agents/stats/contributors.svg?theme=dark&animate=1" />
    <img alt="Everyone who has landed commits in loruorg/mcpd-coding-agents, ranked by commit count" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-coding-agents/stats/contributors.svg?theme=light&animate=1" />
  </picture>
</a>

## License

[Apache-2.0](LICENSE). The site pages are [mcpd.sh/integrations/claude-code](https://mcpd.sh/integrations/claude-code) and [mcpd.sh/integrations/codex](https://mcpd.sh/integrations/codex).
