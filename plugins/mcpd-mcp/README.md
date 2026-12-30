# mcpd MCP server

Connects Claude Code to the MCP server of your [mcpd](https://mcpd.sh), an open-source tracing server for AI agents. Claude can then find a run, open its steps with their prompts and errors, and compare cost, latency and failures over a time window.

```text
/plugin install mcpd-mcp --marketplace loruorg/mcpd-coding-agents
```

It needs two settings, which Claude Code asks for when you turn the plugin on: the address of your mcpd with `/mcp` at the end, and a key with the read scope. A local mcpd without keys needs no key.

Every tool of the server only reads. Give the plugin a read key for one project, and set an admin key on the daemon, because without one a read key can delete traces. Requests go to the address you set and nowhere else.

The [mcpd plugin](../mcpd) in this repository records Claude Code sessions. You can use one without the other.
