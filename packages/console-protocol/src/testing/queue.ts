import type { Frame } from "../frames.js";
export class FrameQueue {
	private frames: Frame[] = [];
	private waiters: {
		type: Frame["type"];
		resolve: (frame: Frame) => void;
		reject: (error: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	}[] = [];
	push(frame: Frame) {
		const index = this.waiters.findIndex((waiter) => waiter.type === frame.type);
		const waiter = this.waiters[index];
		if (waiter) {
			this.waiters.splice(index, 1);
			clearTimeout(waiter.timer);
			waiter.resolve(frame);
		} else this.frames.push(frame);
	}
	next<T extends Frame["type"]>(type: T, timeoutMs = 1000): Promise<Extract<Frame, { type: T }>> {
		const index = this.frames.findIndex((frame) => frame.type === type);
		if (index !== -1)
			return Promise.resolve(this.frames.splice(index, 1)[0] as Extract<Frame, { type: T }>);
		return new Promise<Frame>((resolve, reject) => {
			const waiter = {
				type,
				resolve,
				reject,
				timer: setTimeout(() => {
					this.waiters = this.waiters.filter((value) => value !== waiter);
					reject(new Error(`Timed out waiting for ${type}`));
				}, timeoutMs),
			};
			this.waiters.push(waiter);
		}) as Promise<Extract<Frame, { type: T }>>;
	}
	dispose() {
		for (const waiter of this.waiters) {
			clearTimeout(waiter.timer);
			waiter.reject(new Error("Peer stopped"));
		}
		this.waiters = [];
		this.frames = [];
	}
}
