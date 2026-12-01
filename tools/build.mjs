// Bundles src/ and copies public/ into dist/.
//   node tools/build.mjs           production build
//   node tools/build.mjs --dev     unminified, with source maps and the offline snapshot
//   node tools/build.mjs --serve   dev build, rebuilt on change and served on http://localhost:8080 (PORT to change)
// Set MBTA_API_KEY to bake an MBTA API key into the bundle.
import { build, context } from 'esbuild'
import { cpSync, mkdirSync, rmSync, copyFileSync, watch } from 'node:fs'

const serve = process.argv.includes('--serve')
const dev = serve || process.argv.includes('--dev')

const options = {
	entryPoints: ['src/main.js', 'src/mesher.worker.js'],
	bundle: true,
	format: 'esm',
	outdir: 'dist',
	minify: !dev,
	sourcemap: dev,
	target: ['es2020', 'safari15'],
	define: { __MBTA_API_KEY__: JSON.stringify(process.env.MBTA_API_KEY || '') },
	logLevel: 'warning',
}
const copyStatic = () => {
	cpSync('public', 'dist', { recursive: true, filter: (src) => dev || !src.endsWith('snapshot.json') })
	copyFileSync('index.html', 'dist/index.html')
}

rmSync('dist', { recursive: true, force: true })
mkdirSync('dist', { recursive: true })
copyStatic()

if (serve) {
	const ctx = await context(options)
	await ctx.watch()
	watch('index.html', () => copyFileSync('index.html', 'dist/index.html'))
	const { port } = await ctx.serve({ servedir: 'dist', port: Number(process.env.PORT) || 8080 })
	console.log(`serving http://localhost:${port}/  (offline replay: http://localhost:${port}/?snapshot=1)`)
} else {
	await build(options)
	console.log('built')
}
