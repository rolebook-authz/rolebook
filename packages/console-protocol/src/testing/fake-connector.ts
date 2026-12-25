import { type Command, type Frame, type Hello, parseFrame } from "../frames.js";
import { FrameQueue } from "./queue.js";
export class FakeConnector {
	private socket: WebSocket | undefined;
	private queue = new FrameQueue();
	readonly received: string[] = [];
	readonly closes: number[] = [];
	async start(options: {
		url: string;
		hello: Hello;
		onCommand?: (frame: Command, connector: FakeConnector) => void | Promise<void>;
	}) {
		const socket = new WebSocket(options.url);
		this.socket = socket;
		socket.addEventListener("message", (event) => {
			try {
				const frame = parseFrame(event.data);
				this.received.push(String(event.data));
				this.queue.push(frame);
				if (frame.type === "ping") this.send({ type: "pong", v: 1, nonce: frame.nonce });
				if (frame.type === "command") void options.onCommand?.(frame, this);
			} catch {
				socket.close(4400);
			}
		});
		socket.addEventListener("close", (event) => {
			this.closes.push(event.code);
		});
		await new Promise<void>((resolve, reject) => {
			socket.addEventListener("open", () => resolve(), { once: true });
			socket.addEventListener("error", () => reject(new Error("WebSocket failed")), { once: true });
		});
		this.send(options.hello);
		return this;
	}
	send(frame: Frame) {
		if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw new Error("Not connected");
		this.socket.send(JSON.stringify(frame));
	}
	nextFrame<T extends Frame["type"]>(type: T, timeoutMs = 1000) {
		return this.queue.next(type, timeoutMs);
	}
	close(code = 1000) {
		this.socket?.close(code);
	}
	stop() {
		this.close();
		this.queue.dispose();
	}
}
