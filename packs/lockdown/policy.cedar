# version: 1
#
# lockdown — only the reading tools run. The shell, every file-writing tool and
# the web are refused outright. Tools this file does not name (an MCP server's
# tools, for one) are not covered: see the README.

forbid (principal, action == Action::"Bash", resource);
forbid (principal, action == Action::"Write", resource);
forbid (principal, action == Action::"Edit", resource);
forbid (principal, action == Action::"MultiEdit", resource);
forbid (principal, action == Action::"NotebookEdit", resource);
forbid (principal, action == Action::"WebFetch", resource);
forbid (principal, action == Action::"WebSearch", resource);
