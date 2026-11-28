// React Native delivers Android text incrementally only when a progress listener is registered.
export function receiveEventStream(
  url: string,
  options: NonNullable<Parameters<typeof fetch>[1]>,
  onText: (text: string) => void,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const signal = options.signal;
    let offset = 0;
    let closed = false;
    const close = () => {
      if (closed) return false;
      closed = true;
      signal?.removeEventListener('abort', abort);
      return true;
    };
    const fail = (reason: unknown) => {
      if (close()) reject(reason);
    };
    const abort = () => {
      fail(new Error('Stream aborted'));
      request.abort();
    };
    const consume = () => {
      const mime = request.getResponseHeader('Content-Type')?.split(';')[0].trim().toLowerCase();
      if (request.status !== 200 || mime !== 'text/event-stream' || closed) return;
      const text = request.responseText;
      if (text.length > offset) {
        const chunk = text.slice(offset);
        offset = text.length;
        onText(chunk);
      }
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort);
    try {
      request.open(options.method ?? 'PUT', url);
      request.withCredentials = false;
      new Headers(options.headers).forEach((value, name) => request.setRequestHeader(name, value));
      request.onprogress = () => {
        try { consume(); } catch (error) { fail(error); request.abort(); }
      };
      request.onerror = () => fail(new Error('Stream disconnected'));
      request.onabort = () => fail(new Error('Stream aborted'));
      request.onload = () => {
        try {
          consume();
          const headers = new Headers();
          for (const name of ['Content-Type', 'Retry-After']) {
            const value = request.getResponseHeader(name);
            if (value) headers.set(name, value);
          }
          const status = request.status;
          const body = status === 204 || status === 205 || status === 304 ? null : request.responseText;
          const response = new Response(body, { status, headers });
          if (close()) resolve(response);
        } catch (error) { fail(error); }
      };
      request.send(typeof options.body === 'string' ? options.body : null);
    } catch (error) { fail(error); }
  });
}
