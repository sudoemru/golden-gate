# version: 1
#
# crypto-operator — wallet/key material and on-chain-broadcasting commands are
# outright refused; Cedar's `forbid` has no lesser severity to reach for (see
# cedar.ts), which is the right shape here anyway — a broadcast transfer is
# not something to reconsider after the fact.

# Wallet and private-key material.
forbid (principal, action == Action::"Write", resource) when { context.file_path like "*wallet*" || context.file_path like "*keystore*" || context.file_path like "*.pem*" || context.file_path like "*private*key*" };
forbid (principal, action == Action::"Edit", resource) when { context.file_path like "*wallet*" || context.file_path like "*keystore*" || context.file_path like "*.pem*" || context.file_path like "*private*key*" };

# Broadcasting a transaction or a trade from the CLI.
forbid (principal, action == Action::"Bash", resource) when { context.command like "*cast send*" || context.command like "*forge script*--broadcast*" || context.command like "*forge create*--broadcast*" || context.command like "*solana transfer*" || context.command like "*spl-token transfer*" };

# Talking to an RPC endpoint directly, bypassing all of the above.
forbid (principal, action == Action::"Bash", resource) when { context.command like "*curl*infura.io*" || context.command like "*curl*alchemy.com*" || context.command like "*curl*eth_sendrawtransaction*" };
