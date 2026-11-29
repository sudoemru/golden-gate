/** A provider-key reference (env var name, optionally `vault:`/`env:` prefixed). A leaf module: policy parsing needs it without loading the vault (and with it the ledger). */
export const KEY_REF = /^(?:vault:|env:)?[A-Za-z_][A-Za-z0-9_]*$/;
