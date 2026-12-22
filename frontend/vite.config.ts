import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import wasm from "vite-plugin-wasm"
import { buildSync } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import versionPlugin from './vite-plugin-version.ts';


const appleItunesMetaPlugin: Plugin = {
	name: "AppleItunesMeta",
	transformIndexHtml() {
		if (process.env.BRAND !== "seb") {
			return [
				{
					tag: "meta",
					attrs: {
						name: "apple-itunes-app",
						content: "app-id=6736695801",
					},
					injectTo: "head",
				},
			];
		}
	},
};

const swBuildPlugin: Plugin = {
	name: "SWBuild",
	apply: "build",
	enforce: "post",
	transformIndexHtml() {
		buildSync({
			minify: true,
			bundle: true,
			entryPoints: [join(process.cwd(), "src", "sw.ts")],
			outfile: join(process.cwd(), "dist", "sw.js"),
			format: "esm",
			define: {
				__BUILD_TIMESTAMP__: `"${new Date().toISOString()}"`,
			}
		})
	}
}

// Device web interfaces run in this document inside a sandboxed iframe. They reach the
// device through deviceFrame.ts, so the network is not needed.
const DEVICE_FRAME_CSP = [
	"default-src 'none'",
	"script-src 'unsafe-inline' 'unsafe-eval'",
	"style-src 'unsafe-inline'",
	"img-src data: blob:",
	"font-src data: blob:",
	"media-src data: blob:",
	"connect-src data: blob:",
	"worker-src blob:",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

const deviceFrameBuildPlugin: Plugin = {
	name: "DeviceFrameBuild",
	apply: "build",
	enforce: "post",
	transformIndexHtml() {
		const result = buildSync({
			minify: true,
			bundle: true,
			write: false,
			entryPoints: [join(process.cwd(), "src", "deviceFrame.ts")],
			format: "iife",
		});
		const script = result.outputFiles[0].text.replaceAll("</script", "<\\/script");
		mkdirSync(join(process.cwd(), "dist"), { recursive: true });
		writeFileSync(join(process.cwd(), "dist", "device-frame.html"),
			`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${DEVICE_FRAME_CSP}"></head><body><script>${script}</script></body></html>`);
	}
}

// https://vitejs.dev/config/
export default defineConfig({
	css: {
		preprocessorOptions: {
			scss: {
				additionalData: process.env.BRAND === "seb" ? `@import "./_seb.scss";` : `@import "./_warp.scss";`,
				quietDeps: true,
				silenceDeprecations: [
					"import",
					"color-functions",
					"global-builtin",
					"if-function",
				],
				verbose: false,
			}
		},
	},
	resolve: {
		alias: {
			"argon2-browser": "argon2-browser/dist/argon2-bundled.min.js",
			"logo": resolve(import.meta.dirname, process.env.BRAND === "seb" ? "src/assets/seb_logo.png" : "src/assets/warp_logo.png"),
			"favicon": resolve(import.meta.dirname, process.env.BRAND === "seb" ? "src/assets/seb_favicon.png" : "src/assets/warp_favicon.png"),
			"links": resolve(import.meta.dirname, process.env.BRAND === "seb" ? "src/links/seb.ts" : "src/links/warp.ts"),
			"translations-de": resolve(import.meta.dirname, process.env.BRAND === "seb" ? "src/locales/branding/seb_de.ts" : "src/locales/branding/warp_de.ts"),
			"translations-en": resolve(import.meta.dirname, process.env.BRAND === "seb" ? "src/locales/branding/seb_en.ts" : "src/locales/branding/warp_en.ts"),
		}
	},
	plugins: [
		preact(),
		wasm(),
		swBuildPlugin,
		deviceFrameBuildPlugin,
		appleItunesMetaPlugin,
		versionPlugin,
	],
	build: {
		minify: false,
		sourcemap: true,
		rolldownOptions: {
			checks: {
				commonJsVariableInEsm: false,
				pluginTimings: false,
			},
		},
	},
	worker: {
		format: "es",
		rolldownOptions: {
			checks: {
				commonJsVariableInEsm: false,
			},
		},
		plugins: () => [
			wasm(),
		],
	}
});
