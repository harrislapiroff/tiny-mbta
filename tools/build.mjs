import { build } from 'esbuild'
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'fs'
const dev = process.argv.includes('--dev')
rmSync('dist', { recursive: true, force: true })
mkdirSync('dist', { recursive: true })
await build({
	entryPoints: ['src/main.js', 'src/mesher.worker.js'],
	bundle: true, format: 'esm', outdir: 'dist', minify: !dev, sourcemap: dev, target: ['es2020', 'safari15'],
	logLevel: 'warning',
})
cpSync('public', 'dist', { recursive: true, filter: (src) => dev || !src.endsWith('snapshot.json') })
writeFileSync('dist/index.html', readFileSync('index.html', 'utf8'))
console.log('built')
