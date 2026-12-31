# mcpd

Records each turn of Claude Code or OpenAI Codex CLI in [mcpd](https://mcpd.sh), an open-source tracing server that you run yourself or use hosted. A turn becomes one run with your prompt, every model call with its tokens and cost, every tool call with its input, output and error, and the sub-agents.

Install it in Claude Code:

```text
/plugin install mcpd --marketplace loruorg/mcpd-coding-agents
```

It sends to `http://localhost:4317` until you set another address with `/plugin configure mcpd@mcpd`. The [README of the repository](https://github.com/loruorg/mcpd-coding-agents#readme) has the settings and the steps for Codex.

## What it runs and what it sends

In Claude Code, the plugin is one module, `hooks/register.js`. It acts at the start and the end of a session and of each turn. After a turn, it reads the new lines of the session file and the files of its sub-agents under your Claude Code folder. It keeps its place in each session file in the plugin's own store. It starts no other program.

In Codex, `codex/hook.sh` (on Windows, `codex/hook.js`) runs at the same moments and when a model request failed. It starts `codex/record.js` with your Node.js as a separate process, which reads the rollout file of the session. It keeps its place in the data folder that Codex gives the plugin, and reads its settings from `~/.codex/mcpd.json`.

Both send what they read to one address: the mcpd that you set, at `/v1/ingest`, with your ingest key. Nothing goes to anybody else, and there is no telemetry.

The data holds your prompts, the answers, and the input and output of each tool, with file contents and command output. Turn off "Record prompts and answers" to send only times, models, tokens, the names of tools and sub-agent types, error kinds and ids.

[Privacy policy](https://mcpd.sh/privacy)
