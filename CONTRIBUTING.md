# Contributing

Report a problem or an idea in the [issues](https://github.com/loruorg/mcpd-coding-agents/issues). When a turn is missing or wrong in mcpd, say which version of Claude Code or Codex you use, and what the turn did. Do not attach a session file: it holds your prompts, your code and the output of your tools.

For a change, run the commands under "Development" in the [README](README.md) and open a pull request. Tick the box for the [Contributor License Agreement](CONTRIBUTOR_LICENSE_AGREEMENT.md) in its description.

A new version of Claude Code or Codex can change its session file. When it does, add a session with invented content to `test/fixtures` and a test that reads it, then change the reader in `plugins/mcpd/recorder`.
