// One transport-independent ceiling: writers and every hub enforce the same
// bytes-on-the-wire limit (30.09 review 3, hub 6; 29.10 oversized brain record).
export const MAX_BLOB_BYTES = 8 * 1024 * 1024;
