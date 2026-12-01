// Bundles src/ and copies public/ into dist/.
//   node tools/build.mjs           production build
//   node tools/build.mjs --dev     unminified, with source maps and the offline snapshot
//   node tools/build.mjs --serve   dev build, rebuilt on change and served on http://localhost:8080 (PORT to change)
// Set MBTA_API_KEY to bake an MBTA API key into the bundle.
import { build, context } from 'esbuild'
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, watch } from 'node:fs'
import { createHash } from 'node:crypto'

const serve = process.argv.includes('--serve')
const dev = serve || process.argv.includes('--dev')

// A version for the scripts, from the source. Their file names never change, so without it a browser holding a
// cached main.js (GitHub Pages lets them keep it ten minutes) can run old code against a new page, or the reverse.
const version = (() => {
	const h = createHash('sha256')
	for (const f of readdirSync('src').sort()) h.update(f).update(readFileSync(`src/${f}`))
	h.update(readFileSync('index.html'))
	return h.digest('hex').slice(0, 10)
})()

const options = {
	entryPoints: ['src/main.js', 'src/mesher.worker.js'],
	bundle: true,
	format: 'esm',
	outdir: 'dist',
	minify: !dev,
	sourcemap: dev,
	target: ['es2020', 'safari15'],
	define: { __MBTA_API_KEY__: JSON.stringify(process.env.MBTA_API_KEY || ''), __BUILD__: JSON.stringify(version) },
	logLevel: 'warning',
}
const copyIndex = () => writeFileSync('dist/index.html', readFileSync('index.html', 'utf8').replace('src="./main.js"', `src="./main.js?v=${version}"`))
const copyStatic = () => {
	cpSync('public', 'dist', { recursive: true, filter: (src) => dev || !src.endsWith('snapshot.json') })
	copyIndex()
}

rmSync('dist', { recursive: true, force: true })
mkdirSync('dist', { recursive: true })
copyStatic()

if (serve) {
	const ctx = await context(options)
	await ctx.watch()
	watch('index.html', copyIndex)
	const { port } = await ctx.serve({ servedir: 'dist', port: Number(process.env.PORT) || 8080 })
	console.log(`serving http://localhost:${port}/  (offline replay: http://localhost:${port}/?snapshot=1)`)
} else {
	await build(options)
	console.log('built')
}
