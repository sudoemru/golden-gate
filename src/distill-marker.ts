/** Env marker set on the `claude -p` distillation child, so the child's own hooks record nothing. A leaf: the recorder reads it on every call. */
export const DISTILL_MARKER = "OPENGATE_DISTILLING";
