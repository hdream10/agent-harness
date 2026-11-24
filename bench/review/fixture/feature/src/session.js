const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Session {
  constructor(transport) {
    this.transport = transport;
    this.state = 'idle';
    this.reconnecting = false;
  }

  async connect() {
    await this.transport.open();
    this.state = 'open';
  }

  async reconnect() {
    if (this.reconnecting) return false;
    this.reconnecting = true;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.transport.open();
        this.state = 'open';
        this.reconnecting = false;
        return true;
      } catch (e) {
        await sleep(attempt * 500);
      }
    }
    this.state = 'failed';
    return false;
  }
}
