/**
 * Read and delivery receipts of direct messages and groups.
 *
 * Mirrors `crates/core/models/src/v0/channel_receipts.rs`; like the
 * soundboard, `stoat-api` does not carry these types until it is republished.
 */

/** How far someone got in a channel, as the API returns it */
export type APIReceipt = {
  user: string;
  delivered_id?: string;
  read_id?: string;
  since?: string;
};

/** Receipts of one channel, as they come in Ready */
export type APIChannelReceipts = {
  id: string;
  receipts: APIReceipt[];
};

/** How far someone got in a channel: ids of messages, which only move forward */
export type Receipt = {
  /** Every message up to this one reached one of their devices */
  deliveredId?: string;
  /** Every message up to this one was read */
  readId?: string;
  /** They joined the group here: older messages were never theirs to receive */
  since?: string;
};

/** What happened to a message we sent */
export type ReceiptStatus = "sent" | "delivered" | "read";

/**
 * Bring a receipt up to date. News may repeat or come out of order, so each
 * marker keeps the later id; with nothing new, the same object comes back.
 */
export function mergeReceipt(
  current: Receipt | undefined,
  news: APIReceipt,
): Receipt {
  const merged: Receipt = {
    deliveredId: later(current?.deliveredId, news.delivered_id),
    readId: later(current?.readId, news.read_id),
    since: later(current?.since, news.since),
  };

  return current &&
    current.deliveredId === merged.deliveredId &&
    current.readId === merged.readId &&
    current.since === merged.since
    ? current
    : merged;
}

/** The later of two message ids */
function later(a?: string, b?: string): string | undefined {
  return (a ?? "") >= (b ?? "") ? a : b;
}
