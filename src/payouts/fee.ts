/** 1% of the payout, rounded half up to a whole cent. It comes out of what the recipient receives. */
export const feeFor = (amountCents: bigint): bigint => (amountCents + 50n) / 100n;
