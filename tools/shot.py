import asyncio, sys, json, time
from playwright.async_api import async_playwright
async def main():
    url = sys.argv[1]; out = sys.argv[2]; wait = float(sys.argv[3]) if len(sys.argv) > 3 else 20
    w, h = (int(x) for x in (sys.argv[4] if len(sys.argv) > 4 else '1280x800').split('x'))
    dpr = float(sys.argv[5]) if len(sys.argv) > 5 else 1
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'])
        pg = await b.new_page(viewport={'width': w, 'height': h}, device_scale_factor=dpr)
        logs = []
        pg.on('console', lambda m: logs.append(f'{m.type}: {m.text}'))
        pg.on('pageerror', lambda e: logs.append(f'pageerror: {e}'))
        await pg.goto(url)
        t0 = time.time()
        while time.time() - t0 < wait:
            await asyncio.sleep(1)
            st = await pg.evaluate("() => window.__tiny && window.__tiny.map ? {pending: window.__tiny.map.pending, loaded: window.__tiny.map.loaded, tiles: window.__tiny.map.tiles.size, r: window.__tiny.map.stats.tilesRendered, frames: window.__tiny.frames, L: window.__tiny.map.view && window.__tiny.map.view.L} : null")
            if st and st.get('pending') == 0 and st.get('loaded') == 112 and time.time() - t0 > 4: break
        print('state', st, 'secs', round(time.time() - t0, 1))
        if len(sys.argv) > 6:
            for step in json.loads(sys.argv[6]):
                await pg.evaluate(step)
                await asyncio.sleep(2)
        await pg.screenshot(path=out)
        err = await pg.evaluate("document.body.dataset.error || ''")
        for l in logs[:30]: print(l[:600])
        if err: print('ERR', err[:3000])
        await b.close()
asyncio.run(main())
