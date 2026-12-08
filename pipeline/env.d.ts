declare module 'ws' {
  class WebSocket {
    constructor(address: string, options?: { headers?: Record<string, string> });
    on(event: 'open', listener: () => void): this;
    on(event: 'message', listener: (data: string | Buffer) => void): this;
    on(event: 'close', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    close(): void;
  }
  export default WebSocket;
}
