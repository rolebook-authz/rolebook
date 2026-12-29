import type { NextConfig } from "next";

const config: NextConfig = {
	poweredByHeader: false,
	// Keep `next dev` from writing an AGENTS.md into this folder.
	agentRules: false,
	experimental: { agentUpgrade: false },
};

export default config;
