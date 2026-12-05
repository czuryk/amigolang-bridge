const TIMEOUT_MS = 15_000;

export class RelayError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** Calls the relay function. Only encrypted data and sealed addresses leave this computer. */
export function createRelayClient(baseURL, fetchImplementation = fetch) {
  async function post(route, body) {
    let response;
    try {
      response = await fetchImplementation(`${baseURL}/v1/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new RelayError(0, "network");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new RelayError(response.status, data.error ?? `http_${response.status}`);
    return data;
  }

  return {
    /** Returns the waiting record, or `null` when there is none. */
    async takeHandshake(box) {
      try {
        return await post("handshake/take", { box });
      } catch (error) {
        if (error instanceof RelayError && error.status === 404) return null;
        throw error;
      }
    },
    putHandshake: (box, blob) => post("handshake/put", { box, blob, kind: "pair" }),
    send: (message) => post("send", message),
    revoke: (box, address) => post("revoke", { box, address }),
  };
}
