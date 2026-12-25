import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";
import { type CommandName, type CommandParams, commandTtlMs } from "../commands.js";
import { type Command, type Frame, parseFrame } from "../frames.js";
import { type SigningKeyPair, signEnvelope } from "../signing.js";
import { FrameQueue } from "./queue.js";
export interface FakeCloudOptions {
	port: number;
	environmentId: string;
	serviceKey: string;
	signingKey: SigningKeyPair;
}
export class FakeCloud {
	private server: Server<undefined> | undefined;
	private socket: ServerWebSocket<undefined> | undefined;
	private queue = new FrameQueue();
	private envelopes = new Map<string, string>();
	private options: FakeCloudOptions | undefined;
	private connections = 0;
	/** The number each connection got when it opened, for its own session ID. */
	private sessions = new WeakMap<object, number>();
	private clockOffset = 0;
	advanceClock(ms: number) {
		this.clockOffset += ms;
	}
	url = "";
	start(options: FakeCloudOptions) {
		this.options = options;
		this.server = Bun.serve<undefined>({
			hostname: "127.0.0.1",
			port: options.port,
			fetch: (request, server) =>
				server.upgrade(request, { data: undefined })
					? undefined
					: new Response("Upgrade required", { status: 426 }),
			websocket: {
				open: (socket) => {
					this.socket = socket;
					this.sessions.set(socket, ++this.connections);
				},
				message: (socket, data) => {
					try {
						const frame = parseFrame(data);
						this.queue.push(frame);
						if (frame.type === "hello") {
							if (frame.environmentId !== options.environmentId) {
								socket.close(4403);
								return;
							}
							if (frame.serviceKey !== options.serviceKey) {
								socket.close(4401);
								return;
							}
							// Answered on the connection that said hello, which need not be the latest one.
							const ok: Frame = {
								type: "hello.ok",
								v: 1,
								sessionId: `csn_test_${this.sessions.get(socket)}`,
								serverTime: new Date().toISOString(),
								heartbeatMs: 20000,
								primary: true,
								desiredPolicy: null,
								// Only a connector that offers guardrails is told the desired set.
								...(frame.capabilities.includes("decision.events")
									? { decisionEvents: true as const }
									: {}),
								...(frame.capabilities.includes("guardrails") ? { desiredGuardrails: null } : {}),
								signingKeys: [{ kid: options.signingKey.kid, status: "active" }],
							};
							socket.send(JSON.stringify(ok));
						}
					} catch {
						socket.close(4400);
					}
				},
				close: (socket) => {
					if (this.socket === socket) this.socket = undefined;
				},
			},
		});
		this.url = `ws://127.0.0.1:${this.server.port}/v1/connector`;
		return this;
	}
	send(frame: Frame) {
		if (!this.socket) throw new Error("No connector");
		this.socket.send(JSON.stringify(frame));
	}
	async signAndSend<N extends CommandName>(
		name: N,
		params: CommandParams<N>,
		opts: Partial<Omit<Command, "type" | "v" | "name" | "params" | "sig">> = {},
	) {
		if (!this.options) throw new Error("Cloud not started");
		const now = Date.now() + this.clockOffset;
		const id = opts.id ?? `rcmd_${crypto.randomUUID().replaceAll("-", "")}`;
		const frame = await signEnvelope(
			{
				type: "command",
				v: 1,
				id,
				commandId: name === "sharing.execute" ? id : null,
				environmentId: this.options.environmentId,
				seq: name === "sharing.execute" ? 1 : 0,
				issuedAt: new Date(now).toISOString(),
				expiresAt: new Date(now + commandTtlMs(name)).toISOString(),
				kid: this.options.signingKey.kid,
				name,
				params: z.json().parse(JSON.parse(JSON.stringify(params))),
				...opts,
			},
			this.options.signingKey.privateKey,
		);
		this.envelopes.set(frame.id, JSON.stringify(frame));
		this.send(frame);
		return frame;
	}
	resend(envelopeId: string) {
		const bytes = this.envelopes.get(envelopeId);
		if (!bytes || !this.socket) throw new Error("Missing envelope or connector");
		this.socket.send(bytes);
	}
	nextFrame<T extends Frame["type"]>(type: T, timeoutMs = 1000) {
		return this.queue.next(type, timeoutMs);
	}
	close(code = 1000) {
		this.socket?.close(code);
	}
	async stop() {
		this.queue.dispose();
		await this.server?.stop(true);
		this.server = undefined;
		this.socket = undefined;
	}
}
