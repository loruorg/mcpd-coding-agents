# Working in this repository

- `plugins/mcpd` is one plugin for two hosts. `.claude-plugin/plugin.json` and `hooks/` are for Claude Code. `plugin.json` and `codex/` are for Codex. Both use `recorder/`.
- The plugin ships as it is in the repository: plain JavaScript with types in comments, no build and no dependencies. Files in `recorder/` import nothing from Node, except `node-host.js`, because Claude Code runs them without Node.
- In `hooks/register.js`, pass `$` only to functions declared at the top of the file. Give `$.env.get` a literal name. `claude plugin validate` refuses other uses, and Claude Code then loads no module and says nothing.
- On Windows, Codex runs `commandWindows` of `codex/hooks.json` in PowerShell or in cmd. It must work in both, so it has no `%NAME%` and no `$env:NAME`.
- Never throw into the host and never make a turn wait. A problem is told once in a session.
- With `content` off, no prompt, answer, tool input, tool result, path or task name leaves the machine. The tests check this with every fixture.
- Fixtures hold invented content only. Never commit a session file of a real person.
- `npm run lint`, `npm run types` and `npm test` pass before a commit. Run `claude plugin validate --strict` on both plugins.
- Texts: British spelling, short sentences, no em dashes, no claim that was not tested.
- Raise `version` in both manifests of `plugins/mcpd` and in `package.json` together.
