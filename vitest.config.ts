import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const src = (path: string): string => fileURLToPath(new URL(`./src/${path}`, import.meta.url))

export default defineConfig({
	resolve: {
		// The package by its own name, as its sources; see tsconfig.test.json.
		alias: [
			{ find: /^@protobuf-orm\/runtime$/, replacement: src('index.ts') },
			{ find: /^@protobuf-orm\/runtime\/store$/, replacement: src('store/index.ts') },
			{ find: /^@protobuf-orm\/runtime\/store\/idb$/, replacement: src('store/idb.ts') },
			{ find: /^@protobuf-orm\/runtime\/query$/, replacement: src('query/index.ts') },
			{ find: /^@protobuf-orm\/runtime\/faults$/, replacement: src('faults.ts') },
			{ find: /^@protobuf-orm\/runtime\/react$/, replacement: src('react/index.ts') },
		],
	},
	test: { include: ['src/**/*.test.{ts,tsx}'] },
})
