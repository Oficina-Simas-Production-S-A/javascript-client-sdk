import { batch } from "solid-js";

import type { ChannelUnread as APIChannelUnread } from "stoat-api";

import { ChannelUnread } from "../classes/ChannelUnread.js";
import { Channel } from "../classes/index.js";
import type { HydratedChannelUnread } from "../hydration/channelUnread.js";

import { ClassCollection } from "./Collection.js";

/**
 * Collection of Channel Unreads
 */
export class ChannelUnreadCollection extends ClassCollection<
  ChannelUnread,
  HydratedChannelUnread
> {
  #retry: number | undefined;

  /**
   * Channels whose local read marker the server may not know yet, and until
   * when (ms since epoch) to keep it through a sync.
   */
  #held = new Map<string, number>();

  /**
   * Keep the local read marker of a channel through syncs until `until`.
   *
   * A read is shown at once but reaches the server later: the request waits
   * out the rate limiter (1.5 to 4 s), then goes API → RabbitMQ → crond →
   * database. A sync in that window, which every reconnect runs, used to bring
   * back the old marker and the message read again as unread.
   * @param channelId Channel id
   * @param until Time in ms since epoch; `Infinity` while the request is out
   */
  holdLocal(channelId: string, until: number): void {
    this.#held.set(channelId, until);
  }

  /**
   * A message was acknowledged, here or on another device
   *
   * Only moves the marker forward: the server echoes our own acks back, and a
   * late or repeated one must not make a read message unread again. Mentions
   * newer than the acknowledged message stay.
   * @param channel Channel
   * @param messageId Last read message
   */
  acknowledge(channel: Channel, messageId: string): void {
    const unread = this.for(channel);
    const forward = (unread.lastMessageId ?? "").localeCompare(messageId) < 0;
    const read = [...unread.messageMentionIds].filter(
      (id) => id.localeCompare(messageId) <= 0,
    );
    if (!forward && !read.length) return;

    batch(() => {
      if (forward) {
        this.updateUnderlyingObject(channel.id, "lastMessageId", messageId);
      }

      for (const id of read) {
        unread.messageMentionIds.delete(id);
      }
    });

    // The server writes this down a moment later: a sync in between must not
    // bring the old marker back. A request of our own still out holds longer.
    this.holdLocal(
      channel.id,
      Math.max(this.#held.get(channel.id) ?? 0, Date.now() + 10e3),
    );
  }

  /**
   * Load unread information from server
   *
   * What comes back replaces whatever is held locally. It has to overwrite,
   * not fill gaps: the request takes a round trip, and anything reading
   * `Channel.unread` in the meantime — the sidebar, an unread badge — goes
   * through {@link for}, which registers an entry with no `last_id` at all.
   * Handing those entries back untouched would throw away every read marker
   * the server just sent, and the whole account would read as unread.
   *
   * The exception is a channel read here whose acknowledgement may still be
   * on its way ({@link holdLocal}): the local marker is newer than the answer
   * and stays. Mentions past that marker are still taken from the answer, as
   * they may have arrived while we were offline.
   */
  async sync(): Promise<void> {
    clearTimeout(this.#retry);
    const startedAt = Date.now();
    const unreads = await this.client.api.get("/sync/unreads");

    // Held when the request left: the answer may predate that read.
    const held = (id: string) => (this.#held.get(id) ?? -Infinity) > startedAt;

    batch(() => {
      const fromServer = new Set<string>();

      for (const unread of unreads) {
        fromServer.add(unread._id.channel);
        const local = held(unread._id.channel)
          ? this.get(unread._id.channel)
          : undefined;

        if (!local) {
          this.overwrite(unread);
          continue;
        }

        for (const id of unread.mentions ?? []) {
          if (id.localeCompare(local.lastMessageId ?? "") > 0) {
            local.messageMentionIds.add(id);
          }
        }
      }

      // A channel the server holds no record for has never been read, so any
      // marker sitting here is stale and has to go.
      for (const id of [...this.keys()]) {
        if (!fromServer.has(id) && !held(id)) this.delete(id);
      }
    });

    const now = Date.now();
    for (const [id, until] of this.#held) {
      if (until <= now) this.#held.delete(id);
    }
  }

  /**
   * Try {@link sync} again after it failed, backing off (5 s, 15 s, 45 s).
   * A later sync, such as the one of a reconnect's Ready, cancels the wait.
   * @param attempt Retries already made
   */
  retrySync(attempt = 0): void {
    clearTimeout(this.#retry);
    if (attempt >= 3) return;

    this.#retry = setTimeout(
      () =>
        this.sync().catch((error) => {
          console.error("[unreads] sync retry failed:", error);
          this.retrySync(attempt + 1);
        }),
      5e3 * 3 ** attempt,
    ) as never;
  }

  /**
   * Write server data over the entry for a channel, creating it if needed
   * @param data Data
   */
  private overwrite(data: APIChannelUnread): ChannelUnread {
    const id = data._id.channel;
    const instance = this.get(id) ?? new ChannelUnread(this, id);

    // Re-hydrating keeps the instance the UI already holds a reference to,
    // and swaps the data underneath it.
    this.add(id, instance, this.hydrate("channelUnread", this.client, data));

    return instance;
  }

  /**
   * Clear all unread data
   */
  reset(): void {
    for (const id of [...this.keys()]) {
      this.delete(id);
    }
  }

  /**
   * Get or create
   * @param id Id
   * @param data Data
   */
  getOrCreate(id: string, data: APIChannelUnread): ChannelUnread {
    if (this.has(id)) {
      return this.get(id)!;
    } else {
      const instance = new ChannelUnread(this, id);
      this.create(id, "channelUnread", instance, this.client, data);
      return instance;
    }
  }

  /**
   * Get channel unread data for a specific Channel
   * @param channel Channel
   * @returns Unread
   */
  for(channel: Channel): ChannelUnread {
    return this.getOrCreate(channel.id, {
      _id: {
        channel: channel.id,
        user: this.client.user!.id,
      },
      last_id: null,
      mentions: [],
    });
  }
}
