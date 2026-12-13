// Wine only: Wine fails a TCP connect when SO_KEEPALIVE timing is set before the
// socket is connected (undici does that), so apply it once connected.
import net from "node:net";
const setKeepAlive = net.Socket.prototype.setKeepAlive;
net.Socket.prototype.setKeepAlive = function (...args) {
  if (this.connecting) {
    this.once("connect", () => setKeepAlive.apply(this, args));
    return this;
  }
  return setKeepAlive.apply(this, args);
};
