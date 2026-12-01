import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import install, {
	formatTemperatureStatus,
	parseTemperatureSample,
} from "../integrations/pi/qwen-gpu-temperature.mjs";

const schema = "urn:qwen-r9700:gpu-temperature:v2";
const foreground = {
	dim: "\x1b[38;5;241m",
	warning: "\x1b[38;5;226m",
	error: "\x1b[38;5;167m",
};
const orange = "\x1b[38;5;208m";
const theme = { fg(color, text) { return `${this.getFgAnsi(color)}${text}\x1b[39m`; }, getFgAnsi(color) {
	assert.ok(Object.hasOwn(foreground, color), `unknown theme color ${color}`);
	return foreground[color];
} };

test("temperature samples are validated and formatted with both AMD sensors", () => {
	const now = Date.now();
	const sample = parseTemperatureSample(JSON.stringify({
		schema,
		observed_at_ms: now,
		edge_millicelsius: 34_500,
		junction_millicelsius: 36_000,
		fan_percent: 25,
	}), now);
	assert.equal(formatTemperatureStatus(sample), "\u00a036°C · 34°C · 25%");
	assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, observed_at_ms: now - 20_000 }), now),
		/stale/);
	assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, fan_percent: 101 }), now), /invalid/);
	const legacy = parseTemperatureSample(JSON.stringify({
		...sample,
		schema: "urn:qwen-r9700:gpu-temperature:v1",
		fan_percent: undefined,
	}), now);
	assert.equal(formatTemperatureStatus(legacy), "\u00a036°C · 34°C");
});

test("Memory used/total GiB is shown after the fan without a repeated label and invalid pairs are rejected", () => {
	const now = Date.now();
	const sample = {
		schema: "urn:qwen-r9700:gpu-temperature:v3", observed_at_ms: now,
		edge_millicelsius: 56_000, junction_millicelsius: 99_000, fan_percent: 80,
		vram_used_bytes: 28.5 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3,
	};
	assert.equal(formatTemperatureStatus(parseTemperatureSample(JSON.stringify(sample), now)),
		"\u00a099°C · 56°C · 80% · 28.5 / 32.0 GiB");
	assert.equal(formatTemperatureStatus(parseTemperatureSample(JSON.stringify({ ...sample,
		vram_used_bytes: 0 }), now)), "\u00a099°C · 56°C · 80% · 0.0 / 32.0 GiB");
	assert.equal(formatTemperatureStatus(parseTemperatureSample(JSON.stringify({ ...sample,
		vram_used_bytes: null, vram_total_bytes: null }), now)), "\u00a099°C · 56°C · 80%");
	for (const pair of [
		{ vram_used_bytes: -1 }, { vram_used_bytes: 33 * 1024 ** 3 },
		{ vram_total_bytes: 0 }, { vram_total_bytes: null }, { vram_used_bytes: null },
		{ vram_used_bytes: "100" }, { vram_used_bytes: 0.5 },
		{ vram_used_bytes: Number.MAX_SAFE_INTEGER + 1 },
	]) assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, ...pair }), now), /invalid/);
});

test("the junction temperature retains its width while edge, fan and VRAM values stay compact", () => {
	const sample = { junction_millicelsius: 91_000, edge_millicelsius: 41_000, fan_percent: 29,
		vram_used_bytes: Math.round(31.8 * 1024 ** 3), vram_total_bytes: Math.round(31.9 * 1024 ** 3) };
	const status = formatTemperatureStatus(sample);
	assert.equal(status, "\u00a091°C · 41°C · 29% · 31.8 / 31.9 GiB");
	assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: 100_000,
		edge_millicelsius: 8_999 }), "100°C · 8°C · 29% · 31.8 / 31.9 GiB");
	assert.equal(formatTemperatureStatus({ ...sample, fan_percent: 9,
		vram_used_bytes: Math.round(9.9 * 1024 ** 3) }), "\u00a091°C · 41°C · 9% · 9.9 / 31.9 GiB");
});

test("each temperature uses its measured threshold and restores the dim foreground", () => {
	const sample = { junction_millicelsius: 90_000, edge_millicelsius: 90_000,
		fan_percent: 89, vram_used_bytes: 28.5 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3 };
	const otherReadings = " · 89% · 28.5 / 32.0 GiB";
	for (const [value, text, color] of [
		[99_999, "99°C", ""],
		[100_000, "100°C", foreground.warning],
		[100_001, "100°C", foreground.warning],
		[104_999, "104°C", foreground.warning],
		[105_000, "105°C", orange],
		[105_001, "105°C", orange],
		[109_999, "109°C", orange],
		[110_000, "110°C", foreground.error],
		[110_001, "110°C", foreground.error],
	]) {
		const reading = color ? `${color}${text}${foreground.dim}` : text;
		const junctionReading = color ? reading : `\u00a0${reading}`;
		assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: value }, theme),
			`${junctionReading} · 90°C${otherReadings}`, `junction at ${value} m°C`);
		assert.equal(formatTemperatureStatus({ ...sample, edge_millicelsius: value }, theme),
			`\u00a090°C · ${reading}${otherReadings}`, `edge at ${value} m°C`);
	}
	assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: 110_000, edge_millicelsius: 106_000 }),
		`110°C · 106°C${otherReadings}`);
	assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: 100_000, edge_millicelsius: 105_000 }, theme),
		`${foreground.warning}100°C${foreground.dim} · ${orange}105°C${foreground.dim}${otherReadings}`);
});

test("extension uses one tmpfs client heartbeat and clears it on shutdown", (t) => {
	const root = mkdtempSync(join(tmpdir(), "qwen-gpu-temperature-extension-"));
	const state = join(root, "state");
	const clients = join(state, "clients");
	mkdirSync(clients, { recursive: true, mode: 0o700 });
	chmodSync(root, 0o700);
	chmodSync(state, 0o700);
	chmodSync(clients, 0o700);
	const helper = join(root, "helper");
	writeFileSync(helper, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(state, "sample.json"), JSON.stringify({
		schema: "urn:qwen-r9700:gpu-temperature:v3",
		observed_at_ms: Date.now(),
		edge_millicelsius: 35_000,
		junction_millicelsius: 40_000,
		fan_percent: 31,
		vram_used_bytes: 28.5 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3,
	}), { mode: 0o600 });

	const previous = {
		state: process.env.QWEN_RADIANCE_GPU_TEMPERATURE_STATE,
		helper: process.env.QWEN_RADIANCE_GPU_TEMPERATURE_HELPER,
		host: process.env.QWEN_RADIANCE_CACHE_HOST,
	};
	process.env.QWEN_RADIANCE_GPU_TEMPERATURE_STATE = state;
	process.env.QWEN_RADIANCE_GPU_TEMPERATURE_HELPER = helper;
	process.env.QWEN_RADIANCE_CACHE_HOST = "lewis@ai";
	t.after(() => {
		for (const [name, value] of Object.entries(previous)) {
			const key = name === "state" ? "QWEN_RADIANCE_GPU_TEMPERATURE_STATE" :
				name === "helper" ? "QWEN_RADIANCE_GPU_TEMPERATURE_HELPER" : "QWEN_RADIANCE_CACHE_HOST";
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});

	const handlers = new Map();
	const statuses = [];
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	let refreshIntervalMs;
	let refreshCallback;
	t.mock.method(globalThis, "setInterval", (callback, milliseconds) => {
		refreshIntervalMs = milliseconds;
		refreshCallback = callback;
		return { unref() {} };
	});
	t.mock.method(globalThis, "clearInterval", () => {});
	let coverage = "VRAM 66,000 · RAM 0 · Disk 0 · Cold 160";
	let bound = 0;
	install({ on(name, handler) { handlers.set(name, handler); } }, { residency: {
		start() {}, stop() {}, bind() { bound++; }, readBreakdown(tokens) {
			assert.equal(tokens, 66_160);
			return coverage;
		},
	} });
	const ctx = {
		mode: "tui",
		model: { provider: "qwen-r9700" },
		getContextUsage: () => ({ tokens: 66_160 }),
		ui: { theme, setStatus(key, value) { statuses.push([key, value]); } },
	};
	handlers.get("session_start")({}, ctx);
	assert.equal(statuses.at(-1)[1], "\u00a040°C · 35°C · 31% · 28.5 / 32.0 GiB");
	assert.equal(refreshIntervalMs, 100);
	assert.equal(readdirSync(clients).length, 1);
	assert.ok(statuses.some(([key, value]) => key === "qwen-cache-residency" && value === coverage));
	coverage = "VRAM 0 · RAM 66,000 · Disk 0 · Cold 160";
	writeFileSync(join(state, "sample.json"), JSON.stringify({
		schema: "urn:qwen-r9700:gpu-temperature:v3", observed_at_ms: now, edge_millicelsius: 101_000,
		junction_millicelsius: 106_000, fan_percent: 32,
		vram_used_bytes: 29 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3,
	}));
	now += 500;
	refreshCallback();
	assert.deepEqual(statuses.at(-1), ["qwen-cache-residency", coverage]);
	assert.equal(statuses.filter(([key]) => key === "qwen-gpu-temperature").at(-1)[1], "\u00a040°C · 35°C · 31% · 28.5 / 32.0 GiB");
	now += 500;
	refreshCallback();
	assert.deepEqual(statuses.at(-1), ["qwen-gpu-temperature",
		`${orange}106°C${foreground.dim} · ${foreground.warning}101°C${foreground.dim} · 32% · 29.0 / 32.0 GiB`]);
	handlers.get("session_compact")({}, ctx);
	assert.equal(bound, 1, "compaction rebinds residency to the new generation");
	handlers.get("session_shutdown")();
	assert.equal(readdirSync(clients).length, 0);
	assert.deepEqual(statuses.at(-1), ["qwen-gpu-temperature", undefined]);
});
