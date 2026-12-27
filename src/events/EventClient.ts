import type { Accessor, Setter } from "solid-js";
import { createSignal } from "solid-js";

import { AsyncEventEmitter } from "@vladfrangu/async_event_emitter";
import { JSONParse, JSONStringify } from "json-with-bigint";
import type { Error } from "stoat-api";

import type { ProtocolV1 } from "./v1.js";

/**
 * Available protocols to connect with
 */
export type AvailableProtocols = 1;

/**
 * Protocol mapping
 */
type Protocols = {
  1: ProtocolV1;
};

/**
 * Select a protocol by its key
 */
export type EventProtocol<T extends AvailableProtocols> = Protocols[T];

/**
 * All possible event client states.
 */
export enum ConnectionState {
  Idle,
  Connecting,
  Connected,
  Disconnected,
}

/**
 * Event client options object
 */
export interface EventClientOptions {
  /**
   * Whether to log events
   * @default false
   */
  debug: boolean;

  /**
   * Time in seconds between Ping packets sent to the server
   * @default 30
   */
  heartbeatInterval: number;

  /**
   * Maximum time in seconds between Ping and corresponding Pong
   * @default 10
   */
  pongTimeout: number;

  /**
   * Maximum time in seconds between init and first message
   *
   * Longer than the ~21 s a browser on Windows takes to give up on an address
   * that never answers and try the next one.
   * @default 25
   */
  connectTimeout: number;
}

/**
 * Events provided by the client.
 */
type Events<T extends AvailableProtocols, P extends EventProtocol<T>> = {
  error: [error: Error];
  event: [event: P["server"]];
  state: [state: ConnectionState];
};

/**
 * Simple wrapper around the Revolt websocket service.
 */
export class EventClient<
  T extends AvailableProtocols,
> extends AsyncEventEmitter<Events<T, EventProtocol<T>>> {
  readonly options: EventClientOptions;

  #protocolVersion: T;
  #transportFormat: "json" | "msgpack";

  readonly ping: Accessor<number>;
  #setPing: Setter<number>;

  readonly state: Accessor<ConnectionState>;
  #setStateSetter: Setter<ConnectionState>;

  #socket: WebSocket | undefined;

  /**
   * Tears down the current connection's timers and handlers.
   *
   * Timers belong to a single connection. They used to be fields of the
   * client, shared by every attempt: a socket closed from the other end left
   * its heartbeat running forever, pinging whatever socket came next, and two
   * pings in flight overwrote each other's pong timeout, so the orphaned one
   * dropped a healthy connection 10 s later. Seen in Dec 2026 as clients
   * reconnecting every 30 s (every ~2 min with a throttled window, where
   * Chromium lines every timer up on the same minute).
   */
  #teardown: (() => void) | undefined;

  /** The attempt still waiting to know where to connect, if any */
  #waiting: symbol | undefined;

  /** Pong timeout of the current connection, cleared by a Pong */
  #pongTimeoutReference: number | undefined;

  #lastError: // eslint-disable-next-line @typescript-eslint/no-explicit-any
  { type: "socket"; data: any } | { type: "revolt"; data: Error } | undefined;

  /**
   * Create a new event client.
   * @param protocolVersion Target protocol version
   * @param transportFormat Communication format
   * @param options Configuration options
   */
  constructor(
    protocolVersion: T,
    transportFormat: "json" = "json",
    options?: Partial<EventClientOptions>,
  ) {
    super();

    this.#protocolVersion = protocolVersion;
    this.#transportFormat = transportFormat;

    this.options = {
      heartbeatInterval: 30,
      pongTimeout: 10,
      connectTimeout: 25,
      debug: false,
      ...options,
    };

    const [state, setState] = createSignal(ConnectionState.Idle);
    this.state = state;
    this.#setStateSetter = setState;

    const [ping, setPing] = createSignal(-1);
    this.ping = ping;
    this.#setPing = setPing;

    this.disconnect = this.disconnect.bind(this);
  }

  /**
   * Set the current state
   * @param state state
   */
  private setState(state: ConnectionState): void {
    this.#setStateSetter(state);
    this.emit("state", state);
  }

  /**
   * Connect to the websocket service.
   *
   * The URI may still be on its way (the server's configuration, being read
   * again): the attempt waits for it, for as long as a socket would have to
   * open. Without it the attempt ends as Disconnected, like any other failure,
   * and nothing was sent anywhere.
   * @param uri WebSocket URI
   * @param token Authentication token
   */
  connect(uri: string | Promise<string>, token: string): void {
    this.disconnect();
    this.#lastError = undefined;
    this.setState(ConnectionState.Connecting);

    if (typeof uri === "string") return this.#open(uri, token);

    const waiting = (this.#waiting = Symbol("waiting for the URI"));
    const settle = (then: () => void) => {
      clearTimeout(timeout);
      if (this.#waiting !== waiting) return;
      this.#waiting = undefined;
      then();
    };
    const fail = (error: unknown) =>
      settle(() => {
        this.#lastError = { type: "socket", data: error };
        this.setState(ConnectionState.Disconnected);
      });
    const timeout = setTimeout(
      () => fail(new Error("Timed out waiting for the events address")),
      this.options.connectTimeout * 1e3,
    );
    uri.then((uri) => settle(() => this.#open(uri, token)), fail);
  }

  /**
   * Open the socket
   * @param uri WebSocket URI
   * @param token Authentication token
   */
  #open(uri: string, token: string): void {
    const url = new URL(uri);
    url.searchParams.set("version", this.#protocolVersion.toString());
    url.searchParams.set("format", this.#transportFormat);
    url.searchParams.set("token", token);

    // todo: pass-through ts as a configuration option
    // todo: then remove /settings/fetch from web client
    // todo: do the same for unreads
    // url.searchParams.append("ready", "users");
    // url.searchParams.append("ready", "servers");
    // url.searchParams.append("ready", "channels");
    // url.searchParams.append("ready", "members");
    // url.searchParams.append("ready", "emojis");
    // url.searchParams.append("ready", "voice_states");
    // url.searchParams.append("ready", "user_settings[ordering]");
    // url.searchParams.append("ready", "user_settings[notifications]");
    // url.searchParams.append("ready", "unreads or something");
    // url.searchParams.append("ready", "policy_changes");

    const socket = new WebSocket(url);
    this.#socket = socket;

    // Everything below belongs to this socket alone, and every handler checks
    // that it is still the current one: a late event from an older socket
    // must never touch the connection that replaced it.
    let heartbeat: number | undefined;
    const connectTimeout = setTimeout(
      () => this.#drop(socket),
      this.options.connectTimeout * 1e3,
    ) as never as number;

    this.#teardown = () => {
      clearTimeout(connectTimeout);
      clearInterval(heartbeat);
      clearTimeout(this.#pongTimeoutReference);
      this.#pongTimeoutReference = undefined;
      socket.onopen = null;
      socket.onerror = null;
      socket.onmessage = null;
      socket.onclose = null;
    };

    socket.onopen = () => {
      if (this.#socket !== socket) return;

      heartbeat = setInterval(() => {
        if (this.#socket !== socket) return;
        // Still waiting on the previous Pong: its timeout decides.
        if (this.#pongTimeoutReference !== undefined) return;

        this.send({ type: "Ping", data: +new Date() });
        this.#pongTimeoutReference = setTimeout(
          () => this.#drop(socket),
          this.options.pongTimeout * 1e3,
        ) as never;
      }, this.options.heartbeatInterval * 1e3) as never;
    };

    socket.onerror = (error) => {
      if (this.#socket !== socket) return;
      this.#lastError = { type: "socket", data: error };
      this.emit("error", error as never);
    };

    socket.onmessage = (event) => {
      if (this.#socket !== socket) return;
      clearTimeout(connectTimeout);

      if (this.#transportFormat === "json") {
        if (typeof event.data === "string") {
          this.handle(JSONParse(event.data));
        }
      }
    };

    socket.onclose = () => this.#drop(socket);
  }

  /**
   * End a connection that died (closed by the other side, or silent past a
   * timeout) and report it as Disconnected right away.
   *
   * It does not wait for the close handshake: on a dead network that takes
   * as long as the browser cares to wait, and the app would sit on a connection
   * that is gone instead of reconnecting.
   * @param socket Socket the caller belongs to; ignored unless it is current
   */
  #drop(socket: WebSocket): void {
    if (this.#socket !== socket) return;
    this.#teardown?.();
    this.#teardown = undefined;
    this.#socket = undefined;
    socket.close();
    this.setState(ConnectionState.Disconnected);
  }

  /**
   * Disconnect the websocket client.
   *
   * Meant for the app (logout, replacing the client, reconnecting), so it does
   * not emit a Disconnected event that would schedule a reconnect; the state
   * accessor still reads Disconnected.
   */
  disconnect(): void {
    const socket = this.#socket;
    if (!socket && !this.#waiting) return;
    this.#waiting = undefined;
    this.#teardown?.();
    this.#teardown = undefined;
    this.#socket = undefined;
    socket?.close();
    this.#setStateSetter(ConnectionState.Disconnected);
  }

  /**
   * Send an event to the server.
   * @param event Event
   */
  send(event: EventProtocol<T>["client"]): void {
    if (this.options.debug) console.debug("[C->S]", event);
    if (!this.#socket) throw "Socket closed, trying to send.";
    this.#socket.send(JSONStringify(event));
  }

  /**
   * Handle events intended for client before passing them along.
   * @param event Event
   */
  handle(event: EventProtocol<T>["server"]): void {
    if (this.options.debug) console.debug("[S->C]", event);
    switch (event.type) {
      case "Ping":
        this.send({
          type: "Pong",
          data: event.data,
        });
        return;
      case "Pong":
        clearTimeout(this.#pongTimeoutReference);
        this.#pongTimeoutReference = undefined;
        this.#setPing(+new Date() - event.data);
        if (this.options.debug) console.debug(`[ping] ${this.ping()}ms`);
        return;
      case "Error":
        this.#lastError = {
          type: "revolt",
          data: event.data,
        };
        this.emit("error", event.data);
        // Reported as Disconnected, with lastError set, so the app can tell
        // a dead session (log out) from anything else (reconnect).
        if (this.#socket) this.#drop(this.#socket);
        return;
    }

    switch (this.state()) {
      case ConnectionState.Connecting:
        if (event.type === "Authenticated") {
          // no-op
        } else if (event.type === "Ready") {
          this.emit("event", event);
          this.setState(ConnectionState.Connected);
        } else {
          throw `Unreachable code. Received ${event.type} in Connecting state.`;
        }
        break;
      case ConnectionState.Connected:
        if (event.type === "Authenticated" || event.type === "Ready") {
          throw `Unreachable code. Received ${event.type} in Connected state.`;
        } else {
          this.emit("event", event);
        }
        break;
      default:
        throw `Unreachable code. Received ${event.type} in state ${this.state()}.`;
    }
  }

  /**
   * Last error encountered by events client
   */
  get lastError():
    | {
        type: "socket";
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        data: any;
      }
    | {
        type: "revolt";
        data: Error;
      }
    | undefined {
    return this.#lastError;
  }
}
