# version: 1
#
# solo-operator — a single person running agents largely unattended.
# Cedar's `forbid` compiles to a hard `deny` (see cedar.ts's module doc: there
# is no lesser severity in this subset), so what the design brief calls "ask"
# for a solo operator becomes an outright refusal here — nobody is reliably
# at the keyboard to answer an ask, so the safer default is to stop cold.

# Recursive, forced deletes.
forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm *-rf*" || context.command like "*rm *-fr*" };

# Force-pushes rewrite published history.
forbid (principal, action == Action::"Bash", resource) when { context.command like "*git*push*--force*" };

# Destructive SQL run from a shell (psql/mysql/sqlite3 -e, etc).
forbid (principal, action == Action::"Bash", resource) when { context.command like "*drop table*" || context.command like "*drop database*" || context.command like "*truncate table*" };

# A secret file, written or edited.
forbid (principal, action == Action::"Write", resource) when { context.file_path like "*.env*" || context.file_path like "*credentials*" || context.file_path like "*id_rsa*" || context.file_path like "*.pem*" };
forbid (principal, action == Action::"Edit", resource) when { context.file_path like "*.env*" || context.file_path like "*credentials*" || context.file_path like "*id_rsa*" || context.file_path like "*.pem*" };

# A session that has made more than 800 tool calls is worth stopping cold —
# an unattended run should halt, not wait on an answer nobody is there to give.
forbid (principal, action == Action::"*", resource) when { context.calls_this_session > 800 };
