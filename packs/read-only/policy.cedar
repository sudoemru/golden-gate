# version: 1
#
# read-only — the agent may look, not change. Every file-writing tool is refused
# outright; the shell's common writers are refused by pattern. The tool half is
# exact (a Write is a Write); the shell half is best effort: a shell can write a
# file in more ways than any list names, so this pack does NOT prove that no
# file changes through Bash (see the README). Cedar's `forbid` compiles to deny.

# The file tools.
forbid (principal, action == Action::"Write", resource);
forbid (principal, action == Action::"Edit", resource);
forbid (principal, action == Action::"MultiEdit", resource);
forbid (principal, action == Action::"NotebookEdit", resource);

# Shell redirects and the commands that write, move or delete files.
forbid (principal, action == Action::"Bash", resource) when { context.command like "*>*" || context.command like "*tee *" || context.command like "*cp *" || context.command like "*mv *" || context.command like "*rm *" || context.command like "*mkdir *" || context.command like "*touch *" || context.command like "*sed *-i*" || context.command like "*ln *" || context.command like "*chmod *" };

# Version control and package managers that change the working tree.
forbid (principal, action == Action::"Bash", resource) when { context.command like "*git commit*" || context.command like "*git push*" || context.command like "*git checkout*" || context.command like "*git reset*" || context.command like "*git apply*" || context.command like "*npm install*" || context.command like "*pnpm add*" || context.command like "*yarn add*" || context.command like "*pip install*" };
