export class Session {
  constructor(transport) {
    this.transport = transport;
    this.state = 'idle';
  }

  async connect() {
    await this.transport.open();
    this.state = 'open';
  }
}
